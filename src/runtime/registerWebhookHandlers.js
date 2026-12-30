const { applyRepoConfig } = require("../github/repoConfig");
const { asNumber, isEnabled } = require("../engine/helpers");
const { getCheckRunName, publishMergeGroupCheckRun } = require("../github/publishCheckRun");
const { runPrValidation } = require("../workflow/runPrValidation");

const PULL_REQUEST_EVENTS = [
  "pull_request.opened",
  "pull_request.synchronize",
  "pull_request.reopened",
  "pull_request.labeled",
  "pull_request.unlabeled",
  "pull_request.edited",
  "pull_request.ready_for_review",
  "pull_request.converted_to_draft",
];

const PULL_REQUEST_REVIEW_EVENTS = ["pull_request_review.submitted", "pull_request_review.dismissed"];

// This repository's pull requests that a check run or check suite belongs to.
function pullRequestsOf(check, repository) {
  // In a repository that is itself a fork, the list also holds upstream PRs.
  const attached = (check.pull_requests || []).filter((pr) => pr.base.repo.id === repository.id);
  if (attached.length > 0) {
    return attached;
  }

  // GitHub leaves the list empty for PRs from forks, so fall back to the number
  // publishCheckRun stored in `external_id` (check suites have none).
  const number = Number(check.external_id);
  return Number.isInteger(number) && number > 0 ? [{ number, head: { sha: check.head_sha } }] : [];
}

function registerWebhookHandlers(app, config) {
  const checkRunName = getCheckRunName(config);

  async function revalidate(context, check, source) {
    const pullRequests = pullRequestsOf(check, context.payload.repository);
    if (pullRequests.length === 0) {
      context.log.warn(`No PR associated with this ${source}`);
      return;
    }

    // A check run can be attached to several PRs (e.g. same head SHA) —
    // revalidate every one of them, not just the first.
    for (const pullRequest of pullRequests) {
      await runPrValidation(context, pullRequest, config);
    }
  }

  app.on([...PULL_REQUEST_EVENTS, ...PULL_REQUEST_REVIEW_EVENTS], async (context) => {
    await runPrValidation(context, context.payload.pull_request, config);
  });

  app.on("check_run.rerequested", async (context) => {
    const checkRun = context.payload.check_run;

    if (checkRun.name !== checkRunName) {
      return;
    }

    await revalidate(context, checkRun, "check run");
  });

  // "Re-run all checks". GitHub sends this to every app with `checks: write`.
  // ponytail: does nothing for fork PRs (the suite lists none and has no
  // external_id); list the suite's check runs if that matters.
  app.on("check_suite.rerequested", async (context) => {
    await revalidate(context, context.payload.check_suite, "check suite");
  });

  app.on("merge_group.checks_requested", async (context) => {
    await publishMergeGroupCheckRun(context, context.payload.merge_group.head_sha, config);
  });

  // A push to a base branch moves every open pull request further behind it, and sends
  // no event for them. Only arrives if the GitHub App is subscribed to "Push".
  app.on("push", async (context) => {
    const { ref, after, deleted, commits } = context.payload;
    if (!ref.startsWith("refs/heads/") || deleted) {
      return;
    }

    const { owner, repo } = context.repo();
    const base = ref.slice("refs/heads/".length);
    const { checks } = (await applyRepoConfig(context, base, config)) || {};
    const check = (checks && checks.branchUpToDate) || {};
    if (!isEnabled(check)) {
      return;
    }

    const maxBehind = asNumber(check.maxCommitsBehind, 5);
    const { rest } = context.octokit;
    const pullRequests = await context.octokit.paginate(rest.pulls.list, { owner, repo, base, state: "open", per_page: 100 });

    // One at a time: a busy repository has hundreds, and GitHub limits bursts.
    for (const pullRequest of pullRequests) {
      try {
        // Against the pushed commit: the branch itself may already have moved on.
        const { data } = await rest.repos.compareCommits({
          owner,
          repo,
          base: after,
          head: pullRequest.head.sha,
          per_page: 1,
        });
        // Only those that this push took over the limit; the others already failed.
        if (data.behind_by > maxBehind && data.behind_by - commits.length <= maxBehind) {
          await runPrValidation(context, pullRequest, config);
        }
      } catch (error) {
        context.log.error({ err: error }, `Re-check of PR #${pullRequest.number} after a push to ${base} failed`);
      }
    }
  });
}

module.exports = {
  registerWebhookHandlers,
};
