const mockRun = jest.fn();
const mockPino = jest.fn(() => ({ level: "mock-logger" }));
const mockCreateLogDestination = jest.fn(() => "DESTINATION_SENTINEL");

jest.mock("probot", () => ({ run: (...args) => mockRun(...args) }));
jest.mock("pino", () => (...args) => mockPino(...args));
jest.mock("../src/app", () => "APP_SENTINEL");
jest.mock("../src/runtime/logFormatter", () => ({
  createLogDestination: (...args) => mockCreateLogDestination(...args),
}));

const ORIGINAL_ENV = process.env;

// Re-executes src/server.js top-level side effects under a controlled env.
function loadServer(env = {}) {
  process.env = { ...ORIGINAL_ENV };
  delete process.env.HOST;
  delete process.env.LOG_LEVEL;
  Object.assign(process.env, env);

  jest.resetModules();
  require("../src/server");
}

const ORIGINAL_SIGNAL_LISTENERS = {
  SIGTERM: process.listeners("SIGTERM"),
  SIGINT: process.listeners("SIGINT"),
};

afterEach(() => {
  process.env = ORIGINAL_ENV;
  jest.clearAllMocks();
  jest.restoreAllMocks();
  for (const [signal, listeners] of Object.entries(ORIGINAL_SIGNAL_LISTENERS)) {
    process.removeAllListeners(signal);
    listeners.forEach((listener) => process.on(signal, listener));
  }
});

describe("HOST binding", () => {
  test("defaults to 0.0.0.0 when HOST is unset", () => {
    loadServer();

    expect(process.env.HOST).toBe("0.0.0.0");
  });

  test("preserves an explicitly configured HOST", () => {
    loadServer({ HOST: "127.0.0.1" });

    expect(process.env.HOST).toBe("127.0.0.1");
  });

  test("falls back to 0.0.0.0 when HOST is an empty string", () => {
    loadServer({ HOST: "" });

    expect(process.env.HOST).toBe("0.0.0.0");
  });
});

describe("logger construction", () => {
  test("uses LOG_LEVEL when set", () => {
    loadServer({ LOG_LEVEL: "debug" });

    expect(mockPino).toHaveBeenCalledWith(
      { level: "debug", name: "probot" },
      "DESTINATION_SENTINEL",
    );
  });

  test("defaults level to info when LOG_LEVEL is unset", () => {
    loadServer();

    expect(mockPino).toHaveBeenCalledWith(
      expect.objectContaining({ level: "info" }),
      expect.anything(),
    );
  });

  test("defaults level to info when LOG_LEVEL is an empty string", () => {
    loadServer({ LOG_LEVEL: "" });

    expect(mockPino).toHaveBeenCalledWith(
      expect.objectContaining({ level: "info" }),
      expect.anything(),
    );
  });

  test("builds a fresh log destination with no arguments", () => {
    loadServer();

    expect(mockCreateLogDestination).toHaveBeenCalledTimes(1);
    expect(mockCreateLogDestination).toHaveBeenCalledWith();
  });
});

describe("probot bootstrap", () => {
  test("runs the app module with the constructed logger", () => {
    loadServer();

    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(mockRun).toHaveBeenCalledWith("APP_SENTINEL", {
      log: mockPino.mock.results[0].value,
    });
  });

  test("sets HOST before probot run is invoked", () => {
    mockRun.mockImplementationOnce(() => {
      expect(process.env.HOST).toBe("0.0.0.0");
    });

    loadServer();

    expect(mockRun).toHaveBeenCalledTimes(1);
  });
});

describe("SERVER_USER", () => {
  let calls;

  function loadAs(uid, env) {
    calls = [];
    jest.spyOn(process, "getuid").mockReturnValue(uid);
    for (const method of ["initgroups", "setgid", "setuid"]) {
      jest.spyOn(process, method).mockImplementation(() => calls.push(method));
    }
    loadServer(env);
  }

  // The order is the behaviour: after setuid the process may no longer change groups.
  test("drops root, groups first, when started as root", () => {
    loadAs(0, { SERVER_USER: "node" });

    expect(calls).toEqual(["initgroups", "setgid", "setuid"]);
    expect(process.setuid).toHaveBeenCalledWith("node");
  });

  test.each([
    ["already unprivileged", 1000, { SERVER_USER: "node" }],
    ["root without SERVER_USER, as outside the image", 0, {}],
  ])("changes nothing when %s", (_label, uid, env) => {
    loadAs(uid, env);

    expect(calls).toEqual([]);
  });
});

describe("SIGTERM", () => {
  test("goes through Probot's SIGINT shutdown so in-flight webhooks finish", () => {
    const exit = jest.spyOn(process, "exit").mockImplementation(() => {});
    const probotShutdown = jest.fn();
    loadServer();
    process.removeAllListeners("SIGINT");
    process.on("SIGINT", probotShutdown);

    process.emit("SIGTERM");

    expect(probotShutdown).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
  });

  test("exits at once when it arrives before Probot is listening", () => {
    const exit = jest.spyOn(process, "exit").mockImplementation(() => {});
    loadServer();
    process.removeAllListeners("SIGINT");

    process.emit("SIGTERM");

    expect(exit).toHaveBeenCalledWith(0);
  });
});
