const fs = require("node:fs");
const path = require("node:path");

const { COMMON_CONFIG_KEYS, RULE_CATALOG } = require("./engine/ruleCatalog");

const CONFIG_ENV_VAR = "PR_CHECKER_CONFIG_PATH";
const DEFAULT_CONFIG_PATH = path.resolve(__dirname, "../config/default.json");

// Keys that would let a malicious/typoed config reach into Object.prototype.
const UNSAFE_MERGE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// Top-level config keys that are not checks but are still valid.
const KNOWN_ROOT_KEYS = new Set(["checkRun", "api", "checks", "repoConfigPath", "exemptions"]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function kindOf(value) {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

// A value whose type differs from the default is reported and dropped, so the
// default stays. Merging it would not switch a rule off: `"minApprovals": false`
// reads as "no settings", which runs the rule, and `"labels": "wip"` blocks nothing.
function deepMerge(base, override, onTypeMismatch, parentPath = "") {
  if (Array.isArray(base) || Array.isArray(override)) {
    return Array.isArray(override) ? [...override] : [...base];
  }

  if (!isPlainObject(base) || !isPlainObject(override)) {
    return override;
  }

  const merged = { ...base };

  for (const [key, overrideValue] of Object.entries(override)) {
    if (UNSAFE_MERGE_KEYS.has(key)) {
      continue;
    }

    const baseValue = base[key];
    const keyPath = `${parentPath}${key}`;

    if (Object.hasOwn(base, key) && kindOf(baseValue) !== kindOf(overrideValue)) {
      onTypeMismatch?.(keyPath, kindOf(baseValue), kindOf(overrideValue));
      continue;
    }

    if (isPlainObject(baseValue) && isPlainObject(overrideValue)) {
      merged[key] = deepMerge(baseValue, overrideValue, onTypeMismatch, `${keyPath}.`);
      continue;
    }

    if (Array.isArray(overrideValue)) {
      merged[key] = [...overrideValue];
      continue;
    }

    merged[key] = overrideValue;
  }

  return merged;
}

function parseJsonFile(filePath, label) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    throw new Error(`Failed to read ${label} config at ${filePath}: ${error.message}`);
  }

  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new Error("Config root must be a JSON object");
    }
    return parsed;
  } catch (error) {
    throw new Error(`Failed to parse ${label} config at ${filePath}: ${error.message}`);
  }
}

function logInfo(log, message) {
  if (log && typeof log.info === "function") {
    log.info(message);
    return;
  }
  console.info(message);
}

function logWarn(log, message) {
  if (log && typeof log.warn === "function") {
    log.warn(message);
    return;
  }
  console.warn(message);
}

// Config typos are otherwise silent: an unknown check name or option key is
// simply never read, and the rule quietly runs with defaults.
function validateChecksConfig(config, log) {
  for (const key of Object.keys(config)) {
    if (!KNOWN_ROOT_KEYS.has(key)) {
      logWarn(log, `Unknown config key "${key}" — ignored (typo?)`);
    }
  }

  const checks = isPlainObject(config.checks) ? config.checks : {};
  validateRequiredLabelGroups(checks.requiredLabels?.groups, log);

  for (const [checkName, checkConfig] of Object.entries(checks)) {
    const rule = RULE_CATALOG[checkName];
    if (!rule) {
      logWarn(log, `Unknown check "checks.${checkName}" — ignored (typo?)`);
      continue;
    }

    const knownKeys = new Set([...COMMON_CONFIG_KEYS, ...rule.configKeys]);
    for (const optionKey of Object.keys(checkConfig)) {
      if (!knownKeys.has(optionKey)) {
        logWarn(log, `Unknown option "checks.${checkName}.${optionKey}" — ignored (typo?)`);
      }
    }

    const { severity } = checkConfig;
    if (severity !== undefined && severity !== "error" && severity !== "warning") {
      logWarn(log, `"checks.${checkName}.severity" must be "error" or "warning" — using "error"`);
    }
  }
}

// A group without labels asks for nothing, so the gate it was meant to be is open.
function validateRequiredLabelGroups(groups, log) {
  for (const [index, group] of (groups || []).entries()) {
    const anyOf = isPlainObject(group) ? group.anyOf : undefined;
    if (!Array.isArray(anyOf) || anyOf.length === 0) {
      logWarn(log, `"checks.requiredLabels.groups[${index}].anyOf" must be a list of labels — the group is ignored`);
    }
  }
}

function mergeConfig(base, override, log) {
  const merged = deepMerge(base, override, (keyPath, expected, actual) => {
    logWarn(log, `"${keyPath}" must be of type ${expected}, not ${actual} — keeping the default`);
  });
  validateChecksConfig(merged, log);
  return merged;
}

function loadDefaultConfig() {
  return parseJsonFile(DEFAULT_CONFIG_PATH, "default");
}

function loadConfig(log) {
  const defaultConfig = loadDefaultConfig();
  const customPath = process.env[CONFIG_ENV_VAR];

  if (!customPath) {
    logInfo(log, `Using default config: ${DEFAULT_CONFIG_PATH}`);
    validateChecksConfig(defaultConfig, log);
    return defaultConfig;
  }

  const resolvedCustomPath = path.resolve(process.cwd(), customPath);
  const customConfig = parseJsonFile(resolvedCustomPath, "custom");

  logInfo(log, `Using custom config: ${resolvedCustomPath}`);
  return mergeConfig(defaultConfig, customConfig, log);
}

module.exports = {
  CONFIG_ENV_VAR,
  DEFAULT_CONFIG_PATH,
  deepMerge,
  loadConfig,
  loadDefaultConfig,
  mergeConfig,
  validateChecksConfig,
};
