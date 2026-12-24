// Tracked state of gateway filter rules v1 §5, kept in the runtime database and mirrored in memory:
// owned threads (archived flag, parent_id), DM channels and the bot's managed roles per guild, and
// the watched channels the bot sets through the gateway port (js-module v1 §4.7).
//
// - Entries are kept for at least the declared number of days after the last event (§5) and
//   pruned after that; the bound per kind is `maxEntries` (default 5000, the number of tracked
//   threads and DM channels the cost model of §3.3 assumes; never below 1000), evicting the
//   entries seen longest ago first.
// - State belongs to one bot user: when READY reports another user id, the state is cleared (§5:
//   one bot's state is never visible to another bot's rules).
// - Watched channels are set by the bot, never derived from events, and neither expire nor are
//   evicted; `setWatched` replaces the whole list in one transaction.
// - Memory is updated first. When a write to SQLite fails, the state is marked unsaved and written
//   again as a whole, in one transaction, with exponential backoff (1 s up to 60 s); events and rules
//   go on with the state in memory. `setWatched` alone fails instead: the bot must know it is stored.
// - Only snowflake ids are stored, so no key can collide with an object built-in.
import { FILTER_COST } from "../../../../tools/gateway-filter.mjs";
import { defaultTimers, errorMessage, isSnowflake } from "../util.mjs";

const DAY_MS = 24 * 3600_000;
export const MIN_TRACKING_BOUND = 1000;
// §3.3 assumes at most this many entries in bot.threads and in bot.dm_channels; a larger bound can
// make a rule cost more than the deployer check computed.
export const DEFAULT_TRACKING_BOUND = FILTER_COST.trackedEntries;
// Refreshing an entry writes to SQLite at most this often (memory is always current).
const REFRESH_WRITE_MS = 60_000;
const SAVE_BACKOFF_MS = Object.freeze({ base: 1_000, max: 60_000 });

const TABLES = `
CREATE TABLE IF NOT EXISTS tracked_threads (thread_id TEXT PRIMARY KEY, archived INTEGER NOT NULL, parent_id TEXT NOT NULL, last_seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tracked_dm_channels (channel_id TEXT PRIMARY KEY, last_seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS managed_roles (guild_id TEXT NOT NULL, role_id TEXT NOT NULL, PRIMARY KEY (guild_id, role_id));
CREATE TABLE IF NOT EXISTS watched_channels (channel_id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS runtime_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);`;

export function createTracker({ db, tracking = {}, watch = null, log = null, now = () => Date.now(), timers = defaultTimers, maxEntries = DEFAULT_TRACKING_BOUND }) {
  if (maxEntries < MIN_TRACKING_BOUND) throw new Error(`the tracking bound must be at least ${MIN_TRACKING_BOUND} (gateway filter rules v1 §5)`);
  db.exec(TABLES);
  const threadsOn = Boolean(tracking.threads);
  const dmOn = Boolean(tracking.dmChannels);
  const threadDays = tracking.threads?.days ?? 0;
  const dmDays = tracking.dmChannels?.days ?? 0;
  const watchMax = watch?.channels?.max ?? 0;

  const q = {
    getState: db.prepare("SELECT value FROM runtime_state WHERE key = ?"),
    setState: db.prepare("INSERT INTO runtime_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
    upThread: db.prepare("INSERT INTO tracked_threads (thread_id, archived, parent_id, last_seen) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET archived = excluded.archived, parent_id = excluded.parent_id, last_seen = excluded.last_seen"),
    delThread: db.prepare("DELETE FROM tracked_threads WHERE thread_id = ?"),
    upDm: db.prepare("INSERT INTO tracked_dm_channels (channel_id, last_seen) VALUES (?, ?) ON CONFLICT(channel_id) DO UPDATE SET last_seen = excluded.last_seen"),
    delDm: db.prepare("DELETE FROM tracked_dm_channels WHERE channel_id = ?"),
    addRole: db.prepare("INSERT OR IGNORE INTO managed_roles (guild_id, role_id) VALUES (?, ?)"),
    delRole: db.prepare("DELETE FROM managed_roles WHERE guild_id = ? AND role_id = ?"),
    delGuildRoles: db.prepare("DELETE FROM managed_roles WHERE guild_id = ?"),
  };

  // Memory mirrors; Map order = least recently seen first.
  const threads = new Map();
  const dms = new Map();
  const roles = new Map();
  let watched = [];
  let userId = q.getState.get("user_id")?.value ?? "";
  let threadsView = null;
  let dmView = null;
  let unsaved = false; // a write failed: SQLite is behind memory until saveAll() succeeds
  let cleared = false; // the unsaved changes include clearAll()
  let saveErrors = 0;
  let saveTimer = null;

  /** Runs one write for a change already made in memory; a failure is retried by saveAll(). */
  function persist(write) {
    if (unsaved) return; // saveAll() will include it
    try {
      write();
    } catch (err) {
      unsaved = true;
      saveFailed(err);
    }
  }

  function saveFailed(err) {
    saveErrors += 1;
    const wait = Math.min(SAVE_BACKOFF_MS.base * 2 ** Math.min(saveErrors - 1, 16), SAVE_BACKOFF_MS.max);
    log?.error("tracked state could not be stored, retrying later", { error: errorMessage(err), consecutiveErrors: saveErrors, inSeconds: wait / 1000 });
    saveTimer = timers.setTimeout(() => {
      saveTimer = null;
      try {
        saveAll();
      } catch (e) {
        saveFailed(e);
      }
    }, wait);
  }

  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // already rolled back by SQLite (for example SQLITE_FULL)
      }
      throw err;
    }
  }

  function writeWatched(ids) {
    db.exec("DELETE FROM watched_channels");
    const ins = db.prepare("INSERT INTO watched_channels (channel_id) VALUES (?)");
    for (const id of ids) ins.run(id);
  }

  /** Writes the whole state in memory (with `ids` as the watched channels). Throws when it fails. */
  function saveAll(ids = watched) {
    transaction(() => {
      // A kind this release does not declare is not in memory: its rows stay unless the bot changed.
      if (threadsOn || cleared) db.exec("DELETE FROM tracked_threads");
      if (dmOn || cleared) db.exec("DELETE FROM tracked_dm_channels");
      db.exec("DELETE FROM managed_roles");
      for (const [id, e] of threads) q.upThread.run(id, e.archived ? 1 : 0, e.parent_id, e.last_seen);
      for (const [id, e] of dms) q.upDm.run(id, e.last_seen);
      for (const [guildId, set] of roles) for (const r of set) q.addRole.run(guildId, r);
      if (watchMax > 0 || cleared) writeWatched(ids);
      if (userId) q.setState.run("user_id", userId);
    });
    for (const map of [threads, dms]) for (const e of map.values()) e.written = e.last_seen;
    watched = ids;
    unsaved = false;
    cleared = false;
    saveErrors = 0;
    if (saveTimer !== null) timers.clearTimeout(saveTimer);
    saveTimer = null;
    log?.info("tracked state stored again");
  }

  function load() {
    threads.clear();
    dms.clear();
    roles.clear();
    if (threadsOn) for (const r of db.prepare("SELECT thread_id, archived, parent_id, last_seen FROM tracked_threads ORDER BY last_seen").all()) threads.set(r.thread_id, { archived: r.archived === 1, parent_id: r.parent_id, last_seen: r.last_seen, written: r.last_seen });
    if (dmOn) for (const r of db.prepare("SELECT channel_id, last_seen FROM tracked_dm_channels ORDER BY last_seen").all()) dms.set(r.channel_id, { last_seen: r.last_seen, written: r.last_seen });
    // A list longer than the declared max (a release that lowered it) is cut down, keeping the lowest ids.
    watched = watchMax > 0 ? db.prepare("SELECT channel_id FROM watched_channels ORDER BY length(channel_id), channel_id").all().map((r) => r.channel_id) : [];
    if (watched.length > watchMax) replaceWatched(watched.slice(0, watchMax));
    for (const r of db.prepare("SELECT guild_id, role_id FROM managed_roles").all()) {
      if (!roles.has(r.guild_id)) roles.set(r.guild_id, new Set());
      roles.get(r.guild_id).add(r.role_id);
    }
    // State saved under a larger bound (an earlier default or option) is cut down at once.
    evict(threads, q.delThread);
    evict(dms, q.delDm);
    threadsView = null;
    dmView = null;
  }

  function clearAll() {
    threads.clear();
    dms.clear();
    roles.clear();
    watched = [];
    threadsView = null;
    dmView = null;
    cleared = true;
    persist(() => {
      db.exec("DELETE FROM tracked_threads; DELETE FROM tracked_dm_channels; DELETE FROM managed_roles; DELETE FROM watched_channels;");
      cleared = false;
    });
  }

  function replaceWatched(ids) {
    // With other changes unsaved, all of it is stored together: what a later saveAll() writes, or a
    // restart finds, must never be older than a list the bot was told is stored.
    if (unsaved) return void saveAll(ids);
    transaction(() => writeWatched(ids));
    watched = ids;
  }

  function evict(map, del) {
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
      persist(() => del.run(oldest));
    }
  }

  function putThread(ch) {
    if (!threadsOn || ch === null || typeof ch !== "object" || !isSnowflake(ch.id) || !userId || ch.owner_id !== userId) return;
    const t = now();
    const entry = { archived: ch.thread_metadata?.archived === true, parent_id: typeof ch.parent_id === "string" ? ch.parent_id : "", last_seen: t, written: t };
    threads.delete(ch.id);
    threads.set(ch.id, entry);
    threadsView = null;
    persist(() => q.upThread.run(ch.id, entry.archived ? 1 : 0, entry.parent_id, t));
    evict(threads, q.delThread);
  }

  function touch(map, id, write) {
    const e = map.get(id);
    if (!e) return;
    const t = now();
    e.last_seen = t;
    map.delete(id);
    map.set(id, e);
    if (t - e.written >= REFRESH_WRITE_MS) {
      e.written = t;
      persist(() => write(id, e, t));
    }
  }

  function managedRole(role) {
    return role !== null && typeof role === "object" && isSnowflake(role.id) && role.tags !== null && typeof role.tags === "object" && role.tags.bot_id === userId;
  }

  load();

  return {
    get userId() {
      return userId;
    },
    /** From READY. A different bot user than the stored one clears the state. */
    setUser(id) {
      if (id === userId) return;
      if (userId) clearAll();
      userId = id;
      persist(() => q.setState.run("user_id", id));
    },
    /** The `bot` variable for an event (gateway filter rules v1 §4). */
    facts(d) {
      const guildId = d !== null && typeof d === "object" && typeof d.guild_id === "string" ? d.guild_id : null;
      if (!threadsView) {
        threadsView = {};
        for (const [id, e] of threads) threadsView[id] = { archived: e.archived, parent_id: e.parent_id };
      }
      if (!dmView) dmView = [...dms.keys()];
      return { user_id: userId, role_ids: guildId && roles.has(guildId) ? [...roles.get(guildId)] : [], threads: threadsView, dm_channels: dmView, watched_channels: watched };
    },
    /**
     * Replaces the watched channels (gateway filter rules v1 §5, js-module v1 §4.7). `ids` are
     * snowflakes without duplicates, at most the declared max (checked by the port). The new list
     * applies to the events evaluated after this returns; an unchanged list is not written.
     */
    setWatched(ids) {
      if (watchMax === 0) throw new Error("gateway.watch is not declared");
      if (ids.length > watchMax) throw new RangeError(`at most ${watchMax} watched channels`);
      if (ids.length === watched.length && ids.every((id, i) => id === watched[i])) return;
      replaceWatched(Object.freeze([...ids]));
    },
    /** State updates for one dispatch (§5), applied after the rules (§2 step 4). */
    apply(t, d) {
      if (d === null || typeof d !== "object") return;
      switch (t) {
        case "MESSAGE_CREATE":
          if (threadsOn && typeof d.channel_id === "string" && threads.has(d.channel_id)) {
            touch(threads, d.channel_id, (id, e, ts) => q.upThread.run(id, e.archived ? 1 : 0, e.parent_id, ts));
          }
          // Every DM message, the bot's own included.
          if (dmOn && !Object.hasOwn(d, "guild_id") && isSnowflake(d.channel_id)) {
            if (dms.has(d.channel_id)) touch(dms, d.channel_id, (id, e, ts) => q.upDm.run(id, ts));
            else {
              const ts = now();
              dms.set(d.channel_id, { last_seen: ts, written: ts });
              dmView = null;
              persist(() => q.upDm.run(d.channel_id, ts));
              evict(dms, q.delDm);
            }
          }
          break;
        case "THREAD_CREATE":
        case "THREAD_UPDATE":
          putThread(d);
          break;
        case "THREAD_LIST_SYNC":
          if (Array.isArray(d.threads)) for (const ch of d.threads) putThread(ch);
          break;
        case "THREAD_DELETE":
          if (threads.delete(d.id)) {
            threadsView = null;
            persist(() => q.delThread.run(d.id));
          }
          break;
        case "GUILD_CREATE":
          if (Array.isArray(d.threads)) for (const ch of d.threads) putThread(ch);
          if (isSnowflake(d.id) && Array.isArray(d.roles)) {
            const set = new Set(d.roles.filter(managedRole).map((r) => r.id));
            if (set.size > 0) roles.set(d.id, set);
            else roles.delete(d.id);
            persist(() => {
              q.delGuildRoles.run(d.id);
              for (const r of set) q.addRole.run(d.id, r);
            });
          }
          break;
        case "GUILD_DELETE":
          // Left or removed from the guild (unavailable = outage, keep the state).
          if (isSnowflake(d.id) && d.unavailable !== true) {
            roles.delete(d.id);
            persist(() => q.delGuildRoles.run(d.id));
          }
          break;
        case "GUILD_ROLE_CREATE":
        case "GUILD_ROLE_UPDATE":
          if (isSnowflake(d.guild_id) && d.role && isSnowflake(d.role.id)) {
            if (managedRole(d.role)) {
              if (!roles.has(d.guild_id)) roles.set(d.guild_id, new Set());
              roles.get(d.guild_id).add(d.role.id);
              persist(() => q.addRole.run(d.guild_id, d.role.id));
            } else if (roles.get(d.guild_id)?.delete(d.role.id)) persist(() => q.delRole.run(d.guild_id, d.role.id));
          }
          break;
        case "GUILD_ROLE_DELETE":
          if (isSnowflake(d.guild_id) && roles.get(d.guild_id)?.delete(d.role_id)) persist(() => q.delRole.run(d.guild_id, d.role_id));
          break;
        default:
      }
    },
    /** Removes entries older than the declared retention (§5: kept at least that long). */
    prune() {
      const t = now();
      let removed = 0;
      const sweep = (map, days, del) => {
        if (!days) return;
        const cutoff = t - days * DAY_MS;
        for (const [id, e] of map) {
          if (e.last_seen >= cutoff) break; // Map order is by last_seen
          map.delete(id);
          persist(() => del.run(id));
          removed++;
        }
      };
      sweep(threads, threadDays, q.delThread);
      sweep(dms, dmDays, q.delDm);
      if (removed > 0) {
        threadsView = null;
        dmView = null;
      }
      return removed;
    },
    /** Writes what SQLite does not have yet, last_seen times included (called on shutdown). */
    flush() {
      if (saveTimer !== null) timers.clearTimeout(saveTimer);
      saveTimer = null;
      if (unsaved) return void saveAll();
      for (const [id, e] of threads) if (e.written !== e.last_seen) q.upThread.run(id, e.archived ? 1 : 0, e.parent_id, e.last_seen);
      for (const [id, e] of dms) if (e.written !== e.last_seen) q.upDm.run(id, e.last_seen);
    },
    sizes: () => ({ threads: threads.size, dmChannels: dms.size, guildsWithRoles: roles.size, watchedChannels: watched.length }),
  };
}
