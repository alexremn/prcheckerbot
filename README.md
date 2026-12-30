# GitHub PR Checker Bot

[![PR Checks](https://github.com/alexremn/prcheckerbot/actions/workflows/pr.yml/badge.svg)](https://github.com/alexremn/prcheckerbot/actions/workflows/pr.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)](package.json)

A [Probot](https://probot.github.io/) GitHub App that validates Pull Requests using configurable checks.

Runs in two modes:

1. **App mode** — long-running webhook server (Probot). Install once as a GitHub App, validates every PR in every subscribed repo.
2. **Action mode** — drop-in GitHub Action triggered inside a repo's workflow. No deployment, uses the workflow's `GITHUB_TOKEN`.

Both modes share the same rule engine and the same config schema.

## Features

- Config-driven validation rules (all checks can be enabled/disabled)
- Default config committed in the repo
- Custom config file path via env var
- Per-repository rules, warning-only rules, and exemptions for drafts and bots
- Merge queue support
- Rich PR checks: labels, title/body, reviews, commits, branch freshness, and security
- GitHub Check Run output directly on PRs
- Tag-driven releases: GitHub Release, Docker Hub image and Helm chart

## Default Config

Default config is stored at:

- `config/default.json`

The app loads this file automatically.

## Custom Config via Env Var

To override defaults, point `PR_CHECKER_CONFIG_PATH` to a JSON file:

```bash
PR_CHECKER_CONFIG_PATH=./config/my-config.json
```

Custom config is deep-merged with `config/default.json`, so you can override only the fields you need.
You can start from `config/custom.example.json`.

> **Merge semantics:** objects are deep-merged, **arrays are replaced**. If you override
> `blockedLabels.labels` you must list every label you want — the defaults are not concatenated.
> Custom path is resolved against `process.cwd()`; in containers this is the `WORKDIR`.
>
> A value of the wrong type (`"required": "2"`, `"minApprovals": false`) is ignored with a
> warning in the log, and the default stays. To turn a check off, use `"enabled": false`.

Example override:

```json
{
  "checkRun": {
    "name": "My PR Gate"
  },
  "checks": {
    "minApprovals": {
      "enabled": true,
      "required": 2
    },
    "bigPrWarning": {
      "maxChanges": 800
    },
    "requiredLabels": {
      "groups": [
        {
          "anyOf": ["review passed", "code review passed", "approved by tech lead"],
          "message": "❌ Code review approval label is missing"
        },
        {
          "anyOf": ["qa passed", "qa skipped"],
          "message": "❌ QA label is missing"
        }
      ]
    }
  }
}
```

## Upgrading to v2

- **`requiredLabels` is off by default.** The default asked for the labels `review passed` and
  `qa passed`, which failed every pull request in a repository without them. If you rely on
  this gate, switch it on in your config **before** you upgrade:

  ```json
  { "checks": { "requiredLabels": { "enabled": true } } }
  ```

- **`config-path` is read from the base branch**, or from the default branch if the base has no
  such file, so editing the file in a pull request no longer changes that pull request's rules.
  The workflow needs `contents: read`.
  - Protect every branch that pull requests can target, old release branches too: each brings
    its own rules, and a check run belongs to the commit, not to one pull request.
  - With the `pull_request` event, a pull request can still edit the workflow file itself.
    Protect `.github/` with CODEOWNERS, or use App mode, if authors are not trusted.
- **`mergeCommits` looks at the commit's parents**, not at its message. If you set your own
  `pattern`, that still decides.
- **`descriptionRequired` ignores headings and checkbox lines** left over from a template.
- **`sensitiveInfoInBody` recognises the token formats** of GitHub, GitLab, Slack, AWS, Google,
  Stripe and npm, and private keys. Placeholders and plain words after `token:` no longer count.
- **`.jks`, `.keystore`, `.ppk` and `.tfstate` files are forbidden by default.** If a repository
  keeps one on purpose, such as an Android `debug.keystore`, set your own list for the check.
- **App mode does not start without `WEBHOOK_SECRET`.**
- `alexremn/prcheckerbot@v1` and the image tag `latest` stay on version 1.2.0. If you deploy the
  image yourself, use `:2`.

## Per-repository Rules (App mode)

Set `repoConfigPath` in the server's config, for example to `.github/pr-checker.json`. The app
then reads that file from the base branch of each pull request (or from the default branch, if the
base has none) and merges its `checks` and
`exemptions` over the server's config. It is off by default: everyone who can push to a base
branch can then change the rules, and regular expressions from these files run on your server.

## Exemptions

```json
{
  "exemptions": { "drafts": true, "authors": ["dependabot[bot]", "renovate[bot]"] }
}
```

A pull request of an exempt author gets a neutral check run, which also satisfies branch
protection. A draft gets no check run until it is marked as ready.

## Configurable Checks

All checks below support `enabled: true|false`, `severity: "error"|"warning"` and additional
options from `config/default.json`. A rule with `"severity": "warning"` reports the problem
without failing the pull request:

- `labelsRequired`: minimum number of labels
- `blockedLabels`: labels that must block merge
- `titlePatternBlock`: regex for blocked title patterns (for example WIP/Draft)
- `descriptionRequired`: minimum PR description length, not counting headings, checkboxes and
  HTML comments
- `blockedReviewLabels`: labels that block review status (for example product review needed)
- `requiredLabels`: required label groups (`anyOf`), off by default
- `minApprovals`: minimum number of active APPROVED reviews
  - Counts every reviewer, with or without write access. On a public repository anyone can
    approve, so rely on branch protection there.
- `baseBranchAllowed`: allowed target branches
- `bigPrWarning`: warning threshold for changed lines
- `wipCommitMessages`: regex for blocked commit messages
- `mergeCommits`: blocks commits with more than one parent (or that match `pattern`, if set)
- `fixupCommits`: regex for blocked `fixup!/squash!` commits
- `meaningfulCommitMessages`: minimum commit subject length + disallowed subjects/prefixes
- `branchUpToDate`: max commits behind base branch
  - Checked when the pull request changes. In App mode, subscribe the app to **Push** to
    re-check open pull requests when their base branch moves.
- `sensitiveFiles`: blocked file extensions and path patterns (deleted files are allowed)
- `sensitiveInfoInBody`: regex for sensitive data patterns in PR title and body
  - Pattern-based: known token formats, and `password:` / `token:` followed by a value with a
    digit. Disable per repo via `"sensitiveInfoInBody": { "enabled": false }` or tighten the regex.

GitHub's API returns at most 250 commits and 3,000 files per pull request. Checks on commits
and files do not see anything beyond that.

Additional config sections:

- `checkRun.name`: GitHub Check Run name
- `api.listPerPage`: page size for PR-related API list calls

## Setup

### 1. Create a GitHub App

1. Go to GitHub Settings -> Developer settings -> GitHub Apps -> New GitHub App.
2. Configure:
   - Homepage URL: your project URL
   - Webhook URL: `https://<your-host>/api/github/webhooks`
   - Webhook secret: strong random string
3. Permissions (Repository):
   - Checks: Read & Write
   - Contents: Read-only
   - Metadata: Read-only
   - Pull requests: Read-only
4. Subscribe to events:
   - Pull request
   - Pull request review
   - Check run
   - Merge group (only if you use a merge queue; needs the permission Merge queues: Read-only)
   - Push (optional, see `branchUpToDate`)
5. Generate and download the private key.

### 2. Configure Environment

Copy and edit env file:

```bash
cp .env.example .env
```

Required env vars:

```bash
APP_ID=123456
WEBHOOK_SECRET=your-webhook-secret
# Production: prefer mounting the .pem file and pointing PRIVATE_KEY_PATH at it
PRIVATE_KEY_PATH=/run/secrets/github-app.pem
# Development fallback: inline key (escape newlines with \n)
# PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----"
```

> **`WEBHOOK_SECRET` must be set.** The server refuses to start without it: Probot
> would otherwise verify webhooks with a publicly known default secret.

Optional:

- `WEBHOOK_PROXY_URL`
- `LOG_LEVEL`
- `PORT`
- `PR_CHECKER_CONFIG_PATH`

### 3. Run Locally

```bash
npm install
npm run dev
```

## Action Mode

Use directly inside a repository workflow. No GitHub App, no deployment.

```yaml
# .github/workflows/pr-checker.yml
name: PR Checker

on:
  pull_request:
    types: [opened, synchronize, reopened, edited, labeled, unlabeled, ready_for_review, converted_to_draft]
  pull_request_review:
    types: [submitted, dismissed]
  merge_group: # only needed with a merge queue

permissions:
  contents: read
  pull-requests: read
  checks: write

jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - uses: alexremn/prcheckerbot@v2
        with:
          # All inputs are optional.
          config-path: .github/pr-checker.json
          check-run-name: PR Checker
          fail-on-failure: "false" # the check run reports the result, see below
```

**Make `PR Checker` the required check** in your branch protection or ruleset, not the job
(`validate`). With `fail-on-failure: "false"` the job passes even when a rule fails.

With `"true"` the job fails too, and that failure stays on the commit: after the author fixes a
label, the title or the description, `PR Checker` turns green, but GitHub still shows the commit
as failed until the next push. Use `"true"` if you need the job itself to fail, for example where
the check run cannot be created (see Forks below).

### Inputs

| Input              | Default            | Notes                                                              |
| ------------------ | ------------------ | ------------------------------------------------------------------ |
| `github-token`     | `${{ github.token }}` | Needs `pull-requests: read` + `checks: write`, and `contents: read` for `config-path`. |
| `config-path`      | _(empty)_          | Path to a custom rules JSON file, read from the base branch. A file that is not there yet is read from the workspace (needs `actions/checkout`). |
| `check-run-name`   | `PR Checker`       | Name shown on the PR.                                              |
| `fail-on-failure`  | `true`             | Exit non-zero when a rule fails (also fails the job).              |

### Outputs

| Output           | Description                       |
| ---------------- | --------------------------------- |
| `passed`         | `true` when no rules failed.      |
| `failure-count`  | Number of failing rules.          |
| `warning-count`  | Number of warnings emitted.       |

A Markdown step summary is also written to `$GITHUB_STEP_SUMMARY`.

The action pulls the prebuilt image
[`alexremn/prcheckerbot:2`](https://hub.docker.com/r/alexremn/prcheckerbot)
from Docker Hub — no per-run image build.

> **Forks:** `pull_request` events from forks ship a read-only `GITHUB_TOKEN`, so
> the check run cannot be created. With `fail-on-failure: "false"` the result is then
> only in the job summary, and a required `PR Checker` check stays pending. Use
> `pull_request_target` if you need to validate fork PRs — review the
> [security implications][prt-sec] first.

[prt-sec]: https://securitylab.github.com/research/github-actions-preventing-pwn-requests/

## Docker

Build:

```bash
docker build -f .docker/Dockerfile -t prcheckerbot .
```

Run:

```bash
docker run -d \
  --name prcheckerbot \
  -p 3000:3000 \
  -e APP_ID=<app-id> \
  -e WEBHOOK_SECRET=<webhook-secret> \
  -e PRIVATE_KEY="$(cat path/to/private-key.pem)" \
  prcheckerbot
```

The container starts as root, as GitHub requires of Docker actions, and the server switches
to the unprivileged `node` user before it does anything else. If you drop capabilities or
require a non-root container, start it as that user: `--user 1000:1000`.

## GitHub Actions

### Release on Tag Push

Workflow: `.github/workflows/release.yml`

- Trigger: push of a tag matching `v*` (for example `v1.2.3`)
- Auto-generates release notes from commits/PRs since the previous tag
- Tags containing `-` (for example `v1.2.3-rc.1`) are marked as prereleases

Cut a release. Push `main` first and wait for it: GitHub takes the publishing workflows from
`main`, not from the tag.

```bash
git push origin main
git tag v1.2.3
git push origin v1.2.3
```

When the `Release` workflow succeeds, it triggers the Docker Hub and Helm chart workflows.

### Docker Hub Publish on Release

Workflow: `.github/workflows/publish-docker.yml`

- Trigger: the `Release` workflow completing successfully
- Builds `.docker/Dockerfile`
- Pushes multi-arch image (`linux/amd64`, `linux/arm64`) as `:X.Y.Z`, and as `:X` if it is
  the newest release of that major version. `:latest` stays on 1.2.0, which v1 of the action runs
- Then moves the git tag `vX`, which workflows with `uses: alexremn/prcheckerbot@vX` follow

Required repository secrets:

- `DOCKERHUB_USERNAME`
- `DOCKERHUB_TOKEN`

The image is pushed to `<DOCKERHUB_USERNAME>/prcheckerbot`.

### Helm Chart Publish on Release

Workflow: `.github/workflows/helm-release.yml`

- Trigger: the `Release` workflow completing successfully
- Pushes the chart to `oci://ghcr.io/alexremn/prcheckerbot-chart/prcheckerbot`

## Open Source Readiness

The repository includes:

- MIT license (`LICENSE`)
- Contribution guide (`CONTRIBUTING.md`)
- Code of conduct (`CODE_OF_CONDUCT.md`)
- Security policy (`SECURITY.md`)
- Issue templates (`.github/ISSUE_TEMPLATE/*`)
- Pull request template (`.github/pull_request_template.md`)

## Health Endpoints

- `GET /healthz`
- `GET /readyz`

## License

MIT
