const fs = require("node:fs");
const path = require("node:path");
const { Octokit } = require("@octokit/rest");
const { retry } = require("@octokit/plugin-retry");

const OctokitWithRetry = Octokit.plugin(retry);

const { loadConfig, loadDefaultConfig, mergeConfig } = require("../config");
const { evaluatePullRequest } = require("../engine/evaluatePullRequest");
const { loadPullRequest } = require("../github/loadPullRequest");
const {
  publishCheckRun,
  publishErrorCheckRun,
  publishMergeGroupCheckRun,
} = require("../github/publishCheckRun");
const { readRepoConfig } = require("../github/repoConfig");
const { buildActionContext, createConsoleLogger } = require("./buildActionContext");

const SUPPORTED_EVENTS = new Set([
  "pull_request",
  "pull_request_target",
  "pull_request_review",
  "merge_group",
]);

function readEnv(name) {
  const value = process.env[name];
  return value && value.length > 0 ? value : "";
}

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  return ["true", "1", "yes"].includes(String(value).toLowerCase());
}

// Must run before loadConfig() — it only sets the env var loadConfig reads.
function applyConfigPathOverride() {
  const configPath = readEnv("INPUT_CONFIG_PATH");
  if (configPath) {
    process.env.PR_CHECKER_CONFIG_PATH = configPath;
  }
}

// The workspace holds the pull request's own files, so the config file in it can be
// edited by the author to switch the rules off. The base branch has the real one.
async function loadActionConfig(context, baseRef, log) {
  const configPath = readEnv("INPUT_CONFIG_PATH");
  const repoPath = configPath && path.relative(process.cwd(), path.resolve(configPath)).split(path.sep).join("/");

  if (repoPath && !repoPath.startsWith("../")) {
    const fromRepo = await readRepoConfig(context, baseRef, repoPath);
    if (fromRepo) {
      log.info(`Using config ${repoPath} from the repository, not from the pull request`);
      return mergeConfig(loadDefaultConfig(), fromRepo, log);
    }
    log.warn(
      `Config ${repoPath} is not on the base or the default branch yet — ` +
        "using the copy in the workspace, which this pull request can change"
    );
  }

  applyConfigPathOverride();
  return loadConfig(log);
}

function withCheckRunNameOverride(config) {
  const checkRunName = readEnv("INPUT_CHECK_RUN_NAME");
  if (!checkRunName) {
    return config;
  }

  return { ...config, checkRun: { ...(config.checkRun || {}), name: checkRunName } };
}

function writeOutputs(results) {
  const outputPath = readEnv("GITHUB_OUTPUT");
  if (!outputPath) {
    return;
  }

  const passed = results.failures.length === 0;
  const lines = [
    `passed=${passed}`,
    `failure-count=${results.failures.length}`,
    `warning-count=${results.warnings.length}`,
  ].join("\n");

  fs.appendFileSync(outputPath, `${lines}\n`);
}

function writeStepSummary(results) {
  const summaryPath = readEnv("GITHUB_STEP_SUMMARY");
  if (!summaryPath) {
    return;
  }

  const { failures, warnings } = results;
  let body = "# PR Checker\n\n";

  if (results.skipped) {
    body += `Skipped: ${results.skipped}.\n`;
  } else if (failures.length === 0 && warnings.length === 0) {
    body += "✅ All PR checks passed.\n";
  } else {
    if (failures.length > 0) {
      body += "## Failures\n\n";
      body += failures.map((line) => `- ${line}`).join("\n");
      body += "\n\n";
    }
    if (warnings.length > 0) {
      body += "## Warnings\n\n";
      body += warnings.map((line) => `- ${line}`).join("\n");
      body += "\n\n";
    }
  }

  fs.appendFileSync(summaryPath, body);
}

function fail(log, message, code) {
  log.error(message);
  process.exit(code || 2);
}

async function runAction() {
  const log = createConsoleLogger();

  const eventName = readEnv("GITHUB_EVENT_NAME");
  if (!SUPPORTED_EVENTS.has(eventName)) {
    log.warn(`Event "${eventName}" is not supported; nothing to do.`);
    return;
  }

  const token = readEnv("INPUT_GITHUB_TOKEN") || readEnv("GITHUB_TOKEN");
  if (!token) {
    fail(log, "Missing github-token / GITHUB_TOKEN");
  }

  const eventPath = readEnv("GITHUB_EVENT_PATH");
  if (!eventPath) {
    fail(log, "Missing GITHUB_EVENT_PATH (must run inside GitHub Actions)");
  }

  const repository = readEnv("GITHUB_REPOSITORY");
  const [owner, repo] = repository.split("/");
  if (!owner || !repo) {
    fail(log, `Invalid GITHUB_REPOSITORY: "${repository}"`);
  }

  // Untrusted-ish boundary: a missing or truncated event file otherwise threw a
  // raw ENOENT/SyntaxError stack out of main(), instead of the clean exit-2
  // message every other environment problem above produces.
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(eventPath, "utf8"));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("event payload must be a JSON object");
    }
  } catch (error) {
    fail(log, `Failed to read GITHUB_EVENT_PATH (${eventPath}): ${error.message}`);
  }
  const octokit = new OctokitWithRetry({ auth: token, userAgent: "github-prchecker-action" });

  const context = buildActionContext({ octokit, log, owner, repo, payload });

  if (eventName === "merge_group") {
    const { base_sha: baseSha, head_sha: headSha } = payload.merge_group;
    const config = withCheckRunNameOverride(await loadActionConfig(context, baseSha, log));
    await publishMergeGroupCheckRun(context, headSha, config);
    writeOutputs({ failures: [], warnings: [] });
    return;
  }

  let pr = payload.pull_request;
  if (!pr) {
    fail(log, `No pull_request found in event payload for "${eventName}"`);
  }

  const failOnFailure = parseBool(readEnv("INPUT_FAIL_ON_FAILURE"), true);

  // Until the config is loaded, only the name from the input is known.
  let config = withCheckRunNameOverride({});
  let results;
  try {
    // The event file is a snapshot, and re-running a workflow replays the old one:
    // a label added since then would never be seen.
    pr = await loadPullRequest(context, pr.number);
    config = withCheckRunNameOverride(await loadActionConfig(context, pr.base.ref, log));
    results = await evaluatePullRequest(context, pr, config);
  } catch (error) {
    log.error({ err: error }, `Evaluation failed for PR #${pr.number}`);
    try {
      await publishErrorCheckRun(context, pr, error, config);
    } catch (publishError) {
      log.error({ err: publishError }, `Failed to publish error check run for PR #${pr.number}`);
    }

    // A crashed evaluation must still report `passed=false`. Exiting here
    // without writing them left `steps.<id>.outputs.passed` empty, so a
    // downstream `if: ... == 'false'` gate silently did not fire and — with
    // fail-on-failure=false, which also exits 0 — the crash looked like a pass.
    const message = error && error.message ? error.message : String(error);
    const errorResults = { failures: [`❌ PR checker failed to run: ${message}`], warnings: [] };
    writeOutputs(errorResults);
    writeStepSummary(errorResults);

    process.exit(failOnFailure ? 1 : 0);
  }

  // Fork PRs ship a read-only GITHUB_TOKEN — checks.create returns 403.
  // The verdict still has to reach outputs/step summary and the exit code.
  try {
    await publishCheckRun(context, pr, results, config);
  } catch (error) {
    log.error(
      { err: error },
      `Failed to publish check run for PR #${pr.number} (read-only token on fork PRs?); continuing with outputs and summary`
    );
  }

  writeOutputs(results);
  writeStepSummary(results);

  if (results.failures.length > 0 && failOnFailure) {
    process.exit(1);
  }
}

module.exports = {
  SUPPORTED_EVENTS,
  applyConfigPathOverride,
  loadActionConfig,
  parseBool,
  runAction,
  withCheckRunNameOverride,
  writeOutputs,
  writeStepSummary,
};
