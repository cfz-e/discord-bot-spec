// Writes test-vectors/gateway-filter/v1.json. Every expected result below is written by hand from
// the text of spec/gateway-filter/v1.md; the reference evaluator only checks them (test/), it never
// produces them. Event data comes from the gateway protocol vectors. All ids are fake.
//
//   node scripts/gen-gateway-filter-vectors.mjs
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const readJson = (p) => JSON.parse(readFileSync(new URL(p, root), "utf8"));
const protocol = readJson("test-vectors/gateway-protocol/v1.json");
const example = readJson("examples/requirements.json");
const dataOf = (name) => structuredClone(protocol.vectors.find((v) => v.name === name).envelope.data);

const BOT = "100000000000000050";
const GUILD = "100000000000000030";
const PARENT = "100000000000000010";
const THREAD = "100000000000000020";
const ARCHIVED_THREAD = "100000000000000021";
const DM = "100000000000000060";
const ROLE = "100000000000000070";
const USER = "100000000000000040";
const WATCHED = "100000000000000011";
const UNOWNED_THREAD = "100000000000000022";

const bot = {
  user_id: BOT,
  role_ids: [ROLE],
  threads: {
    [THREAD]: { archived: false, parent_id: PARENT },
    [ARCHIVED_THREAD]: { archived: true, parent_id: PARENT },
  },
  dm_channels: [DM],
  watched_channels: [WATCHED],
};

const author = { id: USER, username: "test-user", bot: false };
const message = (extra) => ({ id: "100000000000000401", channel_id: PARENT, guild_id: GUILD, type: 0, content: "hello", author, mentions: [], mention_roles: [], timestamp: "2025-12-06T05:46:40.000000+00:00", edited_timestamp: null, ...extra });

// [name, t, d, expected reason or null, why]
const exampleCases = [
  ["mention", "MESSAGE_CREATE", dataOf("message_create_mention"), "mention", "mentions the bot"],
  ["reply", "MESSAGE_CREATE", dataOf("message_create_reply"), "reply", "type 19 reply to a bot message"],
  ["thread_message", "MESSAGE_CREATE", dataOf("message_create_thread"), "thread", "message in an owned, open thread"],
  ["thread_update", "MESSAGE_UPDATE", dataOf("message_update"), "thread", "edit in an owned thread"],
  ["thread_message_delete", "MESSAGE_DELETE", dataOf("message_delete"), "thread", "deletion in an owned thread"],
  ["thread_bulk_delete", "MESSAGE_DELETE_BULK", dataOf("message_delete_bulk"), "thread", "bulk deletion in an owned thread"],
  ["thread_delete", "THREAD_DELETE", dataOf("thread_delete"), "thread", "an owned thread is deleted (evaluated before it leaves bot.threads)"],
  ["dm_message", "MESSAGE_CREATE", dataOf("dm_message_create"), "dm", "message without guild_id"],
  ["dm_update", "MESSAGE_UPDATE", dataOf("dm_message_update"), "dm", "edit in a tracked DM channel"],
  ["dm_delete", "MESSAGE_DELETE", dataOf("dm_message_delete"), "dm", "deletion in a tracked DM channel"],
  ["role_mention", "MESSAGE_CREATE", message({ mention_roles: [ROLE] }), "mention", "mentions the bot's managed role"],
  ["mention_in_owned_thread", "MESSAGE_CREATE", message({ channel_id: THREAD, mentions: [{ id: BOT, bot: true }] }), "mention", "first matching rule wins: mention comes before thread"],
  ["dm_that_mentions_bot", "MESSAGE_CREATE", (() => { const d = message({ channel_id: DM, mentions: [{ id: BOT, bot: true }] }); delete d.guild_id; return d; })(), "dm", "the mention rule needs guild_id"],
  ["own_dm_message", "MESSAGE_CREATE", (() => { const d = message({ channel_id: DM, author: { id: BOT, bot: true } }); delete d.guild_id; return d; })(), null, "pre-filter: the bot's own message"],
  ["own_message_update", "MESSAGE_UPDATE", { ...dataOf("message_update"), author: { id: BOT, bot: true } }, null, "pre-filter: the bot's own edit"],
  ["plain_guild_message", "MESSAGE_CREATE", message({}), null, "no rule matches"],
  ["archived_thread_message", "MESSAGE_CREATE", message({ channel_id: ARCHIVED_THREAD }), null, "thread rule needs an open thread for MESSAGE_CREATE"],
  ["archived_thread_update", "MESSAGE_UPDATE", message({ channel_id: ARCHIVED_THREAD, edited_timestamp: "2025-12-06T05:47:00.000000+00:00" }), "thread", "edits in archived owned threads are delivered"],
  ["update_without_edited_timestamp", "MESSAGE_UPDATE", message({ channel_id: THREAD }), null, "pre-filter: edited_timestamp is null"],
  ["partial_update_without_guild_id", "MESSAGE_UPDATE", { id: "100000000000000402", channel_id: PARENT, content: "x", edited_timestamp: "2025-12-06T05:47:00.000000+00:00" }, null, "no guild_id, but the channel is not a tracked DM channel"],
  ["thread_starter_update", "MESSAGE_UPDATE", message({ id: THREAD, channel_id: PARENT, edited_timestamp: "2025-12-06T05:47:00.000000+00:00" }), "thread", "starter message of an owned thread (message id equals thread id)"],
  ["thread_starter_delete", "MESSAGE_DELETE", { id: THREAD, channel_id: PARENT, guild_id: GUILD }, "thread", "deletion of the starter message of an owned thread"],
  ["parent_bulk_delete", "MESSAGE_DELETE_BULK", { ids: [THREAD, "100000000000000403"], channel_id: PARENT, guild_id: GUILD }, null, "bulk deletes in the parent channel are not delivered"],
  ["reply_to_someone_else", "MESSAGE_CREATE", { ...dataOf("message_create_reply"), referenced_message: { id: "100000000000000099", author: { id: USER, bot: false } } }, null, "reply to another user"],
  ["forward_of_bot_message", "MESSAGE_CREATE", { ...dataOf("message_create_reply"), message_reference: { type: 1, message_id: "100000000000000099", channel_id: PARENT } }, null, "message_reference.type 1 is a forward, not a reply"],
  ["reply_to_deleted_message", "MESSAGE_CREATE", { ...dataOf("message_create_reply"), referenced_message: null }, null, "referenced_message is null"],
  ["unowned_thread_delete", "THREAD_DELETE", { id: "100000000000000022", guild_id: GUILD, parent_id: PARENT, type: 11 }, null, "thread not in bot.threads"],
  ["data_not_object", "MESSAGE_CREATE", [message({ content: "<@100000000000000050>" })], null, "pre-filter: d is an array, not a JSON object"],
  ["event_type_without_rule", "GUILD_CREATE", { id: GUILD }, null, "pre-filter: no rule lists the event type"],
  ["untracked_dm_update", "MESSAGE_UPDATE", { id: "100000000000000404", channel_id: "100000000000000061", content: "x", edited_timestamp: "2025-12-06T05:47:00.000000+00:00" }, null, "DM channel not tracked"],
];

// Rules whose evaluation errors or yields a non-boolean fall through to the next rule (§2 step 3).
const fallThroughRules = [
  { name: "missing-field", events: ["MESSAGE_CREATE"], when: "d.no_such_field == 1" },
  { name: "not-boolean", events: ["MESSAGE_CREATE"], when: "d.content" },
  { name: "false", events: ["MESSAGE_CREATE"], when: "false" },
  { name: "content", events: ["MESSAGE_CREATE"], when: "has(d.content) && d.content.startsWith(\"!\")" },
];
const fallThroughCases = [
  ["error_then_match", "MESSAGE_CREATE", message({ content: "!ping" }), "content", "missing field and non-boolean results do not match; the next rule does"],
  ["error_then_no_match", "MESSAGE_CREATE", message({ content: "ping" }), null, "no rule yields true"],
];

// CEL evaluation errors (§2 step 3, §3.3 Errors): `||` ignores an error when its other operand is
// true, `exists` when another element yields true, `all` when another element yields false. A rule
// that ends in an error does not match. Mentions without the fields the rules select make errors.
const errorRules = [
  { name: "every-element-errors", events: ["MESSAGE_CREATE"], when: "bot.dm_channels.exists(x, x.nope == 1)" },
  { name: "or-ignores-error", events: ["MESSAGE_CREATE"], when: "d.mentions.exists(m, m.missing == 1) || d.content == \"or\"" },
  { name: "exists-ignores-error", events: ["MESSAGE_CREATE"], when: "d.mentions.exists(m, m.username == \"named\")" },
  { name: "all-ignores-error", events: ["MESSAGE_CREATE"], when: "!d.mentions.all(m, m.bot)" },
];
const OTHER_USER = "100000000000000041";
const errorCases = [
  ["error_for_every_element", "MESSAGE_CREATE", message({ content: "x" }), null, "every-element-errors errors on the tracked DM channel (a string has no field nope); the others see no mentions: exists is false, all is true"],
  ["or_ignores_error", "MESSAGE_CREATE", message({ content: "or", mentions: [{ id: USER }] }), "or-ignores-error", "the exists errors on its only element, and error || true is true"],
  ["or_keeps_error", "MESSAGE_CREATE", message({ content: "x", mentions: [{ id: USER }] }), null, "error || false is an error, and every other rule errors on the only mention too"],
  ["exists_ignores_error", "MESSAGE_CREATE", message({ content: "x", mentions: [{ id: USER }, { id: OTHER_USER, username: "named" }] }), "exists-ignores-error", "the first mention has no username (an error), the second yields true"],
  ["all_ignores_error", "MESSAGE_CREATE", message({ content: "x", mentions: [{ id: USER }, { id: OTHER_USER, bot: false }] }), "all-ignores-error", "the first mention has no bot field (an error), the second yields false, so all is false"],
];

// Member and reaction events (gateway protocol v1 §2). No pre-filter applies to them: the rules
// exclude the bot's own reactions themselves. MESSAGE_REACTION_REMOVE has no message_author_id.
const memberReactionRules = [
  { name: "join", events: ["GUILD_MEMBER_ADD"], when: "true" },
  { name: "reaction-add", events: ["MESSAGE_REACTION_ADD"], when: "has(d.guild_id) && d.user_id != bot.user_id && has(d.message_author_id) && d.message_author_id == bot.user_id" },
  { name: "reaction-remove", events: ["MESSAGE_REACTION_REMOVE"], when: "has(d.guild_id) && d.user_id != bot.user_id" },
];
const reactionAdd = dataOf("message_reaction_add");
const reactionRemove = dataOf("message_reaction_remove");
const memberReactionCases = [
  ["member_join", "GUILD_MEMBER_ADD", dataOf("guild_member_add"), "join", "every member join"],
  ["reaction_on_bot_message", "MESSAGE_REACTION_ADD", reactionAdd, "reaction-add", "a user reacts to a message the bot sent"],
  ["own_reaction", "MESSAGE_REACTION_ADD", { ...reactionAdd, user_id: BOT }, null, "the rule excludes the bot's own reaction (there is no pre-filter for reactions)"],
  ["reaction_on_other_message", "MESSAGE_REACTION_ADD", { ...reactionAdd, message_author_id: USER }, null, "the message was not sent by the bot"],
  ["reaction_without_message_author_id", "MESSAGE_REACTION_ADD", (() => { const d = structuredClone(reactionAdd); delete d.message_author_id; return d; })(), null, "message_author_id is optional; has() guards it"],
  ["dm_reaction", "MESSAGE_REACTION_ADD", (() => { const d = structuredClone(reactionAdd); delete d.guild_id; delete d.member; return d; })(), null, "reaction in a DM (no guild_id)"],
  ["reaction_removed", "MESSAGE_REACTION_REMOVE", reactionRemove, "reaction-remove", "removal carries no message_author_id, so the rule cannot test the message author"],
  ["own_reaction_removed", "MESSAGE_REACTION_REMOVE", { ...reactionRemove, user_id: BOT }, null, "the rule excludes the bot's own removal"],
];

// Watched channels (§4, §5): the example's mention rule, then a rule for the channels the bot set.
const watchedRules = [
  example.gateway.rules.find((r) => r.name === "mention"),
  { name: "watched", events: ["MESSAGE_CREATE"], when: "has(d.guild_id) && d.channel_id in bot.watched_channels && !(has(d.author.bot) && d.author.bot)" },
];
const watchedCases = [
  ["watched_channel_message", "MESSAGE_CREATE", message({ channel_id: WATCHED }), "watched", "message in a watched channel"],
  ["mention_in_watched_channel", "MESSAGE_CREATE", message({ channel_id: WATCHED, mentions: [{ id: BOT, bot: true }] }), "mention", "first matching rule wins: mention comes before watched"],
  ["other_bot_in_watched_channel", "MESSAGE_CREATE", message({ channel_id: WATCHED, author: { id: "100000000000000042", username: "other-bot", bot: true } }), null, "the watched rule leaves out messages of other bots"],
  ["own_message_in_watched_channel", "MESSAGE_CREATE", message({ channel_id: WATCHED, author: { id: BOT, bot: true } }), null, "pre-filter: the bot's own message"],
  ["unwatched_channel_message", "MESSAGE_CREATE", message({}), null, "the channel is not in bot.watched_channels"],
  ["thread_under_watched_channel", "MESSAGE_CREATE", message({ channel_id: UNOWNED_THREAD }), null, "a thread under a watched channel is not watched: channel_id is the thread id (§5)"],
  ["watched_channel_dm_lookalike", "MESSAGE_CREATE", (() => { const d = message({ channel_id: WATCHED }); delete d.guild_id; return d; })(), null, "the rule needs guild_id"],
];
// A bot that declares gateway.watch but has not set a list yet (§4: empty until the bot sets one).
const emptyWatchBot = { ...bot, watched_channels: [] };
const emptyWatchCases = [
  ["empty_list", "MESSAGE_CREATE", message({ channel_id: WATCHED }), null, "bot.watched_channels is empty, so no channel is watched"],
  ["empty_list_mention", "MESSAGE_CREATE", message({ channel_id: WATCHED, mentions: [{ id: BOT, bot: true }] }), "mention", "other rules are unaffected"],
];

const tooLong =`${"true && ".repeat(256)}true`;
const repeat = (s, n, sep) => Array.from({ length: n }, () => s).join(sep);
// n searches of a tracked list joined by ||: n × 45283 + (n − 1) × 128 (see the costs below).
const searches = (n) => repeat("\"z\" in bot.dm_channels", n, " || ");
// An evaluation error for every tracked DM channel: a string has no field nope (§3.3 Errors).
const dmErrors = "bot.dm_channels.exists(x, x.nope == 1)";
const expressions = {
  valid: [
    "true",
    "size(d.content) > 0",
    "d.content.size() > 0 && d.content.contains(\"x\") && d.content.endsWith(\"y\")",
    "d.type == 19",
    "d.type == 19.0",
    "bot.user_id in d.mentions.map(m, m.id)",
    "d.mentions.filter(m, m.bot).exists(m, m.id == bot.user_id)",
    "d.mentions.all(m, m.id != bot.user_id) || d.mentions.exists_one(m, m.bot)",
    "t in [\"MESSAGE_CREATE\", \"MESSAGE_UPDATE\"] ? has(d.guild_id) : false",
    "{\"a\": 1}[\"a\"] == 1 && [1, 2][0] == 1 && -1 < 2 + 3 * 4 % 5 / 1",
    "has(d.referenced_message) && d.referenced_message != null",
    `${"true && ".repeat(255)}true`,
    "d.channel_id in bot.threads && !bot.threads[d.channel_id].archived",
    "size([[1]].map(x, x + x).map(x, x + x)) > 0",
    `[${repeat("1", 250, ", ")}].exists(x, ${repeat("x == 2", 40, " || ")})`,
    searches(66),
    repeat(dmErrors, 2, " || "),
  ],
  invalid: [
    ["d.content.matches(\"^!\")", "regular expressions are not allowed"],
    ["timestamp(d.timestamp) > timestamp(\"2020-01-01T00:00:00Z\")", "timestamps are not allowed"],
    ["dyn(d.type) == 19", "dyn() is not allowed"],
    ["string(d.type) == \"19\"", "type conversions are not allowed"],
    ["d.content.lowerAscii() == \"x\"", "extension functions are not allowed"],
    ["d.mentions.exists(m, d.mention_roles.exists(r, r == m.id))", "nested comprehension"],
    ["user == 1", "unknown identifier"],
    ["bot[t] == 1", "bot must be indexed with a literal field name"],
    ["\"text\"", "result type string"],
    ["1 + 1", "result type int"],
    ["d.a.?b", "optional syntax is not allowed"],
    ["d.content ==", "does not parse"],
    [tooLong, "more than 2048 UTF-8 bytes"],
    [`size([[1]]${".map(x, x + x)".repeat(22)}) > 0`, "cost over the limit: each map doubles the list"],
    [`[[1]]${".map(x, [x, x])".repeat(24)} == [[1]]${".map(x, [x, x])".repeat(24)}`, "cost over the limit: each map doubles the list, without +"],
    [`(${repeat("bot.dm_channels", 112, " + ")}) == []`, "cost over the limit: each + copies the tracked list"],
    [`[${repeat("1", 500, ", ")}].exists(x, ${repeat("size(d.content) == 0", 15, " || ")})`, "cost over the limit: a literal list repeats work on the event"],
    ["bot.dm_channels.exists(x, x in bot.dm_channels)", "cost over the limit: quadratic in a tracked list"],
    [`d.mentions.exists(m, (${repeat("d.content", 30, " + ")}).size() == 0)`, "cost over the limit: string concatenation in a predicate"],
    [searches(67), "cost just over the limit: 3,042,409"],
    [repeat(dmErrors, 13, " || "), "cost over the limit: an evaluation error for every tracked DM channel, 13 times"],
  ],
};

// Costs (§3.3) worked out by hand: [when, cost, how]. One step is 8; a subexpression other than a
// literal of a single value or an identifier adds one error, 120, so it starts at 128.
const costs = [
  ["true", 8, "one literal: 8"],
  ["d.type == 19", 277, "== 128 + d.type (128 + d 8 + key 4) + 19 (8) + min(16384, 1)"],
  ["size(d.content) > 0", 16792, "> 128 + size (128 + d.content (128 + 8 + 7) + 16384) + 0 (8) + min(1, 1)"],
  ["\"z\" in bot.dm_channels", 45283, "in 128 + \"z\" 8 + bot.dm_channels (128 + 8 + 11) + 5000 × (8 + min(1, 32))"],
  ["bot.user_id in d.mentions.map(m, m.id)", 47293, "in 128 + bot.user_id 143 + map (128 + d.mentions 144 + 250 × (8 + m.id (128 + 8 + 2)) + 250) + 250 × (8 + min(32, 1024))"],
  ["d.mention_roles.exists(r, r in bot.role_ids)", 232277, "exists 128 + d.mention_roles (128 + 8 + 13) + 250 × (8 + in (128 + r 8 + bot.role_ids 144 + 16 × (8 + min(1024, 32))))"],
  ["has(d.guild_id) ? d.channel_id in bot.threads : false", 200817, "?: 128 + has (128 + 144) + max(in (128 + d.channel_id 146 + bot.threads 143 + 5000 × (8 + min(16384, 32))), false 8)"],
  ["{\"a\": d.content}[\"a\"] == \"\"", 554, "== 128 + index (128 + map literal (128 + 1 + \"a\" 8 + d.content 143) + \"a\" 8 + key 1) + \"\" 8 + min(16384, 1)"],
  ["size([[1]].map(x, x + x).map(x, x + x)) > 0", 1103, "[[1]] 128 + 1 + [1] (128 + 1 + 8) = 266 (s 1); first map 128 + 266 + 1 × (8 + x + x (128 + 8 + 8 + 2)) + 1 = 549 (s 2); second 128 + 549 + 1 × (8 + 148) + 1 = 834 (s 4); size 128 + 834 + 4; > 128 + 966 + 8 + 1"],
  ["[].exists(x, size(bot.dm_channels + bot.dm_channels) > 0)", 256, "exists 128 + [] 128 + 0 × (8 + body): an empty list never evaluates the body"],
  ["d.mentions.filter(m, m.bot).size() > 0", 53921, "> 128 + size (128 + filter (128 + d.mentions 144 + 250 × (8 + m.bot 139) + 250) + 16384, the bound of d.mentions) + 0 (8) + 1"],
  ["!d.content.startsWith(\"!\")", 16792, "! 128 + startsWith (128 + d.content 143 + 16384 + \"!\" (8 + 1))"],
  ["-d.type * 2 < 0", 541, "< 128 + * (128 + unary - (128 + d.type 140) + 2 (8)) + 0 (8) + 1"],
  ["d.mentions.map(m, m.bot, m.id).exists_one(i, i == bot.user_id)", 151650, "exists_one 128 + map (128 + 144 + 250 × (8 + m.bot 139 + m.id 138) + 250 = 71772; e 1024) + 250 × (8 + == (128 + i 8 + bot.user_id 143 + min(1024, 32)))"],
  ["b\"abc\" == b\"abc\"", 147, "== 128 + 8 + 8 + min(3, 3)"],
  ["bot.dm_channels.all(c, c != \"\")", 765275, "all 128 + bot.dm_channels 147 + 5000 × (8 + != (128 + c 8 + \"\" 8 + min(32, 1)))"],
  [dmErrors, 1425275, "exists 128 + bot.dm_channels 147 + 5000 × (8 + == (128 + x.nope (128 + x 8 + key 4) + 1 (8) + min(32, 1))): one error counted for x.nope and one for == in every iteration"],
  [repeat(dmErrors, 2, " || "), 2850678, "2 × 1425275 + one || 128: within the limit"],
  [repeat(dmErrors, 13, " || "), 18530111, "13 × 1425275 + 12 × 128: over the limit (it was 2,925,551 before errors were counted)"],
  [searches(66), 2996998, "66 × 45283 + 65 × 128 (one || between each pair): within the limit"],
  [searches(67), 3042409, "67 × 45283 + 66 × 128: over the limit"],
];

// The cost limit applies per event type to the sum of the rules for it (§3.3): [name, rules, within limit, costs or null, why].
const costRule = (name, n, events) => ({ name, events, when: searches(n) });
const costRuleSets = [
  ["example", example.gateway.rules, true, null, "The rules of examples/requirements.json"],
  ["near-limit", [costRule("a", 33, ["MESSAGE_CREATE"]), costRule("b", 33, ["MESSAGE_CREATE"])], true, { MESSAGE_CREATE: 2996870 }, "2 × (33 × 45283 + 32 × 128)"],
  ["over-limit", [costRule("a", 34, ["MESSAGE_CREATE"]), costRule("b", 33, ["MESSAGE_CREATE", "MESSAGE_UPDATE"])], false, { MESSAGE_CREATE: 3042281, MESSAGE_UPDATE: 1498435 }, "MESSAGE_CREATE: (34 × 45283 + 33 × 128) + (33 × 45283 + 32 × 128); each rule alone is within the limit"],
  ["per-event-type", [costRule("a", 34, ["MESSAGE_CREATE"]), costRule("b", 34, ["MESSAGE_UPDATE"])], true, { MESSAGE_CREATE: 1543846, MESSAGE_UPDATE: 1543846 }, "rules for different event types do not add up"],
  ["evaluation-errors", [{ name: "errors", events: ["MESSAGE_CREATE"], when: repeat(dmErrors, 13, " || ") }], false, { MESSAGE_CREATE: 18530111 }, "an evaluation error for every tracked DM channel, 13 times: 13 × 1425275 + 12 × 128 (§3.3 Errors)"],
];

const vectors = {
  spec: "Gateway filter rules v1",
  note: "Fake ids only. Expected results are written by hand from the specification (scripts/gen-gateway-filter-vectors.mjs). A rule set with its own bot is evaluated with that bot instead of the top-level one.",
  bot,
  rule_sets: [
    { name: "example", description: "The rules of examples/requirements.json", rules: example.gateway.rules, cases: exampleCases.map(([name, t, d, expected, why]) => ({ name, t, d, expected, why })) },
    { name: "fall-through", description: "Errors and non-boolean results do not match (§2 step 3)", rules: fallThroughRules, cases: fallThroughCases.map(([name, t, d, expected, why]) => ({ name, t, d, expected, why })) },
    { name: "evaluation-errors", description: "CEL ignores some evaluation errors; a rule that ends in one does not match (§2 step 3, §3.3 Errors)", rules: errorRules, cases: errorCases.map(([name, t, d, expected, why]) => ({ name, t, d, expected, why })) },
    { name: "member-and-reaction", description: "Member join and reaction events; the rules exclude the bot's own reactions", rules: memberReactionRules, cases: memberReactionCases.map(([name, t, d, expected, why]) => ({ name, t, d, expected, why })) },
    { name: "watched", description: "Messages in the channels the bot set as watched (§4, §5)", rules: watchedRules, cases: watchedCases.map(([name, t, d, expected, why]) => ({ name, t, d, expected, why })) },
    { name: "watched-empty", description: "The same rules for a bot whose list of watched channels is empty; this set's bot replaces the top-level bot", bot: emptyWatchBot, rules: watchedRules, cases: emptyWatchCases.map(([name, t, d, expected, why]) => ({ name, t, d, expected, why })) },
  ],
  expressions: {
    valid: expressions.valid,
    invalid: expressions.invalid.map(([when, why]) => ({ when, why })),
    costs: costs.map(([when, cost, how]) => ({ when, cost, how })),
  },
  cost_rule_sets: costRuleSets.map(([name, rules, within_limit, costs, why]) => ({ name, rules, within_limit, ...(costs ? { costs } : {}), why })),
};

mkdirSync(new URL("test-vectors/gateway-filter/", root), { recursive: true });
writeFileSync(new URL("test-vectors/gateway-filter/v1.json", root), `${JSON.stringify(vectors, null, 2)}\n`);
console.log("wrote test-vectors/gateway-filter/v1.json");
