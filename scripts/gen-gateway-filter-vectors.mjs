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

const bot = {
  user_id: BOT,
  role_ids: [ROLE],
  threads: {
    [THREAD]: { archived: false, parent_id: PARENT },
    [ARCHIVED_THREAD]: { archived: true, parent_id: PARENT },
  },
  dm_channels: [DM],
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

const tooLong =`${"true && ".repeat(256)}true`;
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
  ],
};

const vectors = {
  spec: "Gateway filter rules v1",
  note: "Fake ids only. Expected results are written by hand from the specification (scripts/gen-gateway-filter-vectors.mjs).",
  bot,
  rule_sets: [
    { name: "example", description: "The rules of examples/requirements.json", rules: example.gateway.rules, cases: exampleCases.map(([name, t, d, expected, why]) => ({ name, t, d, expected, why })) },
    { name: "fall-through", description: "Errors and non-boolean results do not match (§2 step 3)", rules: fallThroughRules, cases: fallThroughCases.map(([name, t, d, expected, why]) => ({ name, t, d, expected, why })) },
    { name: "member-and-reaction", description: "Member join and reaction events; the rules exclude the bot's own reactions", rules: memberReactionRules, cases: memberReactionCases.map(([name, t, d, expected, why]) => ({ name, t, d, expected, why })) },
  ],
  expressions: {
    valid: expressions.valid,
    invalid: expressions.invalid.map(([when, why]) => ({ when, why })),
  },
};

mkdirSync(new URL("test-vectors/gateway-filter/", root), { recursive: true });
writeFileSync(new URL("test-vectors/gateway-filter/v1.json", root), `${JSON.stringify(vectors, null, 2)}\n`);
console.log("wrote test-vectors/gateway-filter/v1.json");
