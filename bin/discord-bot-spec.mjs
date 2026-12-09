#!/usr/bin/env node
// discord-bot-spec CLI. See README "Tools".
import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { checkPackage, checkTarball, generate, SpecToolError } from "../tools/index.mjs";

const USAGE = `Usage:
  discord-bot-spec generate <module>   Import <module> (exports buildRequirements and buildConfigSchema),
                                       validate, and write requirements.json and config.schema.json
                                       where package.json "exports" points.
  discord-bot-spec check               Check the package in the current directory as a deployer will
                                       (exports, the module, both files, migrations). For \`prepack\`.
  discord-bot-spec check <file.tgz>    The same checks on an \`npm pack\` tarball: what is actually
                                       shipped. Neither form runs bot code.`;

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const [command, ...rest] = process.argv.slice(2);
const root = process.cwd();

try {
  if (command === "generate") {
    if (rest.length !== 1) fail(USAGE);
    const manifest = await import(pathToFileURL(resolve(root, rest[0])).href);
    const out = await generate({ root, manifest });
    console.log(`discord-bot-spec: wrote ${out.requirementsPath} and ${out.configSchemaPath}`);
  } else if (command === "check") {
    if (rest.length > 1) fail(USAGE);
    const target = rest[0];
    const { errors } = target === undefined ? checkPackage({ root }) : checkTarball(resolve(root, target));
    const what = target ?? "package";
    if (errors.length > 0) fail(`discord-bot-spec check failed for ${what}:\n${errors.map((e) => `  - ${e}`).join("\n")}`);
    console.log(`discord-bot-spec: ${what} ok (module, requirements.json, config.schema.json, migrations)`);
  } else {
    fail(USAGE);
  }
} catch (err) {
  if (err instanceof SpecToolError) fail(`discord-bot-spec: ${err.message}`);
  throw err;
}
