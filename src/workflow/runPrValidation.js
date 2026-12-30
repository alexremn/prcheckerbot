const { evaluatePullRequest } = require("../engine/evaluatePullRequest");
const { applyRepoConfig } = require("../github/repoConfig");
const { loadPullRequest } = require("../github/loadPullRequest");
const { publishCheckRun, publishErrorCheckRun } = require("../github/publishCheckRun");

// Validations in progress, by pull request.
// ponytail: per process. With several replicas the last writer wins again; a check run
// carries no version to compare, so that would need a shared lock.
const running = new Map();

// Runs one validation per pull request at a time. Two at once can finish in the wrong
// order, and then the older verdict stays. Events that arrive during a run share one
// more run, because each run reads the current state.
function runPrValidation(context, prRef, config) {
  const { owner, repo } = context.repo();
  const key = `${owner}/${repo}#${prRef.number}`;

  const active = running.get(key);
  if (active) {
    active.next = [context, prRef, config];
    return active.done;
  }

  const entry = { next: [context, prRef, config], done: null };
  running.set(key, entry);
  entry.done = drain(entry).finally(() => running.delete(key));
  return entry.done;
}

async function drain(entry) {
  let failure = null;
  while (entry.next) {
    const [context, prRef, config] = entry.next;
    entry.next = null;
    try {
      await validate(context, prRef, config);
      failure = null;
    } catch (error) {
      failure = error;
    }
  }
  if (failure) {
    throw failure;
  }
}

// `prRef` only has to carry the number, and the head SHA for reporting an error.
async function validate(context, prRef, config) {
  const repo = context.payload.repository?.full_name;
  const action = context.payload.action;

  let pr = prRef;
  let results;
  try {
    // The payload is a snapshot. Several events can fire at once (a PR opened with
    // labels), so judging snapshots lets an outdated verdict land last and stick.
    pr = await loadPullRequest(context, prRef.number);
    context.log.info(
      { repo, pr: pr.number, action, url: pr.html_url },
      `PR #${pr.number} ${action ? `(${action}) ` : ""}${repo ? `[${repo}] ` : ""}${pr.title}`,
    );
    results = await evaluatePullRequest(context, pr, await applyRepoConfig(context, pr.base.ref, config));
  } catch (error) {
    context.log.error({ err: error }, `Evaluation failed for PR #${pr.number}`);
    try {
      await publishErrorCheckRun(context, pr, error, config);
    } catch (publishError) {
      context.log.error({ err: publishError }, `Failed to publish error check run for PR #${pr.number}`);
    }
    return;
  }

  await publishCheckRun(context, pr, results, config);
}

module.exports = {
  runPrValidation,
};
