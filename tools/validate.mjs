// Validates requirements.json and config.schema.json the way a deployer must before accepting a
// release: the JSON Schemas in schemas/, then the deployer checks in checks.mjs. Reads only the
// schemas shipped with this package. Never executes bot code.
import { readFileSync } from "node:fs";
import Ajv2020Module from "ajv/dist/2020.js";
import { configSchemaChecks, requirementsChecks } from "./checks.mjs";

const Ajv2020 = Ajv2020Module.default ?? Ajv2020Module;

/** requirements v1 §1: a single JSON object, at most 256 KB. */
export const MAX_REQUIREMENTS_BYTES = 256 * 1024;

/** The three annotation keywords of config-schema v1 (§3–§5). */
export const ANNOTATION_KEYWORDS = Object.freeze(["x-secret", "x-generate", "x-platform-filled", "x-toggle"]);

const readSchema = (path) => JSON.parse(readFileSync(new URL(`../schemas/${path}`, import.meta.url), "utf8"));
const formatErrors = (errors) => (errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`);

let validators;
function specValidators() {
  if (!validators) {
    const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
    const requirements = ajv.compile(readSchema("requirements/v1.json"));
    validators = {
      requirements,
      configSchema: ajv.compile(readSchema("config-schema/v1.json")),
      operationList: ajv.compile(readSchema("service-protocol/v1.json")),
    };
  }
  return validators;
}

/**
 * Checks a requirements.json document: requirements v1 schema, then the deployer checks
 * (§4 migration names, §6 cron ranges, §8 permission names, §9 operation names and input schemas,
 * and config-schema v1 §7.4 and §7.6 when `configSchema` is given). Returns error strings; empty
 * means valid.
 */
export function validateRequirements(doc, configSchema) {
  const validate = specValidators().requirements;
  if (!validate(doc)) return formatErrors(validate.errors).map((e) => `requirements.json ${e}`);
  const errors = requirementsChecks(doc, configSchema).map((e) => `requirements.json: ${e}`);
  for (const op of doc.services?.provides ?? []) {
    const problem = inputSchemaProblem(op.input);
    if (problem) errors.push(`requirements.json: input of service operation ${op.name} does not compile as a self-contained JSON Schema: ${problem}`);
  }
  return errors;
}

/** requirements v1 §9: an operation's `input` compiles without loading anything from outside the document. */
function inputSchemaProblem(schema) {
  try {
    new Ajv2020({ strict: false, allErrors: true }).compile(schema);
    return null;
  } catch (err) {
    return err.message;
  }
}

/**
 * Checks a config.schema.json document: config-schema v1 meta schema (rules 1–4), the deployer
 * checks of §7.1–7.3, and that it compiles as a JSON Schema validator (what a deployer does with
 * it next). Returns error strings; empty means valid.
 */
export function validateConfigSchema(doc) {
  const validate = specValidators().configSchema;
  if (!validate(doc)) return formatErrors(validate.errors).map((e) => `config.schema.json ${e}`);
  const errors = configSchemaChecks(doc).map((e) => `config.schema.json: ${e}`);
  if (errors.length > 0) return errors;
  try {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    for (const keyword of ANNOTATION_KEYWORDS) ajv.addKeyword({ keyword });
    ajv.compile(doc);
  } catch (err) {
    errors.push(`config.schema.json does not compile as a JSON Schema: ${err.message}`);
  }
  return errors;
}

/** service protocol v1 §6: largest operation list a provider may publish. */
export const MAX_OPERATION_LIST_BYTES = 256 * 1024;

/**
 * Checks an operation list a provider publishes at GET /service-calls (service protocol v1 §6): its
 * schema, then the requirements v1 §9 rules for the operations (unique names, every `input` compiles
 * self-contained). `doc` is the parsed JSON; pass `byteLength` to check the size limit too. Returns
 * error strings; empty means valid.
 */
export function validateOperationList(doc, byteLength) {
  if (byteLength !== undefined && byteLength > MAX_OPERATION_LIST_BYTES) return [`operation list is ${byteLength} bytes (limit ${MAX_OPERATION_LIST_BYTES})`];
  const validate = specValidators().operationList;
  if (!validate(doc)) return formatErrors(validate.errors).map((e) => `operation list ${e}`);
  const errors = [];
  const seen = new Set();
  for (const op of doc.operations) {
    if (seen.has(op.name)) errors.push(`operation list: duplicate service operation name ${op.name}`);
    seen.add(op.name);
    const problem = inputSchemaProblem(op.input);
    if (problem) errors.push(`operation list: input of service operation ${op.name} does not compile as a self-contained JSON Schema: ${problem}`);
  }
  return errors;
}

/** Both files together, including the cross-file check config-schema v1 §7.4. */
export function validateManifest(requirements, configSchema) {
  return [...validateConfigSchema(configSchema), ...validateRequirements(requirements, configSchema)];
}
