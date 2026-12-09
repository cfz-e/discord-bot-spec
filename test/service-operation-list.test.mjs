import { test } from "node:test";
import assert from "node:assert/strict";
import { readJson } from "./helpers.mjs";
import { validateOperationList, MAX_OPERATION_LIST_BYTES } from "../tools/index.mjs";

const example = readJson("examples/service-operations.json");
const requirements = readJson("examples/requirements.json");
const variant = (mutate) => { const d = structuredClone(example); mutate(d); return d; };

test("example operation list is valid and matches the example requirements' services.provides", () => {
  assert.deepEqual(validateOperationList(example), []);
  assert.deepEqual(example.operations, requirements.services.provides);
});

const valid = {
  "write operation without timeout": (d) => { d.operations.push({ name: "notes.add", description: "Adds a note.", kind: "write", input: { type: "object" } }); },
  "64 operations": (d) => { d.operations = Array.from({ length: 64 }, (_, i) => ({ name: `op${i}`, description: "x", kind: "read", input: { type: "object" } })); },
};
for (const [name, mutate] of Object.entries(valid)) {
  test(`operation list accepts: ${name}`, () => { assert.deepEqual(validateOperationList(variant(mutate)), []); });
}

const invalid = {
  "v other than 1": (d) => { d.v = 2; },
  "missing v": (d) => { delete d.v; },
  "empty operations": (d) => { d.operations = []; },
  "65 operations": (d) => { d.operations = Array.from({ length: 65 }, (_, i) => ({ name: `op${i}`, description: "x", kind: "read", input: { type: "object" } })); },
  "unknown top-level field": (d) => { d.provider = "x"; },
  "operation with bad name": (d) => { d.operations[0].name = "Notes"; },
  "operation without input": (d) => { delete d.operations[0].input; },
  "operation input not an object schema": (d) => { d.operations[0].input = { type: "array" }; },
  "duplicate operation names": (d) => { d.operations.push(structuredClone(d.operations[0])); },
  "input with an external $ref": (d) => { d.operations[0].input = { type: "object", properties: { q: { $ref: "https://example.test/q.json" } } }; },
};
for (const [name, mutate] of Object.entries(invalid)) {
  test(`operation list rejects: ${name}`, () => { assert.ok(validateOperationList(variant(mutate)).length > 0); });
}

test("operation list over 256 KiB is rejected before parsing rules", () => {
  assert.equal(validateOperationList(example, MAX_OPERATION_LIST_BYTES + 1).length, 1);
  assert.deepEqual(validateOperationList(example, MAX_OPERATION_LIST_BYTES), []);
});
