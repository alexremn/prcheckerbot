jest.mock("../src/workflow/runPrValidation", () => ({ runPrValidation: jest.fn() }));

const { runPrValidation } = require("../src/workflow/runPrValidation");
const { registerWebhookHandlers } = require("../src/runtime/registerWebhookHandlers");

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

function makeApp() {
  const handlers = new Map();

  return {
    events: () => [...handlers.keys()],
    on(events, handler) {
      for (const event of [].concat(events)) {
        handlers.set(event, handler);
      }
    },
    handlerFor(event) {
      const handler = handlers.get(event);
      if (!handler) {
        throw new Error(`no handler registered for ${event}`);
      }
      return handler;
    },
  };
}

function makeContext(payload) {
  return {
    payload,
    octokit: {},
    log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    repo: () => ({ owner: "acme", repo: "widgets" }),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  runPrValidation.mockResolvedValue(undefined);
});

describe("registerWebhookHandlers subscriptions", () => {
  test("subscribes to every event it handles", () => {
    const app = makeApp();

    registerWebhookHandlers(app, {});

    expect(app.events()).toEqual([
      ...PULL_REQUEST_EVENTS,
      "pull_request_review.submitted",
      "pull_request_review.dismissed",
      "check_run.rerequested",
      "check_suite.rerequested",
      "merge_group.checks_requested",
      "push",
    ]);
  });
});

describe("pull_request events", () => {
  test("validates the pull request named by the payload for each subscribed event", async () => {
    const app = makeApp();
    const config = { checkRun: { name: "PR Checker" } };
    registerWebhookHandlers(app, config);

    for (const event of PULL_REQUEST_EVENTS) {
      const pr = { number: 42, title: event };
      await app.handlerFor(event)(makeContext({ pull_request: pr }));

      expect(runPrValidation).toHaveBeenLastCalledWith(expect.anything(), pr, config);
    }

    expect(runPrValidation).toHaveBeenCalledTimes(PULL_REQUEST_EVENTS.length);
  });

  test("passes the same context object it received to runPrValidation", async () => {
    const app = makeApp();
    registerWebhookHandlers(app, {});
    const context = makeContext({ pull_request: { number: 3 } });

    await app.handlerFor("pull_request.synchronize")(context);

    expect(runPrValidation).toHaveBeenCalledWith(context, { number: 3 }, {});
  });

  test("rejects when runPrValidation rejects", async () => {
    const app = makeApp();
    registerWebhookHandlers(app, {});
    runPrValidation.mockRejectedValue(new Error("evaluation blew up"));

    await expect(
      app.handlerFor("pull_request.opened")(makeContext({ pull_request: { number: 9 } }))
    ).rejects.toThrow("evaluation blew up");
  });
});

describe("pull_request_review events", () => {
  test.each(["submitted", "dismissed"])("validates the reviewed pull request when a review is %s", async (action) => {
    const app = makeApp();
    const config = {};
    registerWebhookHandlers(app, config);

    await app.handlerFor(`pull_request_review.${action}`)(makeContext({ pull_request: { number: 12 } }));

    expect(runPrValidation).toHaveBeenCalledWith(expect.anything(), { number: 12 }, config);
  });
});

function attachedPr(number, baseRepoId = 10) {
  return { number, base: { repo: { id: baseRepoId } } };
}

describe("check_run.rerequested", () => {
  function rerequest(checkRun, config = {}) {
    const app = makeApp();
    const context = makeContext({ repository: { id: 10 }, check_run: checkRun });
    registerWebhookHandlers(app, config);
    return { context, done: app.handlerFor("check_run.rerequested")(context) };
  }

  function validatedNumbers() {
    return runPrValidation.mock.calls.map(([, pr]) => pr.number);
  }

  test("revalidates every pull request attached to our check run", async () => {
    await rerequest({ name: "PR Checker", pull_requests: [attachedPr(1), attachedPr(2), attachedPr(3)] }).done;

    expect(validatedNumbers()).toEqual([1, 2, 3]);
  });

  // In a repository that is itself a fork, GitHub also lists pull requests opened
  // against the upstream; those numbers mean something else here.
  test("skips pull requests that target another repository", async () => {
    await rerequest({ name: "PR Checker", pull_requests: [attachedPr(8, 99), attachedPr(9)] }).done;

    expect(validatedNumbers()).toEqual([9]);
  });

  test("ignores a check run rerun that belongs to another app", async () => {
    const { context, done } = rerequest({ name: "Someone Else CI", pull_requests: [attachedPr(4)] });
    await done;

    expect(runPrValidation).not.toHaveBeenCalled();
    expect(context.log.warn).not.toHaveBeenCalled();
  });

  // GitHub sends an empty pull_requests array for pull requests from forks.
  test("revalidates a fork pull request through the number stored in external_id", async () => {
    await rerequest({ name: "PR Checker", pull_requests: [], external_id: "77", head_sha: "f0f0" }).done;

    expect(runPrValidation).toHaveBeenCalledWith(
      expect.anything(),
      { number: 77, head: { sha: "f0f0" } },
      {}
    );
  });

  test.each([
    ["pull_requests is empty and external_id is blank", { pull_requests: [], external_id: "" }],
    ["pull_requests is missing", {}],
    ["pull_requests is not an array", { pull_requests: null, external_id: null }],
    ["external_id is not a number", { pull_requests: [], external_id: "build-9" }],
  ])("warns and skips validation when %s", async (_label, fields) => {
    const { context, done } = rerequest({ name: "PR Checker", ...fields });
    await done;

    expect(context.log.warn).toHaveBeenCalledWith("No PR associated with this check run");
    expect(runPrValidation).not.toHaveBeenCalled();
  });

  test("matches the check run name configured in checkRun.name", async () => {
    const config = { checkRun: { name: "Custom Gate" } };
    await rerequest({ name: "Custom Gate", pull_requests: [attachedPr(31)] }, config).done;
    await rerequest({ name: "PR Checker", pull_requests: [attachedPr(32)] }, config).done;

    expect(validatedNumbers()).toEqual([31]);
  });

  test("falls back to the default check run name when config is undefined", async () => {
    const app = makeApp();
    registerWebhookHandlers(app, undefined);

    await app.handlerFor("check_run.rerequested")(
      makeContext({ repository: { id: 10 }, check_run: { name: "PR Checker", pull_requests: [attachedPr(41)] } })
    );

    expect(validatedNumbers()).toEqual([41]);
  });
});

describe("check_suite.rerequested", () => {
  test("revalidates every pull request in the suite when all checks are re-run", async () => {
    const app = makeApp();
    registerWebhookHandlers(app, {});

    await app.handlerFor("check_suite.rerequested")(
      makeContext({ repository: { id: 10 }, check_suite: { pull_requests: [attachedPr(5), attachedPr(6)] } })
    );

    expect(runPrValidation.mock.calls.map(([, pr]) => pr.number)).toEqual([5, 6]);
  });

  test("warns when the suite lists no pull requests", async () => {
    const app = makeApp();
    const context = makeContext({ repository: { id: 10 }, check_suite: { pull_requests: [] } });
    registerWebhookHandlers(app, {});

    await app.handlerFor("check_suite.rerequested")(context);

    expect(context.log.warn).toHaveBeenCalledWith("No PR associated with this check suite");
    expect(runPrValidation).not.toHaveBeenCalled();
  });
});

describe("merge queue", () => {
  test("reports the check on the queue's commit", async () => {
    const app = makeApp();
    registerWebhookHandlers(app, {});
    const create = jest.fn();
    const context = makeContext({ merge_group: { head_sha: "queue123" } });
    context.octokit = { rest: { checks: { create } } };

    await app.handlerFor("merge_group.checks_requested")(context);

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ head_sha: "queue123", conclusion: "success" }));
  });
});

describe("push to a base branch", () => {
  const config = { checks: { branchUpToDate: { enabled: true, maxCommitsBehind: 5 } } };

  function pushContext(payload, behindBySha) {
    const context = makeContext({ ref: "refs/heads/main", deleted: false, commits: [{}, {}], ...payload });
    context.octokit = {
      paginate: jest.fn().mockResolvedValue(Object.keys(behindBySha).map((sha, i) => ({ number: i + 1, head: { sha } }))),
      rest: {
        pulls: { list: jest.fn() },
        repos: {
          compareCommits: jest.fn(async ({ head }) => {
            if (behindBySha[head] === "error") {
              throw new Error("502");
            }
            return { data: { behind_by: behindBySha[head] } };
          }),
        },
      },
    };
    return context;
  }

  async function push(context, handlerConfig = config) {
    const app = makeApp();
    registerWebhookHandlers(app, handlerConfig);
    await app.handlerFor("push")(context);
    return runPrValidation.mock.calls.map((call) => call[1].number);
  }

  test("re-checks only the pull requests that this push took over the limit", async () => {
    await expect(push(pushContext({}, { a: 6, b: 5, c: 7, alreadyFailing: 8 }))).resolves.toEqual([1, 3]);
  });

  test("counts from its own commit when another push lands before the check", async () => {
    const context = pushContext({ after: "first-push", commits: [{}] }, { a: 7 });
    context.octokit.rest.repos.compareCommits = jest.fn(async ({ base }) => ({
      data: { behind_by: base === "first-push" ? 6 : 7 },
    }));
    await expect(push(context)).resolves.toEqual([1]);
  });

  test("uses the limit of the repository's own config", async () => {
    const context = pushContext({}, { a: 1 });
    const own = { checks: { branchUpToDate: { maxCommitsBehind: 0 } } };
    context.octokit.rest.repos.getContent = async () => ({
      data: { content: Buffer.from(JSON.stringify(own)).toString("base64") },
    });

    await expect(push(context, { ...config, repoConfigPath: ".github/pr.json" })).resolves.toEqual([1]);
  });

  test("one failed comparison does not stop the others", async () => {
    await expect(push(pushContext({}, { a: "error", b: 6 }))).resolves.toEqual([2]);
  });

  test.each([
    ["a tag", { ref: "refs/tags/v1" }, config],
    ["a deleted branch", { deleted: true }, config],
    ["any push while the rule is off", {}, { checks: { branchUpToDate: { enabled: false } } }],
  ])("ignores %s", async (_label, payload, handlerConfig) => {
    const context = pushContext(payload, { a: 9 });

    await expect(push(context, handlerConfig)).resolves.toEqual([]);

    expect(context.octokit.paginate).not.toHaveBeenCalled();
  });
});
