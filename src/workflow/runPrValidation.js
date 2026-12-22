const { evaluatePullRequest } = require("../engine/evaluatePullRequest");
const { loadPullRequest } = require("../github/loadPullRequest");
const { publishCheckRun, publishErrorCheckRun } = require("../github/publishCheckRun");

// `prRef` only has to carry the number, and the head SHA for reporting an error.
async function runPrValidation(context, prRef, config) {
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
    results = await evaluatePullRequest(context, pr, config);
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
