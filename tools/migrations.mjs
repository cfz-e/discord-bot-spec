// requirements v1 §4: the sql.migrations list of a package, read from its migrations/ directory.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** File name convention NNNN_name.sql (requirements v1 §4). */
export const MIGRATION_FILE_RE = /^\d{4}_[a-z0-9_]+\.sql$/;

/** Lowercase hex SHA-256 of the content after normalizing CRLF to LF (requirements v1 §4). */
export function migrationSha256(content) {
  return createHash("sha256").update(String(content).replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

/**
 * The `sql.migrations` entries for every `*.sql` file in `<root>/<dir>`, sorted by name. A `.sql`
 * file that does not follow NNNN_name.sql is an error rather than silently left out. A missing
 * directory gives an empty list.
 */
export function readMigrations(root, dir = "migrations") {
  const abs = join(root, dir);
  if (!existsSync(abs)) return [];
  const files = readdirSync(abs).filter((f) => f.endsWith(".sql")).sort();
  const bad = files.filter((f) => !MIGRATION_FILE_RE.test(f));
  if (bad.length > 0) throw new Error(`migration files must be named NNNN_name.sql: ${bad.map((f) => `${dir}/${f}`).join(", ")}`);
  return files.map((name) => ({
    name,
    path: `${dir}/${name}`,
    sha256: migrationSha256(readFileSync(join(abs, name), "utf8")),
  }));
}
