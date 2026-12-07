// Loads a bot package directory the way a deployer must (js-module v1 §2, §6 steps 1–2):
// reads package.json, requirements.json and config.schema.json WITHOUT executing bot code,
// validates them with the spec tools (requirements v1 §2 deployer obligation 1) and only then
// resolves the module to import.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { MAX_REQUIREMENTS_BYTES, migrationFileErrors, migrationSha256, packageLayout, validateManifest } from "../../../tools/index.mjs";
import { RuntimeError, isObject, sha256hex } from "./util.mjs";

/** Absolute path of a package-relative file, or null if it would leave the package root. */
function insideRoot(root, rel) {
  if (typeof rel !== "string" || rel.length === 0 || rel.includes("\\") || isAbsolute(rel)) return null;
  const abs = resolve(root, rel);
  let real;
  try {
    real = realpathSync(abs);
  } catch {
    return null;
  }
  const r = relative(root, real);
  if (r === "" || r.startsWith("..") || isAbsolute(r)) return null;
  return real;
}

/** `(rel) => string | undefined`, refusing paths (or symlinks) that leave the package root. */
function packageReader(root) {
  return (rel) => {
    const abs = insideRoot(root, rel);
    if (!abs) return undefined;
    try {
      if (!statSync(abs).isFile()) return undefined;
      return readFileSync(abs, "utf8");
    } catch {
      return undefined;
    }
  };
}

/** Resolves an `exports["."]` value (string or conditions object) for Node's ESM loader. */
function resolveExportTarget(value, depth = 0) {
  if (typeof value === "string") return value;
  if (!isObject(value) || depth > 8) return null;
  for (const condition of ["node", "import", "default"]) {
    if (condition in value) {
      const r = resolveExportTarget(value[condition], depth + 1);
      if (r) return r;
    }
  }
  return null;
}

/**
 * Reads and validates a bot package. Throws RuntimeError naming every failed rule.
 * Returns { root, pkg, layout, requirements, configSchema, migrations, releaseId, entryPath(which) }.
 */
export function loadBotPackage(dir) {
  let root;
  try {
    root = realpathSync(resolve(dir));
  } catch {
    throw new RuntimeError(`bot package directory ${dir} does not exist`);
  }
  const read = packageReader(root);
  const pkgText = read("package.json");
  if (pkgText === undefined) throw new RuntimeError(`no package.json in ${root}`);
  let pkg;
  try {
    pkg = JSON.parse(pkgText);
  } catch (err) {
    throw new RuntimeError(`package.json is not valid JSON (${err.message})`);
  }
  // js-module v1 §2: locate the files through `exports` alone.
  const { layout, errors: layoutErrors } = packageLayout(pkg);
  if (!layout) throw new RuntimeError("bot package rejected (js-module v1 §2)", layoutErrors);

  const errors = [];
  const readJson = (rel, label) => {
    const text = read(rel);
    if (text === undefined) {
      errors.push(`${label}: ${rel} is not in the package`);
      return {};
    }
    // requirements v1 §1: at most 256 KB.
    if (label === "requirements.json" && Buffer.byteLength(text) > MAX_REQUIREMENTS_BYTES) errors.push("requirements.json is larger than 256 KB (requirements v1 §1)");
    try {
      return { text, value: JSON.parse(text) };
    } catch (err) {
      errors.push(`${label}: ${rel} is not valid JSON (${err.message})`);
      return {};
    }
  };
  const req = readJson(layout.requirementsPath, "requirements.json");
  const schema = readJson(layout.configSchemaPath, "config.schema.json");
  if (errors.length > 0) throw new RuntimeError("bot package rejected", errors);

  // requirements v1 §2 obligation 1 / config-schema v1 §2, §7: schemas and deployer checks.
  errors.push(...validateManifest(req.value, schema.value));
  if (errors.length === 0) errors.push(...migrationFileErrors(read, req.value));
  if (layout.bundlePath && read(layout.bundlePath) === undefined) errors.push(`exports["./bundle"]: ${layout.bundlePath} is not in the package`);
  if (errors.length > 0) throw new RuntimeError("bot package rejected", errors);

  const requirements = req.value;
  const migrations = (requirements.sql?.migrations ?? []).map((m) => {
    const content = read(m.path);
    // requirements v1 §4 rule 4 (checked again right before applying).
    if (content === undefined || migrationSha256(content) !== m.sha256) throw new RuntimeError(`migration ${m.path}: sha256 does not match requirements.json`);
    return { name: m.name, path: m.path, sha256: m.sha256, content };
  });

  function entryPath(which = "main") {
    let rel;
    if (which === "bundle") {
      if (!layout.bundlePath) throw new RuntimeError('the package has no exports["./bundle"] entry (js-module v1 §2)');
      rel = layout.bundlePath;
    } else {
      const target = resolveExportTarget(pkg.exports["."]);
      if (!target || !target.startsWith("./")) throw new RuntimeError('cannot resolve exports["."] to a file for the "node"/"import"/"default" condition (js-module v1 §2)');
      rel = target.slice(2);
    }
    const abs = insideRoot(root, rel);
    if (!abs) throw new RuntimeError(`bot module ${rel} is missing or outside the package`);
    return abs;
  }

  return {
    root,
    pkg,
    layout,
    requirements,
    configSchema: schema.value,
    migrations,
    // Identity of a release for requirements v1 §4 rule 7: requirements v1 §1 says two releases
    // with the same version carry identical files, so the file's hash identifies the release.
    releaseId: sha256hex(req.text),
    entryPath,
    join: (rel) => join(root, rel),
  };
}
