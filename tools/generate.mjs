// Build step for a bot: writes requirements.json and config.schema.json from the bot's own code.
//
// The bot provides a "manifest" with two functions built from its own constants:
//   buildRequirements({ migrations, version }) -> requirements.json content
//   buildConfigSchema()                        -> config.schema.json content
// `migrations` is the requirements v1 §4 list read from migrations/, `version` is package.json
// "version". The files are validated before anything is written and are written to the paths that
// package.json `exports` gives them, so a package whose exports do not list them cannot be built.
//
// This runs the bot's own code on the bot author's machine or CI. A deployer never calls it: it
// reads the published files (see check.mjs).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readMigrations } from "./migrations.mjs";
import { directoryReader, migrationFileErrors, packageLayout, readPackageJson, SpecToolError } from "./package.mjs";
import { MAX_REQUIREMENTS_BYTES, validateManifest } from "./validate.mjs";

/** JSON text as written by the generator: two-space indent, trailing newline. */
export const formatJson = (value) => `${JSON.stringify(value, null, 2)}\n`;

export async function generate({ root, manifest, write = true }) {
  if (typeof manifest?.buildRequirements !== "function" || typeof manifest?.buildConfigSchema !== "function") {
    throw new SpecToolError("invalid manifest", ["the manifest must export the functions buildRequirements and buildConfigSchema"]);
  }
  const pkg = readPackageJson(root);
  const { layout, errors: layoutErrors } = packageLayout(pkg);
  if (!layout) throw new SpecToolError("package.json does not declare where the files go", layoutErrors);

  const migrations = readMigrations(root);
  const requirements = await manifest.buildRequirements({ migrations, version: pkg.version });
  const configSchema = await manifest.buildConfigSchema();

  const requirementsText = formatJson(requirements);
  const configSchemaText = formatJson(configSchema);
  const errors = validateManifest(requirements, configSchema);
  // The migration files are checked only against a list that passed validation.
  if (errors.length === 0) errors.push(...migrationFileErrors(directoryReader(root), requirements));
  if (Buffer.byteLength(requirementsText) > MAX_REQUIREMENTS_BYTES) errors.push("requirements.json is larger than 256 KB (requirements v1 §1)");
  if (errors.length > 0) throw new SpecToolError("the generated files do not conform to discord-bot-spec v1", errors);

  if (write) {
    for (const [rel, text] of [[layout.requirementsPath, requirementsText], [layout.configSchemaPath, configSchemaText]]) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
  }
  return { requirements, configSchema, requirementsPath: layout.requirementsPath, configSchemaPath: layout.configSchemaPath };
}
