// The `sql` port (js-module v1 §4.1) on node:sqlite, and the migration runner (requirements v1 §4).
//
// - One SQLite file per bot in the data directory, foreign keys on, WAL journal.
// - Statement boundaries are decided by SQLite itself: each statement is prepared from the
//   remaining text and `StatementSync.sourceSQL` says how much of it SQLite consumed, so no hand
//   scanner can be desynchronised (for example by a trigger named `begin`). The first keyword of
//   every statement is checked before it is prepared: exactly one statement per `execute` / batch
//   entry, and no statement that changes connection or file state (ATTACH/DETACH could read or
//   create other files, VACUUM INTO writes a file, PRAGMA and transaction statements would break
//   batch atomicity). js-module v1 §4.1 says the bot never uses those; refusing them also limits
//   what an SQL injection in the bot could do.
import { DatabaseSync } from "node:sqlite";
import { migrationSha256 } from "../../../tools/index.mjs";
import { RuntimeError } from "./util.mjs";

// The settings a connection must keep (requirements v1 §4): re-applied and checked after migrations.
const connectionPragmas = new WeakMap();

/** The Node.js versions with `DatabaseSync.prototype.isTransaction` (Node docs: added in v24.0.0, v22.16.0). */
export const SQLITE_NODE_VERSIONS = "^22.16.0 || >=24.0.0";

/**
 * The migration runner relies on `isTransaction` to detect a migration that ended its transaction
 * (requirements v1 §4 rule 1). Fails closed: a Node.js without it is refused, never skipped.
 */
export function requireTransactionState(db) {
  if (typeof db?.isTransaction !== "boolean") {
    throw new RuntimeError(`node:sqlite in Node.js ${process.versions.node} has no DatabaseSync isTransaction; this runtime needs Node.js ${SQLITE_NODE_VERSIONS}`);
  }
}

function pragmaText({ synchronous = "NORMAL", secureDelete = false } = {}) {
  return `PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = ${synchronous === "FULL" ? "FULL" : "NORMAL"}; PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;${secureDelete ? " PRAGMA secure_delete = ON;" : ""}`;
}

/**
 * Opens a database with the settings requirements v1 §4 asks for. `secureDelete`: overwrite
 * deleted content (used for the runtime's own database, whose outbox holds message content).
 */
export function openDatabase(file, { synchronous = "NORMAL", secureDelete = false } = {}) {
  const db = new DatabaseSync(file);
  try {
    requireTransactionState(db);
  } catch (err) {
    db.close();
    throw err;
  }
  const pragmas = pragmaText({ synchronous, secureDelete });
  db.exec(pragmas);
  connectionPragmas.set(db, { pragmas, secureDelete });
  return db;
}

/** Re-applies the connection's protective settings and checks that they hold. */
function restoreConnectionState(db) {
  const saved = connectionPragmas.get(db) ?? { pragmas: pragmaText(), secureDelete: false };
  db.exec(saved.pragmas);
  const one = (sql) => Object.values(db.prepare(sql).get() ?? {})[0];
  if (one("PRAGMA foreign_keys") !== 1) throw new RuntimeError("the database connection lost foreign_keys = ON");
  if (one("PRAGMA trusted_schema") !== 0) throw new RuntimeError("the database connection lost trusted_schema = OFF");
  if (saved.secureDelete && one("PRAGMA secure_delete") !== 1) throw new RuntimeError("the database connection lost secure_delete = ON");
}

/** Only `main` (and `temp`) may be open on a connection; anything else is an attached file. */
function attachedDatabases(db) {
  return db
    .prepare("PRAGMA database_list")
    .all()
    .map((r) => r.name)
    .filter((n) => n !== "main" && n !== "temp");
}

// ---------------------------------------------------------------------------------------------
// Lexical helpers. They only skip blanks and comments and read the leading keywords; where a
// statement ends is SQLite's decision (see prepareOne).

const WORD = /[A-Za-z_][A-Za-z0-9_$]*/y;
// SQLite's own whitespace set (tokenize.c): no \v and no Unicode spaces, which SQLite reads as
// identifier characters.
const isSpace = (c) => c === " " || c === "\t" || c === "\n" || c === "\f" || c === "\r";

/** Index of the first character at or after `i` that is not whitespace, a comment or `;`. */
function skipBlank(sql, i, { semicolons = true } = {}) {
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (c === "-" && sql[i + 1] === "-") {
      const e = sql.indexOf("\n", i);
      i = e < 0 ? n : e + 1;
    } else if (c === "/" && sql[i + 1] === "*") {
      const e = sql.indexOf("*/", i + 2);
      i = e < 0 ? n : e + 2;
    } else if (isSpace(c) || (semicolons && c === ";")) {
      i += 1;
    } else break;
  }
  return i;
}

/** The first (up to four) upper-cased keywords of the statement starting at `i`. */
function leadingWords(sql, i) {
  const words = [];
  while (words.length < 4) {
    i = skipBlank(sql, i, { semicolons: false });
    WORD.lastIndex = i;
    const m = WORD.exec(sql);
    if (!m) break;
    words.push(m[0].toUpperCase());
    i += m[0].length;
  }
  return words;
}

/** The statement kind: the first keyword, or the one after EXPLAIN [QUERY PLAN]. */
function statementKind(words) {
  if (words[0] !== "EXPLAIN") return words[0] ?? "";
  return (words[1] === "QUERY" && words[2] === "PLAN" ? words[3] : words[1]) ?? "";
}

/**
 * Prepares the first statement of `text` (which starts at a statement) and returns it with the
 * text SQLite did not consume. Throws when SQLite's view of the boundary cannot be established.
 */
function prepareOne(db, text) {
  const stmt = db.prepare(text);
  const src = stmt.sourceSQL;
  if (typeof src !== "string" || src.length === 0 || !text.startsWith(src)) throw new TypeError("cannot determine where the SQL statement ends");
  return { stmt, rest: text.slice(src.length) };
}

const isBlank = (text) => skipBlank(text, 0) >= text.length;

/**
 * Splits SQL into statements (informative: execution uses SQLite's own boundaries). Follows
 * sqlite3_complete(): inside CREATE TRIGGER a ";" ends the statement only as "; END ;", whatever
 * the trigger is called. Each item: { words: first few upper-cased keywords }.
 */
export function scanStatements(sql) {
  const statements = [];
  let words = [];
  let inTrigger = false;
  let state = "other"; // inside a trigger: "semi" after ";", "end" after "; END"
  let hasContent = false;
  const finish = () => {
    if (hasContent) statements.push({ words });
    words = [];
    inTrigger = false;
    state = "other";
    hasContent = false;
  };
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (c === "-" && sql[i + 1] === "-") {
      const e = sql.indexOf("\n", i);
      i = e < 0 ? n : e + 1;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      const e = sql.indexOf("*/", i + 2);
      i = e < 0 ? n : e + 2;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      hasContent = true;
      state = "other";
      let j = i + 1;
      for (;;) {
        const e = sql.indexOf(c, j);
        if (e < 0) {
          j = n;
          break;
        }
        if (sql[e + 1] === c) {
          j = e + 2;
          continue;
        }
        j = e + 1;
        break;
      }
      i = j;
      continue;
    }
    if (c === "[") {
      hasContent = true;
      state = "other";
      const e = sql.indexOf("]", i + 1);
      i = e < 0 ? n : e + 1;
      continue;
    }
    if (c === ";") {
      if (inTrigger && state !== "end") {
        state = "semi";
        i += 1;
        continue;
      }
      finish();
      i += 1;
      continue;
    }
    WORD.lastIndex = i;
    const m = WORD.exec(sql);
    if (m) {
      hasContent = true;
      const w = m[0].toUpperCase();
      if (words.length < 4) words.push(w);
      if (!inTrigger) {
        const k = words[0] === "EXPLAIN" ? words.slice(1) : words;
        if (k[0] === "CREATE" && (k[1] === "TRIGGER" || ((k[1] === "TEMP" || k[1] === "TEMPORARY") && k[2] === "TRIGGER"))) inTrigger = true;
      } else {
        state = state === "semi" && w === "END" ? "end" : "other";
      }
      i += m[0].length;
      continue;
    }
    if (!isSpace(c)) {
      hasContent = true;
      state = "other";
    }
    i += 1;
  }
  finish();
  return statements;
}

const FORBIDDEN_FIRST = new Set(["ATTACH", "DETACH", "PRAGMA", "BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE", "VACUUM"]);
// requirements v1 §4 rule 1 forbids transaction statements; ATTACH/DETACH/VACUUM reach other
// files. PRAGMA is not mentioned there: it is refused too, because it changes connection state
// the runtime relies on (foreign_keys, trusted_schema) and js-module v1 §4.1 rules it out for
// the bot's own statements.
const FORBIDDEN_IN_MIGRATIONS = FORBIDDEN_FIRST;

/** Lexical check of a bot statement before it is prepared; returns the index it starts at. */
function checkBotStatement(sql) {
  if (typeof sql !== "string") throw new TypeError("sql must be a string");
  const start = skipBlank(sql, 0);
  if (start >= sql.length) throw new TypeError("expected exactly one SQL statement, got 0");
  const kind = statementKind(leadingWords(sql, start));
  if (FORBIDDEN_FIRST.has(kind)) throw new TypeError(`${kind} statements are not allowed (js-module v1 §4.1)`);
  return start;
}

function checkParams(params) {
  if (params === undefined) return [];
  if (!Array.isArray(params)) throw new TypeError("params must be an array");
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    // js-module v1 §4.1: null, numbers, strings or Uint8Array.
    if (p === null || typeof p === "string" || typeof p === "number" || p instanceof Uint8Array) continue;
    throw new TypeError(`parameter ${i + 1} has unsupported type ${p === undefined ? "undefined" : typeof p} (js-module v1 §4.1: null, number, string or Uint8Array)`);
  }
  return params;
}

/** Results: null, number, string or Uint8Array (js-module v1 §4.1). */
function plainRow(row) {
  const out = {};
  for (const key of Object.keys(row)) Object.defineProperty(out, key, { value: row[key], enumerable: true, writable: true, configurable: true });
  return out;
}

/** The `sql` port: { execute, batch } (js-module v1 §4.1). */
export function createSqlExecutor(db) {
  const cache = new Map();
  // Prepares a statement that passed checkBotStatement; refuses any text SQLite left after it.
  const prepare = (sql, start) => {
    let stmt = cache.get(sql);
    if (!stmt) {
      const one = prepareOne(db, sql.slice(start));
      if (!isBlank(one.rest)) throw new TypeError("expected exactly one SQL statement, got more than one");
      stmt = one.stmt;
      if (cache.size >= 200) cache.delete(cache.keys().next().value);
      cache.set(sql, stmt);
    }
    return stmt;
  };
  const totals = db.prepare("SELECT total_changes() AS t, changes() AS c");

  // `changes` = rows modified by this statement, 0 for reads: total_changes() moves only when a
  // statement modified rows, and changes() then holds this statement's own count.
  function run(sql, start, params) {
    const stmt = prepare(sql, start);
    const before = totals.get().t;
    const rows = stmt.all(...params);
    const after = totals.get();
    return { rows: rows.map(plainRow), changes: after.t !== before ? after.c : 0 };
  }

  return Object.freeze({
    async execute(sql, params) {
      const start = checkBotStatement(sql);
      return run(sql, start, checkParams(params));
    },
    // All-or-nothing (requirements v1 §4 batchAtomic). node:sqlite is synchronous and the
    // connection is private to this process, so no other statement interleaves.
    async batch(statements) {
      if (!Array.isArray(statements)) throw new TypeError("batch takes an array of { sql, params }");
      const checked = statements.map((s, i) => {
        if (s === null || typeof s !== "object") throw new TypeError(`batch entry ${i} must be { sql, params }`);
        const start = checkBotStatement(s.sql);
        return { sql: s.sql, start, params: checkParams(s.params) };
      });
      if (checked.length === 0) return;
      db.exec("BEGIN IMMEDIATE");
      try {
        // Prepared inside the transaction: an entry may use what an earlier entry created.
        for (const s of checked) prepare(s.sql, s.start).all(...s.params);
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // SQLite already rolled back (some errors end the transaction themselves)
        }
        throw err;
      }
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Migrations (requirements v1 §4 rules 1–8). The runner's own tables live in the bot database so
// that a migration and its record are committed in one transaction (rule 3, rule 5).

const MIGRATION_TABLES = `
CREATE TABLE IF NOT EXISTS __runtime_migrations (
  seq INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  deployment INTEGER NOT NULL,
  applied_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS __runtime_deployments (
  seq INTEGER PRIMARY KEY,
  release TEXT NOT NULL,
  migrations TEXT NOT NULL,
  started_at INTEGER NOT NULL
);`;

/**
 * Applies the release's migrations. `migrations`: [{ name, sha256, content }] in list order;
 * `releaseId` identifies the release (hash of its requirements.json). Throws RuntimeError.
 * Returns { applied: [names applied now], rollback: boolean }.
 */
export function applyMigrations(db, { migrations, releaseId, now = () => Date.now() }) {
  requireTransactionState(db);
  db.exec(MIGRATION_TABLES);
  const applied = db.prepare("SELECT name, sha256, deployment FROM __runtime_migrations ORDER BY seq").all();
  const deployments = db.prepare("SELECT seq, release FROM __runtime_deployments ORDER BY seq").all();
  const latest = deployments[deployments.length - 1];
  // Consecutive starts of the same release are one deployment.
  const deploymentSeq = latest && latest.release === releaseId ? latest.seq : (latest?.seq ?? 0) + 1;

  const common = Math.min(applied.length, migrations.length);
  for (let i = 0; i < common; i++) {
    // Rule 2: the applied names are the first entries of the list, in order.
    if (applied[i].name !== migrations[i].name) {
      throw new RuntimeError(`migration list does not match the applied migrations (requirements v1 §4 rule 2): position ${i + 1} is ${migrations[i].name} in the release but ${applied[i].name} was applied`);
    }
    // Rule 5: an applied migration's checksum never changes.
    if (applied[i].sha256 !== migrations[i].sha256) {
      throw new RuntimeError(`migration ${migrations[i].name} was applied with sha256 ${applied[i].sha256} but the release has ${migrations[i].sha256} (requirements v1 §4 rule 5: a packaging error; never edit the recorded checksum)`);
    }
  }

  let rollback = false;
  if (migrations.length < applied.length) {
    // Rule 7: a strict prefix is allowed only one release back from the release that applied
    // the extra migrations.
    const extra = applied.slice(migrations.length);
    const by = new Set(extra.map((m) => m.deployment));
    const extraNames = extra.map((m) => m.name).join(", ");
    if (by.size !== 1) {
      throw new RuntimeError(`rollback refused (requirements v1 §4 rule 7): ${extraNames} were applied by more than one later release; only one release back is allowed`);
    }
    const [applier] = by;
    const before = deployments.filter((d) => d.seq < applier).pop();
    if (!before || before.release !== releaseId) {
      throw new RuntimeError(`rollback refused (requirements v1 §4 rule 7): this release is not the one deployed immediately before the release that applied ${extraNames}`);
    }
    rollback = true;
  }

  const insert = db.prepare("INSERT INTO __runtime_migrations (name, sha256, deployment, applied_at) VALUES (?, ?, ?, ?)");
  const appliedNow = [];
  for (const m of migrations.slice(applied.length)) {
    // Rule 4: the content matches its sha256 before it is applied.
    if (migrationSha256(m.content) !== m.sha256) throw new RuntimeError(`migration ${m.name}: content does not match its sha256 (requirements v1 §4 rule 4)`);
    const refuse = (kind) => new RuntimeError(`migration ${m.name} contains a ${kind} statement (requirements v1 §4 rule 1: no transaction statements, nothing that reaches other files or changes the connection)`);
    // Rule 1: no transaction statements (and nothing that reaches other files). A first, lexical
    // pass refuses before anything runs; the authoritative check is per statement below.
    for (const s of scanStatements(m.content)) {
      const kind = statementKind(s.words);
      if (FORBIDDEN_IN_MIGRATIONS.has(kind)) throw refuse(kind);
    }
    // Rule 3: each file in its own transaction, recorded in the same transaction (rule 5).
    db.exec("BEGIN IMMEDIATE");
    try {
      // One statement at a time, where SQLite says each ends; each statement's kind is checked
      // before it is prepared.
      let rest = m.content;
      for (;;) {
        const i = skipBlank(rest, 0);
        if (i >= rest.length) break;
        rest = rest.slice(i);
        const kind = statementKind(leadingWords(rest, 0));
        if (FORBIDDEN_IN_MIGRATIONS.has(kind)) throw refuse(kind);
        const one = prepareOne(db, rest);
        one.stmt.run();
        rest = one.rest;
      }
      if (db.isTransaction !== true) throw new RuntimeError(`migration ${m.name} ended the runner's transaction (requirements v1 §4 rule 1)`);
      const extra = attachedDatabases(db);
      if (extra.length > 0) throw new RuntimeError(`migration ${m.name} left databases attached: ${extra.join(", ")}`);
      insert.run(m.name, m.sha256, deploymentSeq, now());
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // already rolled back
      }
      if (err instanceof RuntimeError) throw err;
      throw new RuntimeError(`migration ${m.name} failed and was rolled back: ${err.message}`);
    }
    appliedNow.push(m.name);
  }
  if (!latest || latest.release !== releaseId) {
    db.prepare("INSERT INTO __runtime_deployments (seq, release, migrations, started_at) VALUES (?, ?, ?, ?)").run(deploymentSeq, releaseId, JSON.stringify(migrations.map((m) => m.name)), now());
  }
  // Whatever the migrations did, the connection the bot gets has only its own database and the
  // protective settings of openDatabase.
  const extra = attachedDatabases(db);
  if (extra.length > 0) throw new RuntimeError(`databases are attached after the migrations: ${extra.join(", ")}`);
  restoreConnectionState(db);
  return { applied: appliedNow, rollback };
}
