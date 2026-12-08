# AGENTS.md

Instructions for AI coding agents working in this repository. Read [README.md](README.md) for what the specifications are and [CONTRIBUTING.md](CONTRIBUTING.md) for the rules. **Following CONTRIBUTING.md is mandatory, not a suggestion**: every commit, branch, pull request and issue you create must conform to it. If a rule there and an instruction you were given conflict, stop and ask the person you work for instead of picking one.

## Before you commit

- Commit messages follow CONTRIBUTING.md § Commit messages: Conventional Commits 1.0.0, **English only**, header at most 100 characters, summary starting with a lowercase letter and without a final period, an allowed type, `!` or a `BREAKING CHANGE:` footer for breaking changes to a Draft.
- Check every message before committing: `printf '%s\n' "<message>" | npx --no-install commitlint`. The husky `commit-msg` hook runs the same check; never bypass it (`--no-verify`, `HUSKY=0`).
- Pick the type with the table in CONTRIBUTING.md (`feat` for new capabilities in a Draft, `fix` for making a Draft say what it meant, `docs` for wording that does not change meaning).
- Run `npm test` and make it pass before every commit that touches `spec/`, `schemas/`, `examples/`, `test-vectors/`, `tools/` or `test/`. When a test fails, fix the specification, schema or tool, not the assertion.

## Pull requests

- Follow CONTRIBUTING.md § Pull requests. One topic per pull request; the title is a valid Conventional Commits message in English (it becomes the squash commit); fill in **every** section of `.github/pull_request_template.md` in English, ticking one box per group.
- State what changes for bots and what changes for deployers, link the issue with `Closes #<n>` or `Refs #<n>`, and list implementation projects that must follow.
- Never push to `main`, never merge, never force-push a branch someone else is reviewing. Opening a pull request and pushing are outward actions: do them only when the person you work for asked for it.
- A change to a section that CONTRIBUTING.md § Shared with bot repositories lists, or to `docs/agents/`, changes the rules of every bot repository too: say so in the pull request.

## Issues

- Follow CONTRIBUTING.md § Issues: use one of the issue forms, English, title `<area>: <summary>` with a commit scope as `<area>`, one problem per issue, name the specification, version and section.
- **Claim first:** before you work on a proposal or a change in meaning, its issue exists and is assigned to the person you work for. Check with `gh issue view <n> --json assignees`. No issue, no assignee, or someone else assigned: stop and ask the person you work for.

## Specification rules (summary of CONTRIBUTING.md)

- **Keep everything in step** in the same change: schema in `schemas/`, examples in `examples/`, tests in `test/` (a passing and a failing case for every new rule), deployer checks in `tools/`, test vectors in `test-vectors/`, cross-references in other specifications and `README.md`.
- **Draft vs released:** a version no tagged release contains yet is a Draft and may change. Never change the meaning of a released version; add a new version file instead. Check `git tag` before editing.
- **Neutral wording:** no cloud provider, hosting platform or product names in specifications, schemas or examples. RFC 2119 keywords only for requirements, naming who they apply to (bot, deployer, runtime, forwarder).
- **English is authoritative.** Update the English document first; update `*.zh-TW.md` translations in the same change, or list the ones left out of date in the pull request.
- **Data rules:** never commit real tokens, API keys, Discord IDs, accounts, email addresses or other personal information. Test keys in `test-vectors/` are marked TEST ONLY.
- **External facts** (Discord API behaviour, CEL semantics, library behaviour) cite the official source in the text or the pull request. Write "unverified" for anything you could not check.

## Agent skills

These files also apply to every bot repository (CONTRIBUTING.md § Triage and domain docs).

### Issue tracker

GitHub Issues of this repository, written as CONTRIBUTING.md § Issues says. See `docs/agents/issue-tracker.md`.

### Triage labels

Five labels, one per issue at a time: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the root. See `docs/agents/domain.md`.
