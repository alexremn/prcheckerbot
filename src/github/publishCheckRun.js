function getCheckRunName(config) {
  return config && config.checkRun && config.checkRun.name ? config.checkRun.name : "PR Checker";
}

// GitHub refuses a longer summary, and then the pull request gets no verdict at all.
const MAX_SUMMARY_LENGTH = 65000;

function truncate(text) {
  return text.length > MAX_SUMMARY_LENGTH ? `${text.slice(0, MAX_SUMMARY_LENGTH)}\n\n(shortened)` : text;
}

function bulletList(messages) {
  return `${messages.map((message) => `- ${message}`).join("\n")}\n\n`;
}

function buildSummary(results) {
  const { failures, warnings, skipped } = results;
  const passed = failures.length === 0;

  if (skipped) {
    return { passed, statusText: `Skipped: ${skipped}`, summary: `No rules were checked: ${skipped}.` };
  }

  if (passed && warnings.length === 0) {
    return {
      passed,
      statusText: "All checks passed",
      summary: "✅ All PR checks passed!",
    };
  }

  let summary = "";

  if (failures.length > 0) {
    summary += "## Failures\n\n";
    summary += bulletList(failures);
  }

  if (warnings.length > 0) {
    summary += "## Warnings\n\n";
    summary += bulletList(warnings);
  }

  if (passed) {
    return {
      passed,
      statusText: `Passed with ${warnings.length} warning${warnings.length > 1 ? "s" : ""}`,
      summary: "✅ All required checks passed.\n\n" + summary,
    };
  }

  return {
    passed,
    statusText: `${failures.length} issue${failures.length > 1 ? "s" : ""} found`,
    summary,
  };
}

function describePassed(passed) {
  return passed && passed.length > 0 ? `Passed: ${passed.join(", ")}\n\n` : "";
}

// Merge queue: the check is required on the queue's temporary commit too. The pull
// requests passed it before they could enter the queue, and every rule judges a pull
// request, not a commit.
async function publishMergeGroupCheckRun(context, headSha, config) {
  const { owner, repo } = context.repo();

  await context.octokit.rest.checks.create({
    owner,
    repo,
    name: getCheckRunName(config),
    head_sha: headSha,
    status: "completed",
    conclusion: "success",
    output: {
      title: "Checked before the merge queue",
      summary: "The pull requests in this group passed the PR checks before they entered the queue.",
    },
  });
}

async function publishCheckRun(context, pr, results, config) {
  // A draft cannot be merged, so it needs no verdict. A neutral one would count for every
  // other pull request with the same commit.
  if (results.skipped && pr.draft) {
    context.log.info(`PR #${pr.number}: ${results.skipped}, no check run`);
    return;
  }

  const checkRunName = getCheckRunName(config);
  const { owner, repo } = context.repo();
  const { passed, statusText, summary } = buildSummary(results);

  await context.octokit.rest.checks.create({
    owner,
    repo,
    name: checkRunName,
    head_sha: pr.head.sha,
    external_id: String(pr.number),
    status: "completed",
    // A neutral check run satisfies branch protection, and shows that nothing was checked.
    conclusion: results.skipped ? "neutral" : passed ? "success" : "failure",
    output: {
      title: statusText,
      summary: truncate(summary),
      text: `${describePassed(results.passed)}Checked PR #${pr.number} at ${new Date().toISOString()}`,
    },
  });

  context.log.info(`Check run created for PR #${pr.number}: ${passed ? "success" : "failure"}`);
}

async function publishErrorCheckRun(context, pr, error, config) {
  const checkRunName = getCheckRunName(config);
  const { owner, repo } = context.repo();
  const message = error && error.message ? error.message : String(error);

  await context.octokit.rest.checks.create({
    owner,
    repo,
    name: checkRunName,
    head_sha: pr.head.sha,
    external_id: String(pr.number),
    status: "completed",
    conclusion: "failure",
    output: {
      title: "PR checker failed to run",
      summary: `## Internal error\n\nThe PR checker encountered an error and could not complete validation.\n\n\`\`\`\n${message}\n\`\`\`\n\nRe-run the check after the issue is resolved.`,
      text: `Checked PR #${pr.number} at ${new Date().toISOString()}`,
    },
  });
}

module.exports = {
  buildSummary,
  getCheckRunName,
  publishCheckRun,
  publishErrorCheckRun,
  publishMergeGroupCheckRun,
};
