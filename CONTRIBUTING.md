# Contributing to discord-bot-spec

English | [繁體中文](CONTRIBUTING.zh-TW.md)

Thanks for helping out. Please read this before opening an issue or a pull request. This repository holds specifications that bots and deployers implement independently, so a change here is a change to a contract: review is about meaning first, wording second.

The rules below apply to everyone, including AI coding agents ([AGENTS.md](AGENTS.md)).

## Workflow

1. Every proposal and every change in meaning starts as an issue with an assignee; work starts once it is assigned ([Issues](#issues)). Wording fixes, tests and tooling can go straight to a pull request.
2. Create a branch from `main`. Do not push directly to `main`; every change goes through a pull request.
3. Run `npm install`. This also installs the git hook that checks commit messages.
4. Make your change and run `npm test` (validates the examples against the schemas, runs the deployer checks, verifies the test vectors).
5. Open a pull request and fill in the template ([Pull requests](#pull-requests)). CI must pass before it can be merged.
6. Pull requests are squash-merged, so the pull request title becomes the commit message on `main`.

## Shared with bot repositories

Bot repositories that implement these specifications adopt these sections as they are: [Commit messages](#commit-messages), [Pull requests](#pull-requests), [Issues](#issues) and [Triage and domain docs](#triage-and-domain-docs). A bot repository's own CONTRIBUTING.md points here and adds only what is specific to it: its commit scopes, issue forms and pull request template. A change merged into one of these sections applies to every bot repository from then on, with no change there.

## Commit messages

All commits must follow [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/) and be written in **English**.

```
<type>(<optional scope>): <short summary in imperative mood>

<optional body: what changed and why>

<optional footer: BREAKING CHANGE: ..., Refs: #123>
```

- Allowed types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`.
- Keep the header within 100 characters. Start the summary with a lowercase letter and do not end it with a period.
- Mark breaking changes with `!` after the type (`feat!: ...`) or a `BREAKING CHANGE:` footer (see [Breaking changes](#breaking-changes)).
- Which type to use for a specification change:
  - `feat`: a new specification, a new version of one, or a new capability in a Draft.
  - `fix`: a correction that makes a Draft say what it was meant to say (a contradiction, a schema that accepts what the text forbids).
  - `docs`: wording that does not change meaning, translations, README.
  - `test`: tests and deployer checks only; `ci`, `build`, `chore` as usual.
- Suggested scopes (not enforced): `requirements`, `config-schema`, `js-module`, `gateway-protocol`, `gateway-filter` (each: the specification and its schema, examples and vectors together), `schemas` (several schemas at once), `examples`, `test-vectors`, `tools`, `runtime-node` (the Node.js runtime in `runtimes/node/`), `deps`.
- Examples:
  - `feat(requirements): add queue.minAttempts`
  - `fix(config-schema): reject defaults inside secret subtrees`
  - `docs(gateway-protocol): clarify the envelope field table`
  - `docs: add zh-TW translation of the contributing guide`

This is enforced in three places:

- **Locally:** the husky `commit-msg` hook runs [commitlint](https://commitlint.js.org/) (`commitlint.config.js`).
- **CI:** every commit in a pull request, and the pull request title, are checked (`.github/workflows/ci.yml`).
- **Review:** `main` only takes changes through pull requests whose checks pass.

Before committing, you can check a message by hand: `printf '%s\n' "<message>" | npx --no-install commitlint`.

## Pull requests

- **One topic per pull request.** A pull request is squash-merged into one commit, so everything in it must fit one Conventional Commits title. Split unrelated changes (for example a new rule and a wording pass over another specification) into separate pull requests.
- **Title:** Conventional Commits, in English, within 100 characters, exactly as for a commit message. It becomes the commit message on `main` and is checked by CI. Use `!` for a breaking change to a Draft.
- **Description:** fill in every section of the [template](.github/pull_request_template.md), in English. Tick one box per checklist group; do not delete groups. State what changes for bots and what changes for deployers.
- **Issues:** link the issue the pull request resolves with `Closes #<n>`, or `Refs #<n>` when it only contributes to it.
- **Implementations:** when a change requires bots or deployers to change, say so in the description and link the pull requests or issues in those projects when they exist.
- **Draft pull requests** are for work in progress. Mark the pull request ready only when `npm test` passes and the template is complete.
- **Keep it reviewable:** respond to review comments with new commits; they are squashed at merge anyway. Do not rewrite history that a reviewer has already read unless asked to.
- **Merging:** CI green, every review conversation resolved, and approval by a maintainer. Only maintainers merge, always with squash.

## Issues

Use the issue forms ([`.github/ISSUE_TEMPLATE/`](.github/ISSUE_TEMPLATE/)); blank issues are turned off.

| Form | Use it for |
|---|---|
| **Specification change** | A proposal to add or change a rule, field, value or specification |
| **Defect** | A contradiction between documents, a schema that accepts what the text forbids (or the reverse), a wrong example or test vector, a bug in `tools/` |

- **Claim before you start.** Several people work on these repositories at once. Every proposal and every feature (in a bot repository: every feature request) starts as an issue, and the issue is assigned to the person who will do the work before anyone starts on it. Check the assignee first: when someone else holds the issue, agree with them in the issue before taking it over. One assignee per issue; unassign yourself when you stop. The pull request links the issue with `Closes #<n>`.
- **Language:** English.
- **Title:** `<area>: <summary>`, where `<area>` is one of the commit scopes above (for example `gateway-filter: allow string matching on message content`, `tools: check rejects a valid tarball`). Start the summary with a lowercase letter and do not end it with a period.
- **One problem per issue.** Name the specification, version and section (for example `requirements v1 §5`).
- **Proposals** state the problem first, then the change, then what changes for bots and what changes for deployers, and whether it would break a Draft or need a new version.
- **Data rules** apply ([Data rules](#data-rules)): no real tokens, IDs, accounts or personal information in issues either.
- A section that can be read in two ways is a defect: report it with the **Defect** form and quote both readings.

## Triage and domain docs

The details live in [`docs/agents/`](docs/agents/) and apply to this repository and to every bot repository alike, for people and AI coding agents:

- [`issue-tracker.md`](docs/agents/issue-tracker.md): issues live in the GitHub Issues of the repository you work in, written as [Issues](#issues) says, with the commands to create, read, assign, link and close them.
- [`triage-labels.md`](docs/agents/triage-labels.md): the triage labels `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`, which every repository has next to the labels of its issue forms.
- [`domain.md`](docs/agents/domain.md): single-context domain docs, `GLOSSARY.md` and `docs/adr/` at the root of each repository, created when a term or decision is first settled.

A bot repository keeps no copy of these files: its AGENTS.md links to them here.

## Specification rules

### Versions

- Each specification is versioned on its own: `spec/<name>/v<N>.md`, `schemas/<name>/v<N>.json`, `test-vectors/<name>/v<N>.json`.
- **Draft**: a version that no tagged release of this repository contains yet. It may still change, including in ways that break bots or deployers written against it; say so in the pull request.
- **Released**: once a tagged release contains a version, its meaning never changes. Only editorial fixes that do not change meaning are allowed (typos, wording, links, examples, translations). Anything else, including a new optional field or a new allowed value, goes into a new version file next to the old one; the old version stays.
- The companion-specification table in `spec/requirements/v<N>.md` (§ Versioning) must stay correct: a new version of a companion specification is published together with a new `requirements` version.

### Keep everything in step

A pull request that changes the meaning of a specification updates, in the same pull request:

- the JSON Schema in `schemas/` (if the specification has one);
- the examples in `examples/`;
- the tests in `test/`, including the deployer checks in `tools/checks.mjs` for rules a schema cannot express;
- the test vectors in `test-vectors/` (if affected);
- cross-references in the other specifications and in `README.md`.

Add tests for both sides of a new rule: a document that must pass and one that must fail.

### Breaking changes

A change is breaking when a bot or deployer that follows the specification today would stop conforming, for example a schema that rejects documents it used to accept, or a new MUST. Released versions never get breaking changes (publish a new version instead). Breaking changes to a Draft are marked with `!` and explained in the pull request.

### Neutral wording

- Describe capabilities, never products: no cloud provider, hosting platform or product names in specifications, schemas or examples.
- Use RFC 2119 keywords (MUST, SHOULD, MAY) only for requirements, and say who the requirement is on (bot, deployer, runtime, forwarder).

## Documentation and translations

- English is the authoritative language. `README.md`, `CONTRIBUTING.md` and everything under `spec/` are authoritative.
- Translations live next to the English file with the locale in the name (for example `CONTRIBUTING.zh-TW.md`) or under a `<locale>/` directory.
- When you change a document, update the English version first. Update the translations in the same pull request when you can; otherwise say in the pull request which translations are out of date.

## Data rules

- Never commit real tokens, API keys, Discord IDs, accounts, email addresses or other personal information. Use obviously fake values in examples, tests and test vectors.
- Keys in `test-vectors/` are published test keys and must be marked TEST ONLY.
- No automated secret scan runs in this repository; reviewers check this by hand.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
