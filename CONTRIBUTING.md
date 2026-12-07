# Contributing to discord-bot-spec

English | [繁體中文](CONTRIBUTING.zh-TW.md)

Thanks for helping out. Please read this before opening a pull request. This repository holds specifications that bots and deployers implement independently, so a change here is a change to a contract: review is about meaning first, wording second.

## Workflow

1. Create a branch from `main`. Do not push directly to `main`; every change goes through a pull request.
2. Run `npm install`. This also installs the git hook that checks commit messages.
3. Make your change and run `npm test` (validates the examples against the schemas, runs the deployer checks, verifies the test vectors).
4. Open a pull request and fill in the template. CI must pass before it can be merged.
5. Pull requests are squash-merged, so the pull request title becomes the commit message on `main`.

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
- Suggested scopes (not enforced): `requirements`, `config-schema`, `js-module`, `gateway-protocol` (the specification and its schema, examples and vectors together), `schemas` (several schemas at once), `examples`, `test-vectors`, `deps`.
- Examples:
  - `feat(requirements): add queue.minAttempts`
  - `fix(config-schema): reject defaults inside secret subtrees`
  - `docs(gateway-protocol): clarify the envelope field table`
  - `docs: add zh-TW translation of the contributing guide`

This is enforced in three places:

- **Locally:** the husky `commit-msg` hook runs [commitlint](https://commitlint.js.org/) (`commitlint.config.js`).
- **CI:** every commit in a pull request, and the pull request title, are checked (`.github/workflows/ci.yml`).
- **Review:** `main` only takes changes through pull requests whose checks pass.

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
