jest.mock("../src/engine/evaluatePullRequest");
jest.mock("../src/github/loadPullRequest");
jest.mock("../src/github/publishCheckRun");

const { evaluatePullRequest } = require("../src/engine/evaluatePullRequest");
const { loadPullRequest } = require("../src/github/loadPullRequest");
const { publishCheckRun, publishErrorCheckRun } = require("../src/github/publishCheckRun");
const { runPrValidation } = require("../src/workflow/runPrValidation");

function makeContext(payload = {}) {
  return {
    octokit: { rest: { checks: { create: jest.fn() } } },
    log: { info: jest.fn(), error: jest.fn() },
    payload: { action: "opened", repository: { full_name: "acme/widgets" }, ...payload },
    repo: () => ({ owner: "acme", repo: "widgets" }),
  };
}

function makePr(overrides = {}) {
  return {
    number: 7,
    title: "Add feature",
    html_url: "https://github.com/acme/widgets/pull/7",
    base: { ref: "main" },
    head: { sha: "abc123" },
    ...overrides,
  };
}

const config = { checkRun: { name: "PR Checker" } };

let currentPr;

beforeEach(() => {
  currentPr = makePr();
  loadPullRequest.mockImplementation(async () => currentPr);
});

afterEach(() => {
  jest.resetAllMocks();
});

describe("runPrValidation pull request state", () => {
  // Opening a PR with labels fires "opened" and "labeled" together; judging the
  // payload snapshots let the older verdict overwrite the newer one.
  test("evaluates the current pull request, not the snapshot in the event payload", async () => {
    const context = makeContext();
    const snapshot = makePr({ labels: [] });
    currentPr = makePr({ labels: [{ name: "qa passed" }], head: { sha: "newer" } });
    const results = { failures: [], warnings: [] };
    evaluatePullRequest.mockResolvedValue(results);

    await runPrValidation(context, snapshot, config);

    expect(loadPullRequest).toHaveBeenCalledWith(context, 7);
    expect(evaluatePullRequest).toHaveBeenCalledWith(context, currentPr, config);
    expect(publishCheckRun).toHaveBeenCalledWith(context, currentPr, results, config);
  });

  test("publishes an error check run on the payload's commit when the pull request cannot be loaded", async () => {
    const context = makeContext();
    const snapshot = makePr();
    const error = new Error("502 bad gateway");
    loadPullRequest.mockRejectedValue(error);

    await runPrValidation(context, snapshot, config);

    expect(publishErrorCheckRun).toHaveBeenCalledWith(context, snapshot, error, config);
    expect(evaluatePullRequest).not.toHaveBeenCalled();
  });
});

describe("runPrValidation logging", () => {
  test("logs repo, pr number, action and url as structured fields", async () => {
    const context = makeContext();
    evaluatePullRequest.mockResolvedValue({ failures: [], warnings: [] });

    await runPrValidation(context, makePr(), config);

    expect(context.log.info).toHaveBeenCalledWith(
      {
        repo: "acme/widgets",
        pr: 7,
        action: "opened",
        url: "https://github.com/acme/widgets/pull/7",
      },
      expect.any(String)
    );
  });

  test("includes action and repo in the log message when both are present", async () => {
    const context = makeContext();
    evaluatePullRequest.mockResolvedValue({ failures: [], warnings: [] });

    await runPrValidation(context, makePr(), config);

    expect(context.log.info.mock.calls[0][1]).toBe("PR #7 (opened) [acme/widgets] Add feature");
  });

  test("omits the repo segment when payload.repository is undefined", async () => {
    const context = makeContext({ repository: undefined });
    evaluatePullRequest.mockResolvedValue({ failures: [], warnings: [] });

    await runPrValidation(context, makePr(), config);

    expect(context.log.info.mock.calls[0][0].repo).toBeUndefined();
    expect(context.log.info.mock.calls[0][1]).toBe("PR #7 (opened) Add feature");
  });

  test("omits the action segment when payload.action is undefined", async () => {
    const context = makeContext({ action: undefined });
    evaluatePullRequest.mockResolvedValue({ failures: [], warnings: [] });

    await runPrValidation(context, makePr(), config);

    expect(context.log.info.mock.calls[0][0].action).toBeUndefined();
    expect(context.log.info.mock.calls[0][1]).toBe("PR #7 [acme/widgets] Add feature");
  });

  test("omits both segments when the payload carries neither action nor repository", async () => {
    const context = makeContext({ action: undefined, repository: undefined });
    evaluatePullRequest.mockResolvedValue({ failures: [], warnings: [] });

    currentPr = makePr({ title: "" });
    await runPrValidation(context, currentPr, config);

    expect(context.log.info.mock.calls[0][1]).toBe("PR #7 ");
  });

  test("omits the repo segment when repository exists without a full_name", async () => {
    const context = makeContext({ repository: {} });
    evaluatePullRequest.mockResolvedValue({ failures: [], warnings: [] });

    await runPrValidation(context, makePr(), config);

    expect(context.log.info.mock.calls[0][1]).toBe("PR #7 (opened) Add feature");
  });

  test("omits the action segment when payload.action is an empty string", async () => {
    const context = makeContext({ action: "" });
    evaluatePullRequest.mockResolvedValue({ failures: [], warnings: [] });

    await runPrValidation(context, makePr(), config);

    expect(context.log.info.mock.calls[0][1]).toBe("PR #7 [acme/widgets] Add feature");
  });
});

describe("runPrValidation happy path", () => {
  test("publishes the evaluation results as a check run", async () => {
    const context = makeContext();
    const pr = makePr();
    const results = { failures: ["❌ nope"], warnings: ["⚠️ big PR"] };
    evaluatePullRequest.mockResolvedValue(results);

    await runPrValidation(context, pr, config);

    expect(evaluatePullRequest).toHaveBeenCalledWith(context, pr, config);
    expect(publishCheckRun).toHaveBeenCalledWith(context, pr, results, config);
    expect(publishErrorCheckRun).not.toHaveBeenCalled();
    expect(context.log.error).not.toHaveBeenCalled();
  });

  test("resolves to undefined on success", async () => {
    const context = makeContext();
    evaluatePullRequest.mockResolvedValue({ failures: [], warnings: [] });

    await expect(runPrValidation(context, makePr(), config)).resolves.toBeUndefined();
  });

  test("propagates a rejection from publishCheckRun", async () => {
    const context = makeContext();
    evaluatePullRequest.mockResolvedValue({ failures: [], warnings: [] });
    publishCheckRun.mockRejectedValue(new Error("checks: write denied"));

    await expect(runPrValidation(context, makePr(), config)).rejects.toThrow("checks: write denied");
  });
});

describe("runPrValidation when evaluation fails", () => {
  test("logs the error, publishes an error check run and skips the normal check run", async () => {
    const context = makeContext();
    const pr = makePr();
    const error = new Error("boom");
    evaluatePullRequest.mockRejectedValue(error);

    await runPrValidation(context, pr, config);

    expect(context.log.error).toHaveBeenCalledWith({ err: error }, "Evaluation failed for PR #7");
    expect(publishErrorCheckRun).toHaveBeenCalledWith(context, pr, error, config);
    expect(publishCheckRun).not.toHaveBeenCalled();
  });

  test("does not rethrow the evaluation error", async () => {
    const context = makeContext();
    evaluatePullRequest.mockRejectedValue(new Error("boom"));

    await expect(runPrValidation(context, makePr(), config)).resolves.toBeUndefined();
  });

  test("handles a non-Error rejection value", async () => {
    const context = makeContext();
    evaluatePullRequest.mockRejectedValue("string failure");

    await expect(runPrValidation(context, makePr(), config)).resolves.toBeUndefined();

    expect(context.log.error).toHaveBeenCalledWith({ err: "string failure" }, "Evaluation failed for PR #7");
    expect(publishErrorCheckRun).toHaveBeenCalledWith(context, expect.anything(), "string failure", config);
  });

  test("swallows a failure from publishErrorCheckRun and still does not rethrow", async () => {
    const context = makeContext();
    const evaluationError = new Error("boom");
    const publishFailure = new Error("checks: write denied on fork PR");
    evaluatePullRequest.mockRejectedValue(evaluationError);
    publishErrorCheckRun.mockRejectedValue(publishFailure);

    await expect(runPrValidation(context, makePr(), config)).resolves.toBeUndefined();

    expect(context.log.error).toHaveBeenNthCalledWith(1, { err: evaluationError }, "Evaluation failed for PR #7");
    expect(context.log.error).toHaveBeenNthCalledWith(
      2,
      { err: publishFailure },
      "Failed to publish error check run for PR #7"
    );
    expect(publishCheckRun).not.toHaveBeenCalled();
  });
});

describe("runPrValidation with events that overlap", () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
  };

  test("publishes the newest state last, and runs once for all events that arrived meanwhile", async () => {
    const first = deferred();
    const old = { failures: ["old"], warnings: [] };
    const current = { failures: [], warnings: [] };
    evaluatePullRequest.mockReturnValueOnce(first.promise).mockResolvedValue(current);

    const runs = [1, 2, 3].map(() => runPrValidation(makeContext(), makePr(), config));
    first.resolve(old);
    await Promise.all(runs);

    expect(publishCheckRun.mock.calls.map((call) => call[2])).toEqual([old, current]);
  });

  test("different pull requests do not wait for each other", async () => {
    const blocked = deferred();
    evaluatePullRequest.mockReturnValueOnce(blocked.promise).mockResolvedValue({ failures: [], warnings: [] });
    const first = runPrValidation(makeContext(), makePr({ number: 1 }), config);

    await runPrValidation(makeContext(), makePr({ number: 2 }), config);

    expect(publishCheckRun).toHaveBeenCalledTimes(1);
    blocked.resolve({ failures: [], warnings: [] });
    await first;
  });

  test("a failed publish does not cancel the run that follows it", async () => {
    evaluatePullRequest.mockResolvedValue({ failures: [], warnings: [] });
    publishCheckRun.mockRejectedValueOnce(new Error("502"));

    await Promise.all([1, 2].map(() => runPrValidation(makeContext(), makePr(), config)));

    expect(publishCheckRun).toHaveBeenCalledTimes(2);
  });
});
