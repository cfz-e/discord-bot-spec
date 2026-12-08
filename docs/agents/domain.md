# Domain docs

Where a repository records its vocabulary and its decisions, and how to use them. This file applies to discord-bot-spec and to every bot repository that adopts its shared rules ([CONTRIBUTING.md § Shared with bot repositories](../../CONTRIBUTING.md#shared-with-bot-repositories)); each repository keeps its own `GLOSSARY.md` and `docs/adr/`.

## Layout

Single context: one `GLOSSARY.md` and one `docs/adr/` at the repository root.

```
/
├── GLOSSARY.md
└── docs/adr/
    ├── 0001-<decision>.md
    └── 0002-<decision>.md
```

- **`GLOSSARY.md`**: each term of the repository's domain, what it means, and the synonyms to avoid.
- **`docs/adr/`**: one file per architecture decision, numbered in order: the context, the decision, the consequences. A decision that replaces an earlier one says which, and the earlier one is marked superseded.
- In a bot repository, terms the specifications define (bot, deployer, runtime, forwarder, envelope, requirements) mean what discord-bot-spec's `GLOSSARY.md` and `spec/` say; the bot's own `GLOSSARY.md` adds only its own terms.

Neither file has to exist in advance. Create `GLOSSARY.md` when the first term is settled and `docs/adr/` with the first decision, in the change that settles it.

## Before you work on an area

Read `GLOSSARY.md` and the ADRs that touch the area, when they exist.

## Use the glossary's vocabulary

When you name a domain concept (in an issue title, a proposal, a test name, code), use the term as `GLOSSARY.md` defines it, not a synonym it avoids. A concept the glossary lacks is either language the project does not use (reconsider it) or a real gap: add the term to `GLOSSARY.md` in the same change.

## Flag ADR conflicts

A change that contradicts an existing ADR says so explicitly, in the issue or pull request, instead of silently overriding it:

> _Contradicts ADR-0007 (…), but worth reopening because…_

A decision that is reopened gets a new ADR that supersedes the old one.
