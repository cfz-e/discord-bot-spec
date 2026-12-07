import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkPackage, checkTarball, generate, migrationSha256, readMigrations, SpecToolError } from "../tools/index.mjs";
import { readJson } from "./helpers.mjs";

const exampleRequirements = readJson("examples/requirements.json");
const exampleConfigSchema = readJson("examples/config.schema.json");
const cli = fileURLToPath(new URL("../bin/discord-bot-spec.mjs", import.meta.url));

const PKG = {
  name: "example-bot",
  version: "1.2.3",
  type: "module",
  files: ["dist", "migrations"],
  exports: {
    ".": "./dist/index.js",
    "./requirements.json": "./dist/requirements.json",
    "./config.schema.json": "./dist/config.schema.json",
  },
};

/** A throwaway bot package: package.json, two migrations (one with CRLF), dist/index.js. */
function makePackage(t, pkg = PKG) {
  const root = mkdtempSync(join(tmpdir(), "dbs-tools-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify(pkg, null, 2));
  mkdirSync(join(root, "migrations"));
  writeFileSync(join(root, "migrations", "0001_init.sql"), "CREATE TABLE a (id INTEGER);\r\n");
  writeFileSync(join(root, "migrations", "0002_more.sql"), "CREATE TABLE b (id INTEGER);\n");
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist", "index.js"), "export function createApp() {}\n");
  return root;
}

/** Runs a real `npm pack` (the temp package has no lifecycle scripts) and returns the tarball path. */
function npmPack(root) {
  const out = JSON.parse(execSync("npm pack --json --pack-destination .", { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  return join(root, out[0].filename);
}

const manifest = {
  buildRequirements: ({ migrations, version }) => ({ ...structuredClone(exampleRequirements), version, sql: { ...exampleRequirements.sql, migrations } }),
  buildConfigSchema: () => structuredClone(exampleConfigSchema),
};

test("readMigrations lists NNNN_name.sql files sorted, sha256 over LF-normalized content", (t) => {
  const root = makePackage(t);
  assert.deepEqual(readMigrations(root), [
    { name: "0001_init.sql", path: "migrations/0001_init.sql", sha256: migrationSha256("CREATE TABLE a (id INTEGER);\n") },
    { name: "0002_more.sql", path: "migrations/0002_more.sql", sha256: migrationSha256("CREATE TABLE b (id INTEGER);\n") },
  ]);
});

test("readMigrations rejects a .sql file that does not follow NNNN_name.sql", (t) => {
  const root = makePackage(t);
  writeFileSync(join(root, "migrations", "extra.sql"), "");
  assert.throws(() => readMigrations(root), /NNNN_name\.sql: migrations\/extra\.sql/);
});

test("generate writes both files where package.json exports points, with migrations and version filled in", async (t) => {
  const root = makePackage(t);
  const out = await generate({ root, manifest });
  assert.equal(out.requirementsPath, "dist/requirements.json");
  const req = JSON.parse(readFileSync(join(root, "dist", "requirements.json"), "utf8"));
  assert.equal(req.version, "1.2.3");
  assert.deepEqual(req.sql.migrations.map((m) => m.name), ["0001_init.sql", "0002_more.sql"]);
  assert.deepEqual(JSON.parse(readFileSync(join(root, "dist", "config.schema.json"), "utf8")), exampleConfigSchema);
});

test("generate refuses a package whose exports do not list the two files", async (t) => {
  const { "./config.schema.json": _, ...exports } = PKG.exports;
  const root = makePackage(t, { ...PKG, exports });
  await assert.rejects(generate({ root, manifest }), (err) => err instanceof SpecToolError && /"\.\/config\.schema\.json"/.test(err.message));
});

test("generate refuses output that breaks the spec and writes nothing", async (t) => {
  const root = makePackage(t);
  const bad = { ...manifest, buildConfigSchema: () => ({ ...exampleConfigSchema, properties: { a: { type: "string", "x-secrets": true } } }) };
  await assert.rejects(generate({ root, manifest: bad }), SpecToolError);
  assert.throws(() => readFileSync(join(root, "dist", "requirements.json")), { code: "ENOENT" });
});

test("generate refuses a requirements.json whose migration checksums do not match the files", async (t) => {
  const root = makePackage(t);
  const tampered = {
    ...manifest,
    buildRequirements: (input) => {
      const r = manifest.buildRequirements(input);
      r.sql.migrations[0].sha256 = "0".repeat(64);
      return r;
    },
  };
  await assert.rejects(generate({ root, manifest: tampered }), /sha256 does not match/);
});

test("check passes for a generated package directory", async (t) => {
  const root = makePackage(t);
  await generate({ root, manifest });
  assert.deepEqual(checkPackage({ root }).errors, []);
});

test("check reports a package that was not built", (t) => {
  const root = makePackage(t);
  const { errors } = checkPackage({ root });
  assert.ok(errors.includes("requirements.json: dist/requirements.json is not in the package directory (run the build first)"), errors.join("\n"));
});

test("check reports a migration changed after the build", async (t) => {
  const root = makePackage(t);
  await generate({ root, manifest });
  writeFileSync(join(root, "migrations", "0002_more.sql"), "CREATE TABLE c (id INTEGER);\n");
  assert.deepEqual(checkPackage({ root }).errors, ["migration migrations/0002_more.sql: sha256 does not match requirements.json"]);
});

test("check <tarball> passes for what npm pack produced from a generated package", async (t) => {
  const root = makePackage(t);
  await generate({ root, manifest });
  assert.deepEqual(checkTarball(npmPack(root)).errors, []);
});

test('check <tarball> reports files the build wrote but package.json "files" leaves out', async (t) => {
  const root = makePackage(t, { ...PKG, files: ["dist/index.js"] });
  await generate({ root, manifest });
  assert.deepEqual(checkPackage({ root }).errors, []);
  const { errors } = checkTarball(npmPack(root));
  assert.ok(errors.some((e) => e.startsWith("requirements.json: dist/requirements.json is not in the tarball")), errors.join("\n"));
  assert.ok(errors.some((e) => e.startsWith("config.schema.json: dist/config.schema.json is not in the tarball")), errors.join("\n"));
});

test("check <tarball> reports a file that is not a tarball", (t) => {
  const root = makePackage(t);
  assert.match(checkTarball(join(root, "package.json")).errors[0], /^cannot read /);
});

test("CLI: generate from a module file, check the directory and the tarball", (t) => {
  const root = makePackage(t);
  writeFileSync(join(root, "manifest.mjs"), [
    `const req = ${JSON.stringify(exampleRequirements)};`,
    `export const buildRequirements = ({ migrations, version }) => ({ ...req, version, sql: { ...req.sql, migrations } });`,
    `export const buildConfigSchema = () => (${JSON.stringify(exampleConfigSchema)});`,
  ].join("\n"));
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.match(run("generate", "manifest.mjs"), /wrote dist\/requirements\.json and dist\/config\.schema\.json/);
  assert.match(run("check"), /package ok/);
  assert.match(run("check", npmPack(root)), /\.tgz ok/);
  rmSync(join(root, "dist", "config.schema.json"));
  assert.throws(() => run("check"), (err) => err.status === 1 && /dist\/config\.schema\.json is not in the package directory/.test(err.stderr));
});
