import { readFileSync } from "node:fs";
import Ajv2020Module from "ajv/dist/2020.js";

const Ajv2020 = Ajv2020Module.default ?? Ajv2020Module;
const root = new URL("../", import.meta.url);

export function readJson(path) {
  return JSON.parse(readFileSync(new URL(path, root), "utf8"));
}

/** Ajv for 2020-12 with strict schema checks; type/required strictness is off because meta schemas use them generically. */
export function newAjv() {
  return new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
}

export function errorsOf(validate) {
  return (validate.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ");
}

// The deployer checks live in tools/ so bots and deployers can use them; re-exported for the tests.
export { configSchemaChecks, countPlatformFilled, DISCORD_PERMISSION_BITS, permissionsBitfield, requirementsChecks } from "../tools/checks.mjs";
