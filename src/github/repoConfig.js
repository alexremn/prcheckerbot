const { mergeConfig } = require("../config");

// Reads a repository's JSON config file for pull requests into `baseRef`. The pull
// request's own copy must not count: its author could switch the rules off. A base branch
// without the file uses the default branch's: check runs belong to a commit, so a second
// pull request into an unprotected branch could otherwise turn the first one green.
// Returns null when neither branch has the file.
async function readRepoConfig(context, baseRef, path) {
  const defaultBranch = context.payload?.repository?.default_branch;
  const fromBase = await readConfigFile(context, baseRef, path);
  if (fromBase || !defaultBranch || defaultBranch === baseRef) {
    return fromBase;
  }
  return readConfigFile(context, defaultBranch, path);
}

async function readConfigFile(context, ref, path) {
  const { owner, repo } = context.repo();

  let response;
  try {
    response = await context.octokit.rest.repos.getContent({ owner, repo, path, ref });
  } catch (error) {
    // Only 404 means "no file". 403 is also a rate limit, and ignoring that would
    // silently drop the repository's rules.
    if (error.status === 404) {
      return null;
    }
    throw new Error(`Cannot read config ${path} at ${ref} (the token needs "contents: read"): ${error.message}`);
  }

  try {
    const parsed = JSON.parse(Buffer.from(response.data.content, "base64").toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
    throw new Error("the root must be a JSON object");
  } catch (error) {
    throw new Error(`Invalid config ${path} at ${ref}: ${error.message}`);
  }
}

// App mode: a repository may adjust the rules for itself. The check run name and the
// API settings belong to the server.
async function applyRepoConfig(context, baseRef, config) {
  if (!config || !config.repoConfigPath) {
    return config;
  }

  const repoConfig = await readRepoConfig(context, baseRef, config.repoConfigPath);
  if (!repoConfig) {
    return config;
  }

  const { checks, exemptions, ...other } = repoConfig;
  if (Object.keys(other).length > 0) {
    context.log.warn(`Ignored in ${config.repoConfigPath}: ${Object.keys(other).join(", ")}`);
  }
  const override = Object.fromEntries(
    Object.entries({ checks, exemptions }).filter(([, value]) => value !== undefined)
  );
  return mergeConfig(config, override, context.log);
}

module.exports = {
  applyRepoConfig,
  readRepoConfig,
};
