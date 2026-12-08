# Triage labels

This file applies to discord-bot-spec and to every bot repository that adopts its shared rules ([CONTRIBUTING.md § Shared with bot repositories](../../CONTRIBUTING.md#shared-with-bot-repositories)).

Every repository has these five labels next to the labels of its issue forms (here `spec-change`, `defect`; in a bot repository its own, such as `bug`, `enhancement`). Each issue carries one of them at a time.

| Label             | Meaning                                                               |
| ----------------- | --------------------------------------------------------------------- |
| `needs-triage`    | New; a maintainer has not evaluated it yet                            |
| `needs-info`      | Waiting on the reporter for more information                          |
| `ready-for-agent` | Fully specified: an AI coding agent can do it without further answers |
| `ready-for-human` | Needs a person to implement it (judgement, access or design work)     |
| `wontfix`         | Will not be done; close the issue with the reason in a comment        |

A maintainer moves an issue from `needs-triage` to one of the others. A `ready-for-*` issue still needs an assignee before work starts ([CONTRIBUTING.md § Issues](../../CONTRIBUTING.md#issues), claim before you start).
