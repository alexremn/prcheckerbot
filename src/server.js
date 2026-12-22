// The image starts as root (see .docker/Dockerfile) and names the user to serve as.
const serverUser = process.env.SERVER_USER;
if (serverUser && process.getuid() === 0) {
  process.initgroups(serverUser, serverUser);
  process.setgid(serverUser);
  process.setuid(serverUser);
}

const { run } = require("probot");
const pino = require("pino");
const app = require("./app");
const { createLogDestination } = require("./runtime/logFormatter");

// Ensure server binds to all interfaces (required for Kubernetes)
process.env.HOST = process.env.HOST || "0.0.0.0";

const log = pino(
  { level: process.env.LOG_LEVEL || "info", name: "probot" },
  createLogDestination(),
);

// Probot only shuts down on SIGINT, but Docker and Kubernetes send SIGTERM, which
// Node ignores as PID 1: every stop ran into the SIGKILL timeout. Before Probot is
// listening there is no SIGINT handler, and nothing to finish either.
process.on("SIGTERM", () => process.emit("SIGINT") || process.exit(0));

run(app, { log });
