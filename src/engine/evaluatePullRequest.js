const { collectPullRequestData } = require("../github/prDataCollector");
const { isEnabled, toLowerStringArray } = require("./helpers");
const { RULE_CATALOG } = require("./ruleCatalog");

function buildDerivedState(pr) {
  const labels = (pr.labels || []).map((label) => String(label.name || "").toLowerCase());

  return {
    labels,
    labelSet: new Set(labels),
    title: pr.title || "",
    body: pr.body || "",
    baseRef: String(pr && pr.base && pr.base.ref ? pr.base.ref : "").toLowerCase(),
    totalChanges: (pr.additions || 0) + (pr.deletions || 0),
  };
}

// Why this pull request is not checked, or null.
function findExemption(pr, config) {
  const exemptions = (config && config.exemptions) || {};
  if (exemptions.drafts === true && pr.draft === true) {
    return "draft pull request";
  }

  const author = String((pr.user && pr.user.login) || "").toLowerCase();
  if (author && toLowerStringArray(exemptions.authors).includes(author)) {
    return `author ${pr.user.login} is exempt`;
  }

  return null;
}

async function evaluatePullRequest(context, pr, config) {
  const skipped = findExemption(pr, config);
  if (skipped) {
    return { failures: [], warnings: [], passed: [], skipped };
  }

  const checks = config && config.checks ? config.checks : {};
  const derived = buildDerivedState(pr);
  const data = await collectPullRequestData(context, pr, config);

  const failures = [];
  const warnings = [];
  const passed = [];

  for (const [checkName, rule] of Object.entries(RULE_CATALOG)) {
    const check = checks[checkName] || {};
    if (!isEnabled(check)) {
      continue;
    }

    const outcome = rule.run({
      check,
      checkName,
      context,
      data,
      derived,
      pr,
    });

    const ruleFailures = Array.isArray(outcome?.failures) ? outcome.failures : [];
    const ruleWarnings = Array.isArray(outcome?.warnings) ? outcome.warnings : [];

    if (check.severity === "warning") {
      warnings.push(...ruleFailures.map((message) => message.replace(/^❌/, "⚠️")));
    } else {
      failures.push(...ruleFailures);
    }
    warnings.push(...ruleWarnings);

    if (ruleFailures.length === 0 && ruleWarnings.length === 0) {
      passed.push(checkName);
    }
  }

  return { failures, warnings, passed };
}

module.exports = {
  buildDerivedState,
  evaluatePullRequest,
};
