# Issue tracker: GitHub

This file applies to discord-bot-spec and to every bot repository that adopts its shared rules ([CONTRIBUTING.md § Shared with bot repositories](../../CONTRIBUTING.md#shared-with-bot-repositories)). "This repository" means the repository you work in.

Issues live as GitHub issues of this repository. The commands below use the `gh` CLI; the GitHub web interface does the same.

## Writing an issue

Every issue follows [CONTRIBUTING.md § Issues](../../CONTRIBUTING.md#issues): English, title `<area>: <summary>` with a commit scope as `<area>`, one problem per issue, the body built from the headings of one of the repository's issue forms (`.github/ISSUE_TEMPLATE/`), and the form's label. Problems in the specification itself go to discord-bot-spec, whichever repository you work in.

## Conventions

- **Create an issue**: `gh issue create --title "..." --label "<form label>" --body-file <file>`. Write multi-line bodies to a file first.
- **Read an issue**: `gh issue view <number> --json number,title,body,labels,comments`.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Make an issue a sub-issue of a parent**: `gh issue create --parent <parent> ...`, or `gh issue edit <parent> --add-sub-issue <child>` afterwards (`gh` 2.94+). Older `gh`: `gh api --method POST repos/<owner>/<repo>/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>` (database id, as in **Blocking** below). Without sub-issues, put `Part of #<parent>` at the top of the child body.
- **Blocking**: GitHub's **native issue dependencies**, the canonical, UI-visible representation. Add an edge with `gh issue create --blocked-by <n>,<n> ...` or `gh issue edit <child> --add-blocked-by <blocker>` (`gh` 2.94+). Older `gh`: `gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`, where `<blocker-db-id>` is the blocker's numeric **database id** (`gh api repos/<owner>/<repo>/issues/<n> --jq .id`, _not_ the `#number` or `node_id`). Where dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Count open blockers**: `gh api repos/<owner>/<repo>/issues/<n> --jq .issue_dependencies_summary.blocked_by` (open blockers only; 0 means startable). `gh issue view <n> --json blockedBy` also lists closed blockers, so filter it: `--jq '[.blockedBy.nodes[] | select(.state == "OPEN")] | length'`.
- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **Check and set the assignee** ([CONTRIBUTING.md § Issues](../../CONTRIBUTING.md#issues), claim before you start): `gh issue view <number> --json assignees --jq '[.assignees[].login]'`; assign with `gh issue edit <number> --add-assignee <login>` (`@me` for yourself), and only with the agreement of the person you work for. Work on a proposal or feature starts only once its issue is assigned to that person.
- **Close**: post the explanation with `gh issue comment <number> --body "..."`, then `gh issue close <number>`. On an already-closed issue, `gh issue close --comment` drops the comment and still exits 0.

Infer the repository from `git remote -v`; `gh` does this automatically when run inside a clone. Before the first `gh issue create` of a session, check the target with `gh repo view --json nameWithOwner`: it is the repository you work in, or `cfz-e/discord-bot-spec` for a problem in the specification.

## Pull requests

Requests come as issues. A pull request carries the work for an issue that already exists and is assigned; it is not itself a request and gets no triage labels.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either: resolve with `gh pr view 42` and fall back to `gh issue view 42`.
