// Checks a bot package the way a deployer will: the js-module v1 §2 layout, the module that
// exports["."] names present, both files present and conforming, and every listed migration
// present with a matching checksum.
//
// - checkPackage({ root }): the package directory, after the build (meant for `prepack`).
// - checkTarball(file): the tarball `npm pack` produced, i.e. exactly what is shipped. This also
//   catches files the build wrote but package.json "files" leaves out.
//
// Reads files only; never executes the bot's code.
import { directoryReader, migrationFileErrors, modulePath, packageLayout } from "./package.mjs";
import { readTarball } from "./tarball.mjs";
import { MAX_REQUIREMENTS_BYTES, validateManifest } from "./validate.mjs";

/** The checks, on any source of package-relative files: `readText(rel) => string | undefined`. */
export function checkFiles(readText, { where = "the package", hint = "" } = {}) {
  const pkgText = readText("package.json");
  if (pkgText === undefined) return { errors: [`package.json is missing from ${where}`] };
  let pkg;
  try {
    pkg = JSON.parse(pkgText);
  } catch (err) {
    return { errors: [`package.json is not valid JSON (${err.message})`] };
  }
  const { layout, errors } = packageLayout(pkg);
  if (!layout) return { errors };

  const readJson = (rel, label) => {
    const text = readText(rel);
    if (text === undefined) {
      errors.push(`${label}: ${rel} is not in ${where}${hint}`);
      return undefined;
    }
    if (label === "requirements.json" && Buffer.byteLength(text) > MAX_REQUIREMENTS_BYTES) errors.push("requirements.json is larger than 256 KB (requirements v1 §1)");
    try {
      return JSON.parse(text);
    } catch (err) {
      errors.push(`${label}: ${rel} is not valid JSON (${err.message})`);
      return undefined;
    }
  };
  const requirements = readJson(layout.requirementsPath, "requirements.json");
  const configSchema = readJson(layout.configSchemaPath, "config.schema.json");
  // The module a runtime imports: a package whose "files" leave it out only fails when it is loaded.
  const entry = modulePath(pkg);
  if (entry.error) errors.push(entry.error);
  else if (readText(entry.path) === undefined) errors.push(`exports["."]: ${entry.path} is not in ${where}${hint}`);
  if (layout.bundlePath && readText(layout.bundlePath) === undefined) errors.push(`exports["./bundle"]: ${layout.bundlePath} is not in ${where}${hint}`);
  if (requirements !== undefined && configSchema !== undefined) {
    const invalid = validateManifest(requirements, configSchema);
    errors.push(...invalid);
    // The migration files are checked only against a list that passed validation.
    if (invalid.length === 0) errors.push(...migrationFileErrors(readText, requirements));
  }
  return { errors };
}

/** The package directory after the build. */
export function checkPackage({ root }) {
  return checkFiles(directoryReader(root), { where: "the package directory", hint: " (run the build first)" });
}

/** An `npm pack` tarball: what will actually be published. */
export function checkTarball(file) {
  let files;
  try {
    files = readTarball(file);
  } catch (err) {
    return { errors: [`cannot read ${file}: ${err.message}`] };
  }
  const readText = (rel) => files.get(rel)?.toString("utf8");
  return checkFiles(readText, { where: "the tarball", hint: ' (add it to package.json "files")' });
}
