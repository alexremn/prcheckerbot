const { collectPullRequestData } = require("../src/github/prDataCollector");
const { RULE_CATALOG } = require("../src/engine/ruleCatalog");

function makeContext(repoSlug = { owner: "acme", repo: "widgets" }) {
  const octokit = {
    paginate: jest.fn().mockResolvedValue([]),
    rest: {
      pulls: {
        listCommits: jest.fn(),
        listFiles: jest.fn(),
        listReviews: jest.fn(),
      },
      repos: {
        compareCommits: jest.fn().mockResolvedValue({ data: { behind_by: 0 } }),
      },
    },
  };

  return {
    octokit,
    log: { info: jest.fn(), warn: jest.fn() },
    repo: () => repoSlug,
  };
}

function makePr(overrides = {}) {
  return {
    number: 42,
    base: { ref: "main" },
    head: { ref: "feature", sha: "abc123" },
    ...overrides,
  };
}

function checksEnablingOnly(...enabledCheckNames) {
  const checks = {};

  for (const checkName of Object.keys(RULE_CATALOG)) {
    checks[checkName] = { enabled: enabledCheckNames.includes(checkName) };
  }

  return checks;
}

function paginatedEndpoints(octokit) {
  return octokit.paginate.mock.calls.map((call) => call[0]);
}

describe("collectPullRequestData required data kinds", () => {
  test("calls no endpoint and defaults compare when every check is disabled", async () => {
    const context = makeContext();

    const data = await collectPullRequestData(context, makePr(), { checks: checksEnablingOnly() });

    expect(context.octokit.paginate).not.toHaveBeenCalled();
    expect(context.octokit.rest.repos.compareCommits).not.toHaveBeenCalled();
    expect(data).toEqual({ commits: [], files: [], compare: { behind_by: 0 }, reviews: [] });
  });

  test("fetches only commits when a commit rule is enabled", async () => {
    const context = makeContext();
    context.octokit.paginate.mockResolvedValue([{ commit: { message: "feat: add" } }]);

    const data = await collectPullRequestData(context, makePr(), {
      checks: checksEnablingOnly("wipCommitMessages"),
    });

    expect(paginatedEndpoints(context.octokit)).toEqual([context.octokit.rest.pulls.listCommits]);
    expect(context.octokit.rest.repos.compareCommits).not.toHaveBeenCalled();
    expect(data.commits).toEqual([{ commit: { message: "feat: add" } }]);
    expect(data.files).toEqual([]);
    expect(data.reviews).toEqual([]);
    expect(data.compare).toEqual({ behind_by: 0 });
  });

  test("fetches only files when sensitiveFiles is enabled", async () => {
    const context = makeContext();
    context.octokit.paginate.mockResolvedValue([{ filename: "id_rsa" }]);

    const data = await collectPullRequestData(context, makePr(), {
      checks: checksEnablingOnly("sensitiveFiles"),
    });

    expect(paginatedEndpoints(context.octokit)).toEqual([context.octokit.rest.pulls.listFiles]);
    expect(context.octokit.rest.repos.compareCommits).not.toHaveBeenCalled();
    expect(data.files).toEqual([{ filename: "id_rsa" }]);
    expect(data.commits).toEqual([]);
    expect(data.reviews).toEqual([]);
  });

  test("fetches only reviews when minApprovals is enabled", async () => {
    const context = makeContext();
    context.octokit.paginate.mockResolvedValue([{ state: "APPROVED", user: { login: "ann" } }]);

    const data = await collectPullRequestData(context, makePr(), {
      checks: checksEnablingOnly("minApprovals"),
    });

    expect(paginatedEndpoints(context.octokit)).toEqual([context.octokit.rest.pulls.listReviews]);
    expect(context.octokit.rest.repos.compareCommits).not.toHaveBeenCalled();
    expect(data.reviews).toEqual([{ state: "APPROVED", user: { login: "ann" } }]);
    expect(data.commits).toEqual([]);
    expect(data.files).toEqual([]);
  });

  test("compares the base branch to the head commit with per_page 1 when branchUpToDate is enabled", async () => {
    const context = makeContext();
    context.octokit.rest.repos.compareCommits.mockResolvedValue({ data: { behind_by: 3 } });

    const data = await collectPullRequestData(context, makePr(), {
      checks: checksEnablingOnly("branchUpToDate"),
    });

    expect(context.octokit.paginate).not.toHaveBeenCalled();
    expect(context.octokit.rest.repos.compareCommits).toHaveBeenCalledWith({
      owner: "acme",
      repo: "widgets",
      base: "main",
      head: "abc123",
      per_page: 1,
    });
    expect(data.compare).toEqual({ behind_by: 3 });
  });

  test("paginates every list endpoint when all data kinds are required", async () => {
    const context = makeContext();

    await collectPullRequestData(context, makePr(), {
      checks: checksEnablingOnly("wipCommitMessages", "sensitiveFiles", "minApprovals", "branchUpToDate"),
    });

    expect(paginatedEndpoints(context.octokit)).toEqual([
      context.octokit.rest.pulls.listCommits,
      context.octokit.rest.pulls.listFiles,
      context.octokit.rest.pulls.listReviews,
    ]);
    expect(context.octokit.rest.repos.compareCommits).toHaveBeenCalledTimes(1);
  });
});

describe("collectPullRequestData head commit", () => {
  // `owner:branch` returns 404 once a fork is deleted, and resolves to the wrong
  // branch when the fork belongs to the base repository's own organisation.
  test.each([
    ["the fork was deleted", null],
    ["the fork belongs to the same owner", { name: "widgets-fork", owner: { login: "acme" } }],
  ])("compares by commit when %s", async (_label, headRepo) => {
    const context = makeContext();
    const pr = makePr({ head: { ref: "main", sha: "f0f0", repo: headRepo } });

    await collectPullRequestData(context, pr, { checks: checksEnablingOnly("branchUpToDate") });

    expect(context.octokit.rest.repos.compareCommits).toHaveBeenCalledWith(
      expect.objectContaining({ base: "main", head: "f0f0" })
    );
  });
});

describe("collectPullRequestData config handling", () => {
  function perPageOf(octokit) {
    return octokit.paginate.mock.calls.map((call) => call[1].per_page);
  }

  test("treats a missing config as every check enabled with the default page size", async () => {
    const context = makeContext();

    await collectPullRequestData(context, makePr(), undefined);

    expect(paginatedEndpoints(context.octokit)).toEqual([
      context.octokit.rest.pulls.listCommits,
      context.octokit.rest.pulls.listFiles,
      context.octokit.rest.pulls.listReviews,
    ]);
    expect(perPageOf(context.octokit)).toEqual([100, 100, 100]);
  });

  test("treats a config without checks as every check enabled", async () => {
    const context = makeContext();

    await collectPullRequestData(context, makePr(), { api: { listPerPage: 25 } });

    expect(perPageOf(context.octokit)).toEqual([25, 25, 25]);
    expect(context.octokit.rest.repos.compareCommits).toHaveBeenCalledWith(
      expect.objectContaining({ per_page: 1 })
    );
  });

  test("falls back to a page size of 100 when api is absent", async () => {
    const context = makeContext();

    await collectPullRequestData(context, makePr(), {
      checks: checksEnablingOnly("wipCommitMessages"),
    });

    expect(perPageOf(context.octokit)).toEqual([100]);
  });

  test("falls back to a page size of 100 when listPerPage is absent", async () => {
    const context = makeContext();

    await collectPullRequestData(context, makePr(), {
      api: {},
      checks: checksEnablingOnly("wipCommitMessages"),
    });

    expect(perPageOf(context.octokit)).toEqual([100]);
  });

  test("falls back to a page size of 100 when listPerPage is not a number", async () => {
    const context = makeContext();

    await collectPullRequestData(context, makePr(), {
      api: { listPerPage: "50" },
      checks: checksEnablingOnly("wipCommitMessages"),
    });

    expect(perPageOf(context.octokit)).toEqual([100]);
  });

  test("falls back to a page size of 100 when listPerPage is NaN", async () => {
    const context = makeContext();

    await collectPullRequestData(context, makePr(), {
      api: { listPerPage: Number.NaN },
      checks: checksEnablingOnly("sensitiveFiles"),
    });

    expect(perPageOf(context.octokit)).toEqual([100]);
  });

  test("falls back to a page size of 100 when listPerPage is Infinity", async () => {
    const context = makeContext();

    await collectPullRequestData(context, makePr(), {
      api: { listPerPage: Number.POSITIVE_INFINITY },
      checks: checksEnablingOnly("minApprovals"),
    });

    expect(perPageOf(context.octokit)).toEqual([100]);
  });

  test("honours a finite listPerPage on every list endpoint", async () => {
    const context = makeContext();

    await collectPullRequestData(context, makePr(), {
      api: { listPerPage: 30 },
      checks: checksEnablingOnly("wipCommitMessages", "sensitiveFiles", "minApprovals"),
    });

    expect(context.octokit.paginate).toHaveBeenCalledWith(context.octokit.rest.pulls.listCommits, {
      owner: "acme",
      repo: "widgets",
      pull_number: 42,
      per_page: 30,
    });
    expect(perPageOf(context.octokit)).toEqual([30, 30, 30]);
  });
});
