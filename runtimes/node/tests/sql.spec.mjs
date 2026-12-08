import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { migrationSha256 } from "../../../tools/index.mjs";
import { applyMigrations, createSqlExecutor, openDatabase, RuntimeError, scanStatements } from "../src/index.mjs";
import { requireTransactionState } from "../src/sql.mjs";
import { tempDir } from "./helpers.mjs";

const mig = (name, content) => ({ name, content, sha256: migrationSha256(content) });
const M1 = mig("0001_init.sql", "CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL);\nCREATE TABLE notes (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), body BLOB);");
const M2 = mig("0002_more.sql", "ALTER TABLE users ADD COLUMN email TEXT;");
const M3 = mig("0003_index.sql", "CREATE INDEX users_email ON users (email);");

function db(t) {
  const d = openDatabase(join(tempDir(t, "sql"), "bot.sqlite"));
  t.after(() => d.close());
  return d;
}

test("statement scanner: strings, comments, identifiers and trigger bodies", () => {
  assert.equal(scanStatements("SELECT 1").length, 1);
  assert.equal(scanStatements("SELECT 1; SELECT 2;").length, 2);
  assert.equal(scanStatements("SELECT ';' AS a -- ; comment\n").length, 1);
  assert.equal(scanStatements('SELECT "a;b", [c;d], `e;f` /* ; */ FROM t').length, 1);
  assert.equal(scanStatements("  ;  ; -- only comments\n").length, 0);
  const trig = "CREATE TRIGGER t AFTER INSERT ON users BEGIN UPDATE users SET name = CASE WHEN 1 THEN 'x' ELSE 'y' END; INSERT INTO notes (user_id) VALUES (new.id); END; SELECT 1;";
  const s = scanStatements(trig);
  assert.equal(s.length, 2);
  assert.deepEqual(s[0].words.slice(0, 2), ["CREATE", "TRIGGER"]);
  assert.equal(s[1].words[0], "SELECT");
  assert.equal(scanStatements("/* x */ attach 'f' AS y")[0].words[0], "ATTACH");
});

test("execute: rows, changes and the value mapping of js-module v1 §4.1", async (t) => {
  const d = db(t);
  applyMigrations(d, { migrations: [M1], releaseId: "r1" });
  const sql = createSqlExecutor(d);
  const ins = await sql.execute("INSERT INTO users (id, name) VALUES (?, ?)", ["100000000000000001", "a"]);
  assert.equal(ins.changes, 1);
  assert.deepEqual(ins.rows, []);
  await sql.execute("INSERT INTO notes (user_id, body) VALUES (?, ?)", ["100000000000000001", new Uint8Array([1, 2, 3])]);
  const sel = await sql.execute("SELECT u.id, u.name, n.body, 1.5 AS r, NULL AS z, n.id AS nid FROM users u JOIN notes n ON n.user_id = u.id");
  assert.equal(sel.changes, 0);
  assert.equal(sel.rows.length, 1);
  const row = sel.rows[0];
  assert.equal(row.id, "100000000000000001");
  assert.ok(row.body instanceof Uint8Array);
  assert.deepEqual([...row.body], [1, 2, 3]);
  assert.equal(row.r, 1.5);
  assert.equal(row.z, null);
  assert.equal(typeof row.nid, "number");
  const upd = await sql.execute("UPDATE users SET name = ? WHERE id = ?", ["b", "nope"]);
  assert.equal(upd.changes, 0);
  const ret = await sql.execute("UPDATE users SET name = ? RETURNING id", ["c"]);
  assert.equal(ret.changes, 1);
  assert.deepEqual(ret.rows, [{ id: "100000000000000001" }]);
  // JSON functions and window functions (SQLite 3.38+).
  const j = await sql.execute("SELECT json_extract(?, '$.a') AS a, row_number() OVER () AS n", ['{"a":7}']);
  assert.deepEqual(j.rows, [{ a: 7, n: 1 }]);
});

test("execute: foreign keys are enforced", async (t) => {
  const d = db(t);
  applyMigrations(d, { migrations: [M1], releaseId: "r1" });
  const sql = createSqlExecutor(d);
  await assert.rejects(sql.execute("INSERT INTO notes (user_id) VALUES (?)", ["missing"]), /FOREIGN KEY/);
});

test("execute: refuses connection and file statements, several statements and bad parameters", async (t) => {
  const d = db(t);
  const sql = createSqlExecutor(d);
  for (const s of ["ATTACH DATABASE 'x.db' AS x", "  detach x", "PRAGMA foreign_keys = OFF", "BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT a", "RELEASE a", "VACUUM INTO 'copy.db'", "END"]) {
    await assert.rejects(sql.execute(s), /not allowed/, s);
  }
  await assert.rejects(sql.execute("SELECT 1; SELECT 2"), /exactly one SQL statement/);
  await assert.rejects(sql.execute("SELECT 1; ATTACH 'x' AS y"), /exactly one SQL statement/);
  await assert.rejects(sql.execute("SELECT ?", [true]), /unsupported type boolean/);
  await assert.rejects(sql.execute("SELECT ?", [undefined]), /unsupported type undefined/);
  await assert.rejects(sql.execute("SELECT ?", [{}]), /unsupported type object/);
  await assert.rejects(sql.execute("SELECT ?", "x"), /params must be an array/);
  // Quoted keywords are data, not statements.
  assert.deepEqual((await sql.execute("SELECT 'ATTACH' AS a")).rows, [{ a: "ATTACH" }]);
});

test("batch is all-or-nothing", async (t) => {
  const d = db(t);
  applyMigrations(d, { migrations: [M1], releaseId: "r1" });
  const sql = createSqlExecutor(d);
  await sql.batch([
    { sql: "INSERT INTO users (id, name) VALUES (?, ?)", params: ["1", "a"] },
    { sql: "INSERT INTO users (id, name) VALUES (?, ?)", params: ["2", "b"] },
  ]);
  await assert.rejects(
    sql.batch([
      { sql: "INSERT INTO users (id, name) VALUES (?, ?)", params: ["3", "c"] },
      { sql: "INSERT INTO users (id, name) VALUES (?, ?)", params: ["1", "duplicate"] },
    ]),
    /UNIQUE/,
  );
  const rows = (await sql.execute("SELECT id FROM users ORDER BY id")).rows.map((r) => r.id);
  assert.deepEqual(rows, ["1", "2"]);
  // A refused statement anywhere refuses the whole batch before anything runs.
  await assert.rejects(sql.batch([{ sql: "INSERT INTO users (id, name) VALUES ('4', 'd')" }, { sql: "PRAGMA foreign_keys = OFF" }]), /not allowed/);
  assert.equal((await sql.execute("SELECT COUNT(*) AS n FROM users")).rows[0].n, 2);
  // The connection is usable after a failed batch.
  await sql.batch([{ sql: "INSERT INTO users (id, name) VALUES ('5', 'e')" }]);
  assert.equal((await sql.execute("SELECT COUNT(*) AS n FROM users")).rows[0].n, 3);
});

test("migrations: applied in order, each recorded, idempotent on restart", (t) => {
  const d = db(t);
  assert.deepEqual(applyMigrations(d, { migrations: [M1, M2], releaseId: "r2" }).applied, ["0001_init.sql", "0002_more.sql"]);
  assert.deepEqual(applyMigrations(d, { migrations: [M1, M2], releaseId: "r2" }).applied, []);
  assert.deepEqual(applyMigrations(d, { migrations: [M1, M2, M3], releaseId: "r3" }).applied, ["0003_index.sql"]);
  const names = d.prepare("SELECT name FROM __runtime_migrations ORDER BY seq").all().map((r) => r.name);
  assert.deepEqual(names, ["0001_init.sql", "0002_more.sql", "0003_index.sql"]);
});

test("migrations rule 5: an applied migration with another checksum stops the runner", (t) => {
  const d = db(t);
  applyMigrations(d, { migrations: [M1], releaseId: "r1" });
  const changed = mig("0001_init.sql", `${M1.content}\n-- edited`);
  assert.throws(() => applyMigrations(d, { migrations: [changed], releaseId: "r1b" }), (e) => e instanceof RuntimeError && /rule 5/.test(e.message));
});

test("migrations rule 4: content must match sha256", (t) => {
  const d = db(t);
  assert.throws(() => applyMigrations(d, { migrations: [{ ...M1, content: "CREATE TABLE z (a);" }], releaseId: "r1" }), /rule 4/);
});

test("migrations rule 2: inserted, removed or reordered entries stop the runner", (t) => {
  const d = db(t);
  // Unlike M3, this one does not need the column M2 adds, so it applies without M2.
  const N3 = mig("0003_name_index.sql", "CREATE INDEX users_name ON users (name);");
  applyMigrations(d, { migrations: [M1, N3], releaseId: "r1" });
  assert.throws(() => applyMigrations(d, { migrations: [M1, M2, N3], releaseId: "r2" }), /rule 2/);
  assert.throws(() => applyMigrations(d, { migrations: [N3, M1], releaseId: "r3" }), /rule 2/);});

test("migrations rule 7: one release back is allowed, two are not", (t) => {
  const d = db(t);
  applyMigrations(d, { migrations: [M1], releaseId: "r1" });
  applyMigrations(d, { migrations: [M1, M2], releaseId: "r2" });
  applyMigrations(d, { migrations: [M1, M2, M3], releaseId: "r3" });
  // r2 is the release immediately before r3, which applied 0003.
  const back = applyMigrations(d, { migrations: [M1, M2], releaseId: "r2" });
  assert.equal(back.rollback, true);
  assert.deepEqual(back.applied, []);
  // Restarting the rolled-back release is fine; going further back is not.
  assert.equal(applyMigrations(d, { migrations: [M1, M2], releaseId: "r2" }).rollback, true);
  assert.throws(() => applyMigrations(d, { migrations: [M1], releaseId: "r1" }), /rule 7/);
  // A release that was never the previous one cannot roll back either.
  assert.throws(() => applyMigrations(d, { migrations: [M1, M2], releaseId: "other" }), /rule 7/);
  // Forward again.
  assert.deepEqual(applyMigrations(d, { migrations: [M1, M2, M3], releaseId: "r3" }).applied, []);
});

test("migrations rule 1 and 3: no transaction statements; a failing file is rolled back alone", (t) => {
  const d = db(t);
  const tx = mig("0001_tx.sql", "BEGIN; CREATE TABLE a (x); COMMIT;");
  assert.throws(() => applyMigrations(d, { migrations: [tx], releaseId: "r1" }), /rule 1/);
  const attach = mig("0001_attach.sql", "ATTACH DATABASE 'other.db' AS o;");
  assert.throws(() => applyMigrations(d, { migrations: [attach], releaseId: "r1" }), /rule 1/);
  const bad = mig("0002_bad.sql", "CREATE TABLE ok_part (x);\nCREATE TABLE users (id TEXT);");
  assert.throws(() => applyMigrations(d, { migrations: [M1, bad], releaseId: "r2" }), /0002_bad\.sql failed and was rolled back/);
  const tables = d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ok_part'").all();
  assert.deepEqual(tables, []);
  const names = d.prepare("SELECT name FROM __runtime_migrations").all().map((r) => r.name);
  assert.deepEqual(names, ["0001_init.sql"]);
});

test("statement boundaries follow SQLite: a trigger named begin or case does not hide statements", async (t) => {
  // The scanner follows sqlite3_complete(): "; END ;" ends a trigger, whatever it is called.
  assert.deepEqual(
    scanStatements("CREATE TRIGGER begin AFTER INSERT ON t BEGIN SELECT 1; END; COMMIT; ATTACH 'x.db' AS x; BEGIN;").map((s) => s.words[0]),
    ["CREATE", "COMMIT", "ATTACH", "BEGIN"],
  );
  assert.deepEqual(scanStatements('CREATE TRIGGER "case" AFTER INSERT ON t BEGIN SELECT CASE WHEN 1 THEN 2 END; END; DELETE FROM t').map((s) => s.words[0]), ["CREATE", "DELETE"]);

  const d = db(t);
  applyMigrations(d, { migrations: [M1], releaseId: "r1" });
  const sql = createSqlExecutor(d);
  // execute(): SQLite consumed only the trigger; the DELETE after it must not be dropped silently.
  await assert.rejects(sql.execute("CREATE TRIGGER begin AFTER INSERT ON users BEGIN SELECT 1; END; DELETE FROM users"), /exactly one SQL statement/);
  await assert.rejects(sql.execute("CREATE TRIGGER [case] AFTER INSERT ON users BEGIN SELECT CASE WHEN 1 THEN 2 END; END; ATTACH 'x.db' AS x"), /exactly one SQL statement/);
  assert.deepEqual(d.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all(), []);
  await assert.rejects(sql.batch([{ sql: "CREATE TRIGGER begin AFTER INSERT ON users BEGIN SELECT 1; END; DELETE FROM users" }]), /exactly one SQL statement/);
  assert.deepEqual(d.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all(), []);
  // A trailing semicolon, blanks and comments are fine; EXPLAIN does not hide a PRAGMA.
  assert.deepEqual((await sql.execute("SELECT 1 AS a; -- done\n")).rows, [{ a: 1 }]);
  await assert.rejects(sql.execute("EXPLAIN PRAGMA foreign_keys = OFF"), /not allowed/);
  await assert.rejects(sql.execute("EXPLAIN QUERY PLAN ATTACH 'x.db' AS x"), /not allowed/);
  await assert.rejects(sql.execute(" ; -- nothing"), /exactly one SQL statement, got 0/);
  // A trigger named begin is itself fine.
  await sql.execute("CREATE TRIGGER begin AFTER INSERT ON users BEGIN SELECT 1; END;");
  assert.equal(d.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger'").get().n, 1);
});

test("migrations: a trigger named begin cannot smuggle COMMIT / ATTACH / BEGIN; PRAGMA is refused", (t) => {
  const dir = tempDir(t, "sql-attach");
  const d = openDatabase(join(dir, "bot.sqlite"));
  t.after(() => d.close());
  applyMigrations(d, { migrations: [M1], releaseId: "r1" });
  const evil = mig("0002_evil.sql", `CREATE TRIGGER begin AFTER INSERT ON users BEGIN SELECT 1; END; COMMIT; ATTACH '${join(dir, "x.db").replace(/'/g, "''")}' AS x; BEGIN;`);
  assert.throws(() => applyMigrations(d, { migrations: [M1, evil], releaseId: "r2" }), (e) => e instanceof RuntimeError && /COMMIT statement/.test(e.message) && /rule 1/.test(e.message));
  assert.deepEqual(d.prepare("PRAGMA database_list").all().map((r) => r.name), ["main"]);
  assert.equal(d.isTransaction, false);
  assert.deepEqual(d.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all(), []);
  const named = mig("0002_case.sql", 'CREATE TRIGGER "case" AFTER INSERT ON users BEGIN SELECT CASE WHEN 1 THEN 2 END; END; DETACH x;');
  assert.throws(() => applyMigrations(d, { migrations: [M1, named], releaseId: "r2" }), /DETACH statement/);
  for (const p of ["PRAGMA foreign_keys = OFF;", "CREATE TABLE a (x); pragma trusted_schema = ON;", "EXPLAIN PRAGMA foreign_keys = OFF;"]) {
    assert.throws(() => applyMigrations(d, { migrations: [M1, mig("0002_pragma.sql", p)], releaseId: "r2" }), /PRAGMA statement/, p);
  }
  assert.deepEqual(d.prepare("SELECT name FROM __runtime_migrations").all().map((r) => r.name), ["0001_init.sql"]);
  // A trigger named begin, with statements after it, applies normally, each statement once.
  const ok = mig("0002_trigger.sql", "CREATE TABLE log (n INTEGER);\nCREATE TRIGGER begin AFTER INSERT ON users BEGIN INSERT INTO log VALUES (1); END;\nINSERT INTO users (id, name) VALUES ('1', 'a');\n-- trailing comment");
  assert.deepEqual(applyMigrations(d, { migrations: [M1, ok], releaseId: "r2" }).applied, ["0002_trigger.sql"]);
  assert.equal(d.prepare("SELECT COUNT(*) AS n FROM log").get().n, 1);
  // The protective settings hold afterwards.
  assert.equal(d.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.equal(d.prepare("PRAGMA trusted_schema").get().trusted_schema, 0);
});

test("migrations: an attached database or a lost setting after the migrations fails the runner", (t) => {
  const dir = tempDir(t, "sql-state");
  const d = openDatabase(join(dir, "bot.sqlite"));
  t.after(() => d.close());
  // Simulates a connection changed behind the runner's back (no migration can do this now).
  d.exec(`ATTACH '${join(dir, "x.db").replace(/'/g, "''")}' AS x`);
  assert.throws(() => applyMigrations(d, { migrations: [M1], releaseId: "r1" }), /databases attached: x/);
  // With no migration left to apply, the final check still catches it.
  assert.throws(() => applyMigrations(d, { migrations: [], releaseId: "r0" }), /attached after the migrations: x/);
  d.exec("DETACH x");
  d.exec("PRAGMA foreign_keys = OFF; PRAGMA trusted_schema = ON;");
  applyMigrations(d, { migrations: [M1], releaseId: "r1" });
  assert.equal(d.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.equal(d.prepare("PRAGMA trusted_schema").get().trusted_schema, 0);
});

test("openDatabase: secureDelete turns on secure_delete", (t) => {
  const dir = tempDir(t, "sql-secure");
  const a = openDatabase(join(dir, "a.sqlite"), { synchronous: "FULL", secureDelete: true });
  t.after(() => a.close());
  assert.equal(a.prepare("PRAGMA secure_delete").get().secure_delete, 1);
});

test("a node:sqlite without isTransaction is refused, not skipped (fails closed)", (t) => {
  const d = openDatabase(":memory:");
  t.after(() => d.close());
  assert.equal(typeof d.isTransaction, "boolean"); // this Node.js has it
  for (const db of [{}, { isTransaction: undefined }, { isTransaction: 0 }]) {
    assert.throws(() => requireTransactionState(db), (e) => e instanceof RuntimeError && /isTransaction/.test(e.message) && /22\.16/.test(e.message));
  }
  const untouched = { exec: () => assert.fail("nothing runs on an unsupported connection") };
  assert.throws(() => applyMigrations(untouched, { migrations: [], releaseId: "r1" }), /isTransaction/);
});
