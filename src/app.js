/**
 * PR Checker Bot - GitHub App for PR validation
 * Replacement for Peril-based Danger checks
 *
 * @param {import('probot').Probot} app
 */
const { loadConfig } = require("./config");
const { registerHealthEndpoints } = require("./runtime/registerHealthEndpoints");
const { registerWebhookHandlers } = require("./runtime/registerWebhookHandlers");

module.exports = (app, { addHandler } = {}) => {
  // Probot replaces an empty secret with the public value "development", so anyone
  // could sign webhooks for this server.
  if (!process.env.WEBHOOK_SECRET?.trim()) {
    throw new Error("WEBHOOK_SECRET is missing. Set it to the webhook secret of your GitHub App.");
  }

  app.log.info("PR Checker Bot loaded");

  // /readyz reports 503 until config is loaded and webhook handlers are wired.
  const readiness = { isReady: false };
  registerHealthEndpoints(addHandler, app.log, readiness);

  const config = loadConfig(app.log);
  registerWebhookHandlers(app, config);
  readiness.isReady = true;
};
