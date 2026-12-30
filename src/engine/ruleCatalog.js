const defaultChecks = require("../../config/default.json").checks;
const {
  asNumber,
  compileRegex,
  countCurrentApprovals,
  getCommitSubject,
  interpolate,
  lowerCaseKeys,
  startsWithPrefix,
  stripTemplate,
  toLowerStringArray,
} = require("./helpers");

const EMPTY_RESULT = { failures: [], warnings: [] };

// Options that work on every rule. See evaluatePullRequest for `severity`.
const COMMON_CONFIG_KEYS = ["enabled", "severity"];

// A pull request can hold thousands of files, and a check run summary has a size limit.
const MAX_LISTED_FILES = 20;

function withFailure(message) {
  return { failures: [message], warnings: [] };
}

function withWarning(message) {
  return { failures: [], warnings: [message] };
}

function createBlockedLabelsRule(defaultFallbackMessage) {
  return {
    requiredData: [],
    configKeys: ["labels", "messages", "fallbackMessage"],
    run({ check, derived }) {
      const labels = toLowerStringArray(check.labels);
      const messages = lowerCaseKeys(check.messages);
      const fallback = check.fallbackMessage || defaultFallbackMessage;

      const failures = labels
        .filter((blockedLabel) => derived.labelSet.has(blockedLabel))
        .map((blockedLabel) => messages[blockedLabel] || interpolate(fallback, { label: blockedLabel }));

      return { failures, warnings: [] };
    },
  };
}

function createCommitPatternRule({ checkName, fallbackPattern, defaultMessage }) {
  return {
    requiredData: ["commits"],
    configKeys: ["pattern", "flags", "message"],
    run({ check, data, context }) {
      const regex = compileRegex({
        checkName,
        pattern: check.pattern,
        flags: check.flags,
        fallback: fallbackPattern,
        logger: context.log,
      });

      const hasMatch =
        Boolean(regex) &&
        data.commits.some((commit) => {
          const message = commit && commit.commit ? commit.commit.message : "";
          return Boolean(message && regex.test(message));
        });

      if (hasMatch) {
        return withFailure(check.message || defaultMessage);
      }

      return EMPTY_RESULT;
    },
  };
}

const MERGE_COMMITS_MESSAGE = "❌ Please rebase to remove merge commits in this PR";
const mergeCommitPatternRule = createCommitPatternRule({
  checkName: "mergeCommits",
  fallbackPattern: /^merge (remote-tracking )?(branch|pull request)/i,
  defaultMessage: MERGE_COMMITS_MESSAGE,
});

const RULE_CATALOG = {
  labelsRequired: {
    requiredData: [],
    configKeys: ["minCount", "message"],
    run({ check, derived }) {
      const minCount = asNumber(check.minCount, 1);
      if (derived.labels.length < minCount) {
        return withFailure(check.message || "❌ Please add labels to this PR");
      }
      return EMPTY_RESULT;
    },
  },

  blockedLabels: createBlockedLabelsRule("❌ PR has blocked label: {label}"),

  titlePatternBlock: {
    requiredData: [],
    configKeys: ["pattern", "flags", "message"],
    run({ check, derived, context }) {
      const regex = compileRegex({
        checkName: "titlePatternBlock",
        pattern: check.pattern,
        flags: check.flags,
        fallback: /\b(wip|work.in.progress|draft)\b/i,
        logger: context.log,
      });

      if (regex && regex.test(derived.title)) {
        return withFailure(check.message || "❌ PR title contains WIP/Draft indicator");
      }

      return EMPTY_RESULT;
    },
  },

  descriptionRequired: {
    requiredData: [],
    configKeys: ["minLength", "message"],
    run({ check, derived }) {
      const minLength = asNumber(check.minLength, 5);
      if (stripTemplate(derived.body).length < minLength) {
        return withFailure(
          check.message || "❌ Please provide a meaningful summary in the Pull Request description"
        );
      }
      return EMPTY_RESULT;
    },
  },

  blockedReviewLabels: createBlockedLabelsRule("❌ PR has blocking review label: {label}"),

  requiredLabels: {
    requiredData: [],
    configKeys: ["groups"],
    run({ check, derived }) {
      const groups = Array.isArray(check.groups) ? check.groups : [];
      const failures = [];

      for (const group of groups) {
        const anyOf = toLowerStringArray(group.anyOf);
        if (anyOf.length === 0) {
          continue;
        }

        const matched = anyOf.some((label) => derived.labelSet.has(label));
        if (!matched) {
          failures.push(group.message || `❌ Missing one of required labels: ${anyOf.join(", ")}`);
        }
      }

      return { failures, warnings: [] };
    },
  },

  minApprovals: {
    requiredData: ["reviews"],
    configKeys: ["required", "message"],
    run({ check, data }) {
      const required = asNumber(check.required, 1);
      const current = countCurrentApprovals(data.reviews);

      if (current < required) {
        const template =
          check.message || "❌ At least {required} approval review(s) required (currently: {current})";
        return withFailure(interpolate(template, { required, current }));
      }

      return EMPTY_RESULT;
    },
  },

  baseBranchAllowed: {
    requiredData: [],
    configKeys: ["allowed", "message"],
    run({ check, derived, pr }) {
      const allowed = toLowerStringArray(check.allowed);
      if (allowed.length === 0) {
        return EMPTY_RESULT;
      }

      if (!allowed.includes(derived.baseRef)) {
        const template =
          check.message ||
          "❌ PR base branch is not allowed (currently: {baseRef}). Allowed: {allowed}";
        return withFailure(
          interpolate(template, {
            baseRef: pr.base.ref,
            allowed: allowed.join(", "),
          })
        );
      }

      return EMPTY_RESULT;
    },
  },

  bigPrWarning: {
    requiredData: [],
    configKeys: ["maxChanges", "message"],
    run({ check, derived, pr }) {
      const maxChanges = asNumber(check.maxChanges, 500);
      if (derived.totalChanges > maxChanges) {
        const template =
          check.message ||
          "⚠️ Big PR: {additions} additions + {deletions} deletions = {totalChanges} total changes";

        return withWarning(
          interpolate(template, {
            additions: pr.additions || 0,
            deletions: pr.deletions || 0,
            totalChanges: derived.totalChanges,
          })
        );
      }

      return EMPTY_RESULT;
    },
  },

  wipCommitMessages: createCommitPatternRule({
    checkName: "wipCommitMessages",
    fallbackPattern: /\b(wip|work.in.progress)\b/i,
    defaultMessage: "❌ PR is a Work in Progress (commit message contains 'WIP')",
  }),

  mergeCommits: {
    ...mergeCommitPatternRule,
    run(args) {
      const { check, data } = args;
      const parentsKnown = data.commits.every((commit) => commit && Array.isArray(commit.parents));
      // A merge commit has two parents, whatever its message says. A pattern in the
      // config is a deliberate choice and still wins.
      if (check.pattern || !parentsKnown) {
        return mergeCommitPatternRule.run(args);
      }
      return data.commits.some((commit) => commit.parents.length > 1)
        ? withFailure(check.message || MERGE_COMMITS_MESSAGE)
        : EMPTY_RESULT;
    },
  },

  fixupCommits: createCommitPatternRule({
    checkName: "fixupCommits",
    fallbackPattern: /^(fixup|squash)!/i,
    defaultMessage: "❌ Contains fixup or squash commits - please squash them before merging",
  }),

  meaningfulCommitMessages: {
    requiredData: ["commits"],
    configKeys: ["minSubjectLength", "disallowedExactSubjects", "disallowedPrefixes", "message"],
    run({ check, data }) {
      const minSubjectLength = asNumber(check.minSubjectLength, 11);
      const disallowedExact = toLowerStringArray(check.disallowedExactSubjects);
      const disallowedPrefixes = toLowerStringArray(check.disallowedPrefixes);

      const hasBadCommit = data.commits.some((commit) => {
        const message = commit && commit.commit ? commit.commit.message : "";
        const subject = getCommitSubject(message);
        if (!subject) {
          return false;
        }

        const normalized = subject.toLowerCase();

        if (subject.length < minSubjectLength) {
          return true;
        }

        if (disallowedExact.includes(normalized)) {
          return true;
        }

        return disallowedPrefixes.some((prefix) => startsWithPrefix(normalized, prefix));
      });

      if (hasBadCommit) {
        return withFailure(
          check.message ||
            "❌ Contains commits with non-meaningful messages (too short, generic, or temporary)"
        );
      }

      return EMPTY_RESULT;
    },
  },

  branchUpToDate: {
    requiredData: ["compare"],
    configKeys: ["maxCommitsBehind", "message"],
    run({ check, data, pr }) {
      const maxBehind = asNumber(check.maxCommitsBehind, 5);
      const commitsBehind =
        data.compare && Number.isFinite(data.compare.behind_by) ? data.compare.behind_by : 0;

      if (commitsBehind > maxBehind) {
        const template =
          check.message ||
          "❌ Branch is {commitsBehind} commits behind {baseRef} (max allowed: {max}). Please rebase.";

        return withFailure(
          interpolate(template, {
            commitsBehind,
            baseRef: pr.base.ref,
            max: maxBehind,
          })
        );
      }

      return EMPTY_RESULT;
    },
  },

  sensitiveFiles: {
    requiredData: ["files"],
    configKeys: ["blockedExtensions", "blockedPatterns", "message"],
    run({ check, data, context }) {
      const blockedExtensions = toLowerStringArray(check.blockedExtensions);
      const blockedPatterns = (Array.isArray(check.blockedPatterns) ? check.blockedPatterns : [])
        .map((pattern) =>
          compileRegex({
            checkName: "sensitiveFiles",
            pattern,
            flags: "i",
            fallback: null,
            logger: context.log,
          })
        )
        .filter(Boolean);

      const blockedFiles = data.files.filter((file) => {
        // Deleting a leaked file is the fix, not the problem.
        if (file.status === "removed") {
          return false;
        }
        const filename = String(file.filename || "").toLowerCase();
        return (
          blockedExtensions.some((ext) => filename.endsWith(ext)) ||
          blockedPatterns.some((regex) => regex.test(filename))
        );
      });

      if (blockedFiles.length > 0) {
        const template = check.message || "❌ PR contains potentially sensitive file: {filename}";
        const hidden = blockedFiles.length - MAX_LISTED_FILES;
        const names = blockedFiles.slice(0, MAX_LISTED_FILES).map((file) => file.filename);
        const filename = names.join(", ") + (hidden > 0 ? ` and ${hidden} more` : "");
        return withFailure(interpolate(template, { filename }));
      }

      return EMPTY_RESULT;
    },
  },

  sensitiveInfoInBody: {
    requiredData: [],
    configKeys: ["pattern", "flags", "message"],
    run({ check, derived, context }) {
      const regex = compileRegex({
        checkName: "sensitiveInfoInBody",
        pattern: check.pattern,
        flags: check.flags,
        fallback: new RegExp(defaultChecks.sensitiveInfoInBody.pattern, "i"),
        logger: context.log,
      });

      if (regex && regex.test(`${derived.title}\n${derived.body}`)) {
        return withFailure(
          check.message || "❌ PR description may contain sensitive information (passwords, secrets, tokens)"
        );
      }

      return EMPTY_RESULT;
    },
  },
};

module.exports = {
  COMMON_CONFIG_KEYS,
  RULE_CATALOG,
};
