const { loadDefaultConfig } = require("../src/config");
const { applyRepoConfig, readRepoConfig } = require("../src/github/repoConfig");

function makeContext(respond) {
  return {
    octokit: { rest: { repos: { getContent: jest.fn(respond) } } },
    log: { info: jest.fn(), warn: jest.fn() },
    repo: () => ({ owner: "acme", repo: "widgets" }),
  };
}

const file = (value) => async () => ({
  data: { content: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64") },
});
const httpError = (status) => async () => {
  throw Object.assign(new Error(`HTTP ${status}`), { status });
};

describe("readRepoConfig", () => {
  test("reads the file from the base branch, not from the pull request", async () => {
    const context = makeContext(file({ checks: {} }));

    await expect(readRepoConfig(context, "main", ".github/pr.json")).resolves.toEqual({ checks: {} });

    expect(context.octokit.rest.repos.getContent).toHaveBeenCalledWith({
      owner: "acme",
      repo: "widgets",
      path: ".github/pr.json",
      ref: "main",
    });
  });

  test("treats HTTP 404 as no file", async () => {
    await expect(readRepoConfig(makeContext(httpError(404)), "main", "x.json")).resolves.toBeNull();
  });

  // A rate limit is a 403 too. Taking it for "no file" would drop the rules.
  test.each([403, 502])("passes HTTP %s on, so an outage does not look like missing rules", async (status) => {
    await expect(readRepoConfig(makeContext(httpError(status)), "main", "x.json")).rejects.toThrow(`HTTP ${status}`);
  });

  test("a base branch without the file uses the one of the default branch", async () => {
    const onMain = file({ checks: { labelsRequired: { minCount: 3 } } });
    const context = makeContext((args) => (args.ref === "main" ? onMain() : httpError(404)()));
    context.payload = { repository: { default_branch: "main" } };

    await expect(readRepoConfig(context, "old-release", "x.json")).resolves.toEqual({
      checks: { labelsRequired: { minCount: 3 } },
    });
  });

  test.each(["{oops", "[]"])("refuses a broken file: %s", async (content) => {
    await expect(readRepoConfig(makeContext(file(content)), "main", "x.json")).rejects.toThrow(
      /Invalid config x\.json at main/
    );
  });
});

describe("applyRepoConfig", () => {
  const config = { ...loadDefaultConfig(), repoConfigPath: ".github/pr.json" };

  test("is off unless a path is configured", async () => {
    const context = makeContext(file({ checks: {} }));

    await expect(applyRepoConfig(context, "main", loadDefaultConfig())).resolves.toEqual(loadDefaultConfig());

    expect(context.octokit.rest.repos.getContent).not.toHaveBeenCalled();
  });

  test("merges the repository's rules over the server's", async () => {
    const context = makeContext(file({ checks: { bigPrWarning: { maxChanges: 9 } }, exemptions: { drafts: true } }));

    const effective = await applyRepoConfig(context, "main", config);

    expect(effective.checks.bigPrWarning).toEqual({ ...config.checks.bigPrWarning, maxChanges: 9 });
    expect(effective.exemptions).toEqual({ drafts: true, authors: [] });
    expect(effective.checks.labelsRequired).toEqual(config.checks.labelsRequired);
  });

  test("does not let a repository rename the check run", async () => {
    const context = makeContext(file({ checkRun: { name: "Other" } }));

    const effective = await applyRepoConfig(context, "main", config);

    expect(effective.checkRun).toEqual(config.checkRun);
    expect(context.log.warn).toHaveBeenCalledWith(expect.stringContaining("checkRun"));
  });

  test("keeps the server's rules when the repository has no file", async () => {
    await expect(applyRepoConfig(makeContext(httpError(404)), "main", config)).resolves.toBe(config);
  });
});
