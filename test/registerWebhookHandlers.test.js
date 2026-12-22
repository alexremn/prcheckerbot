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
  test("subscribes to every pull request, review, check run and check suite event it handles", () => {
    const app = makeApp();

    registerWebhookHandlers(app, {});

    expect(app.events()).toEqual([
      ...PULL_REQUEST_EVENTS,
      "pull_request_review.submitted",
      "pull_request_review.dismissed",
      "check_run.rerequested",
      "check_suite.rerequested",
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
