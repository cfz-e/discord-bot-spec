# discord-bot-spec

Open specifications shared by **Discord bots** and the **tools that deploy them**. A bot describes what it needs in two machine-readable files; any deployer that implements these specifications can run it. Bots and deployers depend only on this repository, never on each other, and nothing here names a cloud provider or product.

> **Status: Draft (v1 not yet released).** Until the first tagged release, v1 documents may still change. English is authoritative.

## Specifications

| Spec | Defines | Schema |
|---|---|---|
| [Gateway protocol v1](spec/gateway-protocol/v1.md) | How Discord Gateway events are delivered to a bot over HTTP: Ed25519-signed requests, deterministic event ids, retries. Test vectors: [`test-vectors/gateway-protocol/v1.json`](test-vectors/gateway-protocol/v1.json) | — |
| [Gateway filter rules v1](spec/gateway-filter/v1.md) | Which Gateway events a forwarder delivers to a bot: rules the bot declares as CEL expressions in a restricted profile with a cost limit, the variables they see, and the state the forwarder tracks for them. Test vectors: [`test-vectors/gateway-filter/v1.json`](test-vectors/gateway-filter/v1.json) | — |
| [Service protocol v1](spec/service-protocol/v1.md) | How a deployer's broker delivers calls from one bot to the operations another bot offers: Ed25519-signed requests, the acting Discord user, results and error codes, grants. Includes the operation list a provider may publish. Test vectors: [`test-vectors/service-protocol/v1.json`](test-vectors/service-protocol/v1.json) | [`schemas/service-protocol/v1.json`](schemas/service-protocol/v1.json) (operation list) |
| [Requirements v1](spec/requirements/v1.md) | `requirements.json`: what a bot needs from its environment (HTTP routes, SQL, queue, schedule, timers, Gateway, operations offered to and called on other bots) and how it is installed (OAuth2 scopes, permissions) | [`schemas/requirements/v1.json`](schemas/requirements/v1.json) |
| [Config schema v1](spec/config-schema/v1.md) | `config.schema.json`: a JSON Schema for the bot's configuration, with `x-secret`, `x-generate`, `x-platform-filled`, `x-toggle` | [`schemas/config-schema/v1.json`](schemas/config-schema/v1.json) (meta schema) |
| [JS module v1](spec/js-module/v1.md) | How a JavaScript bot is packaged and hosted: `createApp(config, ports)`, `fetch` / `handleJob` / `handleScheduled` / `handleTimer`, ports semantics (including the `services` port for calling other bots) | — |
| [Reminders v1](spec/reminders/v1.md) | What members see from a bot that posts reminders: never early, at most once per due time, late notes, repeats across daylight saving time, optional quiet hours and follow-ups, delivery failures, mentions. Builds on `timers`; followed by choice, not selected by `requirements.json` | — |

How they fit together:

```
bot package (npm / release asset)
  ├─ code: createApp(config, ports) ........ js-module v1
  ├─ requirements.json  (generated) ........ requirements v1
  ├─ config.schema.json (generated) ........ config-schema v1
  └─ migrations/
                    │ read without executing the bot
                    ▼
deployer ── provisions SQL / queue / schedule, fills the configuration,
            starts the bot, delivers Gateway events ...... gateway-protocol v1
            and calls between bots ....................... service-protocol v1
```

- A bot's build **generates** `requirements.json` and `config.schema.json` from its own code and constants, and publishes them with every release. A deployer reads them without running any bot code.
- `requirements.json` `"v"` and `"kind"` select every companion specification; see the version table in [requirements v1 §11](spec/requirements/v1.md#11-versioning). `"v": 1` with `"kind": "js-module"` means js-module v1, config-schema v1, gateway protocol v1, gateway filter rules v1 and service protocol v1.
- `kind: "container"` (bots in any language, packaged as an OCI image) is reserved for a later version.
- Behaviour specifications ([reminders v1](spec/reminders/v1.md)) describe what members see from a kind of bot. They add nothing to the two files; a bot names the ones it follows in its documentation.

Examples (fake values, modelled on a real bot): [`examples/requirements.json`](examples/requirements.json), [`examples/config.schema.json`](examples/config.schema.json), [`examples/service-operations.json`](examples/service-operations.json).

**Building a bot.** [discord-bot-template](https://github.com/cfz-e/discord-bot-template) is a minimal bot that follows these specifications. Its README walks through the steps: [creating a bot from it](https://github.com/cfz-e/discord-bot-template#create-a-new-bot-from-this-template) and [releasing it](https://github.com/cfz-e/discord-bot-template#release).

## Versioning

- Each specification has its own version number (`v1`, `v2`, …), with one file per version: `spec/<name>/v<N>.md`, `schemas/<name>/v<N>.json`, `test-vectors/<name>/v<N>.json`.
- **Once a version is released, its meaning never changes.** Only editorial fixes (typos, wording, examples) that do not change meaning are allowed. Any change in meaning, including a new optional field or a new allowed value, is published as a new version next to the old one; old versions stay available.
- Schemas have stable `$id` URLs. A `requirements.json` may name its schema in `"$schema"` for editor validation. A `config.schema.json` is itself a JSON Schema, so its `"$schema"` is always the draft 2020-12 URL; it is checked against the config-schema meta schema by deployers and by the bot's own tests.
- A new version of a companion specification is published together with a new `requirements` version, so `v` + `kind` always identifies the full set.
- Proposals to change a specification state what changes for bots and what changes for deployers.

## Repository layout

```
spec/            normative documents
schemas/         JSON Schemas (draft 2020-12)
test-vectors/    conformance vectors (keys inside are TEST ONLY)
examples/        example documents (fake values)
tools/           generate and check tools for bots (CLI: bin/discord-bot-spec.mjs)
test/            checks that examples validate, vectors verify and the tools work
runtimes/node/   a Node.js runtime that runs one bot in one process (non-normative)
```

## Tools

The package also ships the build tool every bot uses to produce the two files, so the rules live in one place. A bot depends on this repository (for example `"discord-bot-spec": "github:cfz-e/discord-bot-spec#<commit>"` in `devDependencies`) and calls:

| Command | Where | What it does |
|---|---|---|
| `discord-bot-spec generate <module>` | the bot's `build` script | Imports `<module>`, the bot's compiled manifest exporting `buildRequirements({ migrations, version })` and `buildConfigSchema()`. Reads `migrations/*.sql` (requirements v1 §4 checksums), validates both results against the schemas and the deployer checks, and writes them where `package.json` `exports["./requirements.json"]` and `exports["./config.schema.json"]` point. Nothing is written if a rule fails; a package whose `exports` lack the entries cannot be built |
| `discord-bot-spec check` | the bot's `prepack` script | Checks the built package directory as a deployer will: the js-module v1 §2 `exports`, the module that `exports["."]` names present, both files present and valid, every listed migration present with a matching checksum |
| `discord-bot-spec check <file.tgz>` | the release job, after `npm pack` | The same checks on the tarball itself, i.e. exactly what is shipped. Also catches files the build wrote but `package.json` `"files"` leaves out |

Both `check` forms read files only and run no bot code. With `"prepack": "npm run build && discord-bot-spec check"`, `npm pack` and `npm publish` fail instead of producing a package without valid files; checking the tarball before attaching or publishing it closes the remaining gap. (`npm pack` runs `prepack` even with `--ignore-scripts`, so the tarball check is a separate step rather than part of `prepack`.) The same functions are available as a library from `discord-bot-spec/tools` (`generate`, `checkPackage`, `checkTarball`, `validateRequirements`, `validateConfigSchema`, `readMigrations`, …) for builds that bundle their manifest in memory; the gateway filter rules functions (`compileGatewayRules`, `gatewayRulesChecks`, …) also from `discord-bot-spec/gateway-filter`, which imports no Node.js built-in and so runs in a forwarder on a Worker runtime; and the schemas as `discord-bot-spec/schemas/<name>/v1.json` for a bot's own tests.

The bot still owns the content: which fields its configuration has, its defaults and ranges, its routes and limits. The tool only reads them, checks them and writes them out.

## Checks

```sh
npm install
npm test
```

`npm test` validates the examples against the schemas, runs the deployer checks that JSON Schema cannot express ([`tools/checks.mjs`](tools/checks.mjs), a reference implementation of config-schema v1 §7 and the requirements v1 checks), checks that the schemas reject a set of invalid documents, verifies the gateway protocol test vectors (signatures, time window, event ids) with Node's built-in crypto, and evaluates the gateway filter test vectors with the reference rule evaluator ([`tools/gateway-filter.mjs`](tools/gateway-filter.mjs)).

`npm run test:runtime` runs the tests of the Node.js runtime in `runtimes/node/` (fakes only; no network).

## Implementations (non-normative)

- [`runtimes/node`](runtimes/node/README.md): runs one js-module bot on a single machine in one Node.js process, as deployer, runtime and Gateway forwarder at once. Draft; untested against the real Discord services.

- [discord-bot-template](https://github.com/cfz-e/discord-bot-template): a minimal js-module bot. Its `discord-bot-kit` package verifies gateway protocol v1 requests (`verifyGatewayRequest`) and is tested against the vectors in `test-vectors/`.
- The key pair in the conformance vectors is published and fixed, for tests only.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) (commit messages, pull requests, issues, versioning rules). AI coding agents follow [AGENTS.md](AGENTS.md), which makes those rules mandatory for them.

## License

[MIT](LICENSE).
