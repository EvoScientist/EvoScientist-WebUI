import type { MessageBoxOptions } from "electron";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  RELEASES_PAGE,
  createApp,
  type AppDeps,
  type AppLog,
  type AppWindow,
} from "./app";
import type { MemoryWaitResult, WorkCheck } from "./closeCheck";
import type { SignInOutcome, SignInRun } from "./chatgpt";
import type { CrashInfo } from "./crash";
import type { DeployOutcome, DeploySession } from "./deploy";
import type { DeployError, DeployReady } from "./lines";
import { folderKey } from "./paths";
import type { Collected, ExitInfo } from "./proc";
import type { InstallRun } from "./install";
import { SessionEnd } from "./sessionEnd";
import type { SetupRun, Stage } from "./setup";
import type { UiServer } from "./uiServer";
import type { UpdateOutcome, UpdateRun, UpdateView } from "./update";

const READY: DeployReady = {
  event: "ready",
  url: "http://127.0.0.1:6174",
  owned: true,
  workspace: "/docs/EvoScientist",
  dataDir: "/data",
  configDir: "/config",
  logFile: "/runtime/logs/langgraph_dev.log",
  warnings: [],
  sandboxNotice: null,
};
const NO_WORK = {
  kind: "known" as const,
  busyThreads: 0,
  threadIds: [] as string[],
  jobs: [],
  jobIds: [],
  scheduledTasks: 0,
};
const BUSY: WorkCheck = { ...NO_WORK, busyThreads: 2, threadIds: ["t1", "t2"] };

const ok = (stdout: string[], code = 0): Collected => ({
  timedOut: false,
  code,
  stdout,
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** Lets pending promise callbacks run. */
const settle = () => new Promise((r) => setTimeout(r, 0));

function fakeLog(name: string): AppLog & { lines: string[]; moved: string[] } {
  const lines: string[] = [];
  const moved: string[] = [];
  return {
    lines,
    moved,
    path: `/runtime/${name}`,
    folder: "/runtime",
    info: (m) => void lines.push(`INFO ${m}`),
    warn: (m) => void lines.push(`WARN ${m}`),
    moveTo: (d) => void moved.push(d),
    close: () => {},
  };
}

/** A `deploy` stand-in: ready at once; `lose` reports a lost backend. */
function fakeSession(ready: DeployReady = READY) {
  const lost: ((e: DeployError) => void)[] = [];
  const stopped = { count: 0, gate: null as Promise<void> | null };
  const s: DeploySession & {
    lose(e?: Partial<DeployError>): void;
    stopped: typeof stopped;
    stdinClosed: number;
  } = {
    outcome: Promise.resolve<DeployOutcome>({ kind: "ready", ready }),
    onLost: (cb) => void lost.push(cb),
    stop: async () => {
      stopped.count++;
      if (stopped.gate) await stopped.gate;
      return "stopped";
    },
    closeStdinNow: () => void s.stdinClosed++,
    pid: 100,
    lose: (e = {}) =>
      lost.forEach((cb) =>
        cb({
          event: "error",
          code: "backend_exited",
          message: "The backend exited.",
          detail: {},
          ...e,
        })
      ),
    stopped,
    stdinClosed: 0,
  };
  return s;
}

function fakeUi(port: number) {
  const exited = deferred<ExitInfo>();
  const ui: UiServer & { stops: number; stdinClosed: number } = {
    url: `http://127.0.0.1:${port}/`,
    port,
    exited: exited.promise,
    whenAnswering: async () => {},
    stop: async () => {
      ui.stops++;
      exited.resolve({ code: 0, signal: null });
    },
    closeStdinNow: () => void ui.stdinClosed++,
    pid: 200,
    stops: 0,
    stdinClosed: 0,
  };
  return { ui, exit: (code: number) => exited.resolve({ code, signal: null }) };
}

function fakeWindow() {
  const calls: string[] = [];
  let page = "";
  const shownAgain = vi.fn();
  const w: AppWindow & {
    calls: string[];
    shownAgain: typeof shownAgain;
    navigate(u: string): void;
  } = {
    calls,
    shownAgain,
    loadStatusPage: async () => {
      page = "file:///status.html";
      calls.push("status page");
    },
    sendScreen: (s) => void calls.push(`screen ${s.kind}`),
    loadUrl: async (u) => {
      page = u;
      calls.push(`load ${u}`);
    },
    currentUrl: () => page,
    /** The user moved within the UI. */
    navigate: (u: string) => void (page = u),
    bringToFront: () => void calls.push("front"),
    focus: () => void calls.push("focus"),
    hide: () => void calls.push("hide window"),
    hideAll: () => {
      calls.push("hide");
      return shownAgain;
    },
    sendUpdate: (st, offer) =>
      void calls.push(`update ${st.kind} ${offer?.action ?? "-"}`),
  };
  return w;
}

function harness(over: Partial<AppDeps> = {}) {
  const log = fakeLog("desktop.log");
  const uiLog = fakeLog("desktop-ui.log");
  const sessions: ReturnType<typeof fakeSession>[] = [];
  const uis: ReturnType<typeof fakeUi>[] = [];
  /** The executable each UI server was started with. */
  const uiExecs: string[] = [];
  const win = fakeWindow();
  const exit = vi.fn();
  const messageBox = vi.fn(async (_opts: MessageBoxOptions) => ({
    response: 0,
  }));
  const later: (() => void)[] = [];
  let now = 0;
  const sessionEnd = new SessionEnd(
    () => now,
    (fn) => void later.push(fn)
  );
  const deps: AppDeps = {
    appVersion: "0.4.2",
    platform: "win32",
    env: {},
    manifest: { coreRange: ">=0.3.8,<0.4", protocols: [1], uiVersion: "0.4.2" },
    uiPort: 4718,
    folders: {
      dataDir: "/data",
      configDir: "/config",
      xdgConfigHomeSet: false,
    },
    childEnv: {},
    runtimeDirs: ["/data/server", "/older"],
    uiServerJs: "/ui/server.js",
    uiEntry: "/ui-entry.mjs",
    execPath: "/electron",
    bundledUiVersion: () => "0.4.2",
    log,
    uiLog,
    messageBox,
    chooseFolder: async () => null,
    openPath: vi.fn(),
    openExternal: vi.fn(),
    showItemInFolder: vi.fn(),
    copyText: vi.fn(),
    documentsDir: () => "/docs",
    exit,
    fileExists: () => true,
    isFolder: () => true,
    ensureDir: () => {},
    recordEvoSci: () => {},
    readUiRecord: () => null,
    writeUiRecord: () => {},
    writeCrashReport: vi.fn(() => "/runtime/desktop-crash.txt"),
    readStartConfig: () => ({ defaultWorkdir: null, port: 6174, mirror: null }),
    shownSandboxNotice: () => null,
    keepSandboxNotice: vi.fn(),
    locateEvoSci: async () => ({
      path: "C:\\bin\\EvoSci.exe",
      via: "uv-tool-bin",
    }),
    runCollect: async (_f, args) =>
      args[0] === "--version"
        ? ok([
            JSON.stringify({
              version: "0.3.8",
              protocol: 1,
              webui_compat: ">=0.3,<0.5",
            }),
          ])
        : ok(['{"protocol":1,"stage":"node","status":"done"}']),
    startDeploy: () => {
      const s = fakeSession();
      sessions.push(s);
      return s;
    },
    pickUiPort: async (p) => ({ port: p, fallback: false }),
    startUiServer: (opts) => {
      const u = fakeUi(opts.port);
      uis.push(u);
      uiExecs.push(opts.execPath);
      return u.ui;
    },
    uiServerEnv: () => ({}),
    stopLeftoverUi: async () => "none",
    processStartTime: async () => null,
    checkWork: async () => NO_WORK,
    waitForMemoryWorkers: async () => "quiet",
    keptMirror: () => null,
    keepMirror: vi.fn(),
    windowsArm64: async () => false,
    updateLockHeld: () => false,
    backupConfig: () => null,
    runInstall: () => installRun(0),
    runSetup: () => setupRun(0, []),
    // Set up before: launches go straight to the node stage.
    readSetupRecord: () => "0.3.8",
    writeSetupRecord: vi.fn(),
    pause: async () => {},
    lookupRelease: async () => ({
      ok: true,
      version: "0.3.8",
      url: "https://pypi.org/simple/evoscientist/",
    }),
    runUpdate: () => {
      throw new Error("no update expected");
    },
    backendAnswers: async () => false,
    uvToolEnvExists: async () => true,
    startSignIn: () => {
      throw new Error("no sign-in expected");
    },
    signOut: vi.fn(async () => ({ ok: true as const })),
    sessionEnd,
    ...over,
  };
  const app = createApp(deps);
  app.attachWindow(win);
  return {
    app,
    deps,
    log,
    uiLog,
    win,
    exit,
    messageBox,
    sessions,
    uis,
    uiExecs,
    later,
    setNow: (t: number) => void (now = t),
  };
}

/** An install script or setup stand-in that ends when `finish` is called. */
function pendingRun<T>(result: T) {
  const done = deferred<T>();
  const cancel = vi.fn(async () => done.resolve(result));
  return {
    run: { done: done.promise, cancel },
    finish: () => done.resolve(result),
    cancel,
  };
}

function installRun(code: number, lines: string[] = []): InstallRun {
  return {
    done: Promise.resolve({ exit: { code, signal: null }, lines }),
    cancel: async () => {},
  };
}

function setupRun(code: number, stages: Stage[]): SetupRun {
  return {
    done: Promise.resolve({ exit: { code, signal: null }, stages }),
    cancel: async () => {},
  };
}

const VERSION_LINE = JSON.stringify({
  version: "0.3.8",
  protocol: 1,
  webui_compat: ">=0.3,<0.5",
});

/** A harness on a machine without EvoSci until the install script ran. */
function freshMachine(over: Partial<AppDeps> = {}) {
  const state = { installed: false };
  const h = harness({
    locateEvoSci: async () =>
      state.installed
        ? { path: "C:\\bin\\EvoSci.exe", via: "uv-tool-bin" }
        : null,
    readSetupRecord: () => null,
    runCollect: async (_f, args) =>
      args[0] === "--version"
        ? ok([VERSION_LINE])
        : args[1] === "--manifest"
        ? ok(['{"protocol":1,"stages":[{"id":"node","title":"Node.js"}]}'])
        : ok([]),
    ...over,
  });
  return { ...h, state };
}

/** A harness whose app has launched and shows the UI. */
async function launched(over: Partial<AppDeps> = {}) {
  const h = harness(over);
  await h.app.launch();
  return h;
}

describe("launch", () => {
  it("shows the status page, then loads the UI; logs move next to the backend's", async () => {
    const h = await launched();
    expect(h.win.calls).toEqual([
      "status page",
      "screen progress",
      "screen progress",
      "screen progress",
      "load http://127.0.0.1:4718/",
    ]);
    expect(h.log.moved).toEqual(["/runtime/logs"]);
    expect(h.uiLog.moved).toEqual(["/runtime/logs"]);
    expect(h.app.backendUrlFor("http://127.0.0.1:4718")).toBe(READY.url);
    expect(h.app.backendUrlFor("http://127.0.0.1:9999")).toBeNull();
    expect(h.app.backendUrlFor(null)).toBeNull();
  });

  it("shows a lost backend as an error screen with a crash report", async () => {
    const h = await launched();
    h.sessions[0].lose();
    expect(h.app.screen).toMatchObject({
      kind: "error",
      code: "backend_exited",
    });
    expect(h.deps.writeCrashReport).toHaveBeenCalledTimes(1);
    expect(h.app.backendUrlFor("http://127.0.0.1:4718")).toBeNull();
  });

  it("shows the UI server's exit after the window loaded it", async () => {
    const h = await launched();
    h.uis[0].exit(3);
    await settle();
    expect(h.app.screen).toMatchObject({
      kind: "error",
      code: "ui_server_exited",
    });
  });
});

// On macOS the login shell's PATH is read while the first screen is up; the
// launch, which finds and runs EvoSci, waits for it.
describe("start", () => {
  const located = { path: "/bin/EvoSci", via: "uv-tool-bin" as const };

  it("shows the first screen at once and launches after what it is given", async () => {
    const locateEvoSci = vi.fn(async () => located);
    const h = harness({ locateEvoSci });
    const before = deferred<string | null>();
    h.app.start(before.promise);
    await settle();
    expect(h.win.calls).toContain("status page");
    expect(locateEvoSci).not.toHaveBeenCalled();
    before.resolve(null);
    await vi.waitFor(() => expect(locateEvoSci).toHaveBeenCalled());
  });

  it("says that it reads the shell's PATH while it waits for it", async () => {
    // A profile can take seconds, up to the time limit of each shell.
    const h = harness({ locateEvoSci: async () => located });
    const path = deferred<string | null>();
    h.app.start(path.promise);
    await settle();
    expect(h.app.screen).toEqual({
      kind: "progress",
      title: "Starting EvoScientist",
      message: "Reading your shell's PATH...",
    });
    path.resolve(null);
    await vi.waitFor(() =>
      expect(h.app.screen).not.toMatchObject({
        message: "Reading your shell's PATH...",
      })
    );
  });

  it("without a shell to ask, the first screen is the launch's", async () => {
    const h = harness({ locateEvoSci: async () => located });
    h.app.start();
    // The screen is shown, not only held: the page it is on has been loaded.
    expect(h.win.calls).toContain("status page");
    expect(h.app.screen).toMatchObject({
      kind: "progress",
      message: "Checking the installed EvoScientist...",
    });
  });

  it("gives the login shell's PATH to its own environment and to its children's, before it looks for EvoSci", async () => {
    const env = { PATH: "/usr/bin:/bin" };
    const childEnv = { PATH: "/usr/bin:/bin", HOME: "/Users/u" };
    const seen: (string | undefined)[] = [];
    const h = harness({
      env,
      childEnv,
      locateEvoSci: async () => {
        seen.push(env.PATH, childEnv.PATH);
        return located;
      },
    });
    h.app.start(Promise.resolve("/opt/homebrew/bin:/usr/bin:/bin"));
    await vi.waitFor(() => expect(seen.length).toBe(2));
    expect(seen).toEqual([
      "/opt/homebrew/bin:/usr/bin:/bin",
      "/opt/homebrew/bin:/usr/bin:/bin",
    ]);
    expect(h.deps.childEnv.HOME).toBe("/Users/u");
  });

  it("keeps the PATH it has when no shell answered", async () => {
    const env = { PATH: "/usr/bin:/bin" };
    const childEnv = { PATH: "/usr/bin:/bin" };
    const locateEvoSci = vi.fn(async () => located);
    const h = harness({ env, childEnv, locateEvoSci });
    h.app.start(Promise.resolve(null));
    await vi.waitFor(() => expect(locateEvoSci).toHaveBeenCalled());
    expect([env.PATH, childEnv.PATH]).toEqual([
      "/usr/bin:/bin",
      "/usr/bin:/bin",
    ]);
  });

  it("launches also when what it waits for fails", async () => {
    const locateEvoSci = vi.fn(async () => located);
    const h = harness({ locateEvoSci });
    h.app.start(Promise.reject(new Error("no shell")));
    await vi.waitFor(() => expect(locateEvoSci).toHaveBeenCalled());
    expect(h.log.lines.join("\n")).toContain("no shell");
  });

  it("a restart from the menu during the wait does not launch ahead of it", async () => {
    // The launch would find and run EvoSci with the PATH not in place yet.
    const locateEvoSci = vi.fn(async () => located);
    const h = harness({ locateEvoSci });
    const before = deferred<string | null>();
    h.app.start(before.promise);
    await settle();
    await h.app.restartBackend();
    await h.app.launch();
    expect(locateEvoSci).not.toHaveBeenCalled();
    before.resolve(null);
    await vi.waitFor(() => expect(locateEvoSci).toHaveBeenCalledTimes(1));
  });

  it("a quit during the wait is not followed by a launch", async () => {
    const locateEvoSci = vi.fn(async () => located);
    const h = harness({ locateEvoSci });
    const before = deferred<string | null>();
    h.app.start(before.promise);
    await settle();
    await h.app.requestQuit();
    expect(h.exit).toHaveBeenCalledWith(false);
    before.resolve(null);
    await settle();
    await settle();
    expect(locateEvoSci).not.toHaveBeenCalled();
    expect(h.sessions).toHaveLength(0);
  });

  it("launches at once without one", async () => {
    const locateEvoSci = vi.fn(async () => located);
    const h = harness({ locateEvoSci });
    h.app.start();
    await vi.waitFor(() => expect(locateEvoSci).toHaveBeenCalled());
  });
});

describe("crash report", () => {
  /** The backend log the only crash report written attaches. */
  const backendLog = (h: ReturnType<typeof harness>) => {
    const calls = vi.mocked(h.deps.writeCrashReport).mock.calls;
    expect(calls).toHaveLength(1);
    return (calls[0][1] as CrashInfo).logs[2];
  };

  /** A harness whose first `deploy` fails before `ready` with `detail`. */
  function failingStart(detail: Record<string, unknown>, over = {}) {
    return harness({
      startDeploy: () => {
        const s = fakeSession();
        s.outcome = Promise.resolve({
          kind: "error",
          error: {
            event: "error",
            code: "backend_start_failed",
            message: "m",
            detail,
          },
        });
        return s;
      },
      ...over,
    });
  }

  /** The only crash report written. */
  const report = (h: ReturnType<typeof harness>) => {
    const calls = vi.mocked(h.deps.writeCrashReport).mock.calls;
    expect(calls).toHaveLength(1);
    return calls[0][1] as CrashInfo;
  };

  // The launch checked core 0.3.8 before its start failed.
  it("names the core a failed launch found", async () => {
    const h = failingStart({});
    await h.app.launch();
    expect(report(h).coreVersion).toBe("0.3.8");
  });

  it("names the core a launch found before it threw", async () => {
    const h = harness({
      startDeploy: () => {
        throw new Error("boom");
      },
    });
    await h.app.launch();
    expect(report(h)).toMatchObject({
      code: "internal_error",
      coreVersion: "0.3.8",
    });
  });

  // Until the new launch's boot starts, the core is the running backend's.
  it("names the running core when its backend fails to stop for a restart", async () => {
    const h = await launched();
    h.sessions[0].stop = async () => {
      throw new Error("kill failed");
    };
    await h.app.restartBackend();
    expect(report(h)).toMatchObject({
      code: "internal_error",
      coreVersion: "0.3.8",
    });
  });

  // The core may have been replaced since the launch before.
  it("names no core when a restart fails before it finds one", async () => {
    const h = await launched();
    h.deps.runCollect = async () => ({
      timedOut: true,
      code: null,
      stdout: [],
    });
    await h.app.restartBackend();
    expect(report(h)).toMatchObject({
      code: "version_check_timeout",
      coreVersion: null,
    });
  });

  it("attaches the log a failure before ready names", async () => {
    const h = failingStart({ log_file: "/elsewhere/langgraph_dev.log" });
    await h.app.launch();
    expect(backendLog(h)).toBe("/elsewhere/langgraph_dev.log");
  });

  it("attaches the server home's log before ready when the failure names none", async () => {
    const h = failingStart({});
    await h.app.launch();
    expect(backendLog(h)).toBe(join("/data/server", "langgraph_dev.log"));
  });

  it("attaches the older cores' log when only that one exists", async () => {
    const h = failingStart(
      {},
      { fileExists: (p: string) => p === join("/older", "langgraph_dev.log") }
    );
    await h.app.launch();
    expect(backendLog(h)).toBe(join("/older", "langgraph_dev.log"));
  });

  it("attaches the log a lost backend's failure names", async () => {
    const h = await launched();
    h.sessions[0].lose({ detail: { log_file: "/new/langgraph_dev.log" } });
    expect(backendLog(h)).toBe("/new/langgraph_dev.log");
  });

  it("attaches ready's log for a failure that names none", async () => {
    const h = await launched();
    h.uis[0].exit(3);
    await settle();
    expect(backendLog(h)).toBe(READY.logFile);
  });
});

describe("quit", () => {
  it("checks for work, hides, waits for the memory workers, stops the UI server and deploy, exits", async () => {
    const order: string[] = [];
    const h = await launched({
      checkWork: async () => (order.push("check"), NO_WORK),
      waitForMemoryWorkers: async () => (order.push("wait"), "quiet"),
    });
    await h.app.requestQuit();
    expect(order).toEqual(["check", "wait"]);
    expect(h.win.calls.at(-1)).toBe("hide");
    expect(h.uis[0].ui.stops).toBe(1);
    expect(h.sessions[0].stopped.count).toBe(1);
    expect(h.exit).toHaveBeenCalledWith(false);
    expect(h.app.exiting).toBe(true);
    expect(h.messageBox).not.toHaveBeenCalled();
  });

  it("asks when work runs, and Cancel keeps everything running", async () => {
    const h = await launched({ checkWork: async () => BUSY });
    h.messageBox.mockResolvedValueOnce({ response: 1 });
    await h.app.requestQuit();
    expect(h.messageBox).toHaveBeenCalledTimes(1);
    expect(h.win.calls).not.toContain("hide");
    expect(h.sessions[0].stopped.count).toBe(0);
    expect(h.exit).not.toHaveBeenCalled();
    expect(h.app.quitState).toBe("none");
  });

  it("a second launch during the memory wait cancels the quit and shows the windows again", async () => {
    let cancelledFn: () => boolean = () => false;
    const waiting = deferred<void>();
    const h = await launched({
      waitForMemoryWorkers: async (_url, cancelled) => {
        cancelledFn = cancelled;
        waiting.resolve();
        while (!cancelledFn()) await settle();
        return "cancelled" as MemoryWaitResult;
      },
    });
    const quit = h.app.requestQuit();
    await waiting.promise;
    expect(h.app.quitState).toBe("waiting");
    h.app.secondInstance();
    await quit;
    expect(h.win.shownAgain).toHaveBeenCalledTimes(1);
    expect(h.win.calls.at(-1)).toBe("focus");
    expect(h.exit).not.toHaveBeenCalled();
    expect(h.sessions[0].stopped.count).toBe(0);
    expect(h.app.quitState).toBe("none");
  });

  it("a second launch while stopping relaunches after the exit", async () => {
    const gate = deferred<void>();
    const h = await launched();
    h.sessions[0].stopped.gate = gate.promise;
    const quit = h.app.requestQuit();
    await vi.waitFor(() => expect(h.sessions[0].stopped.count).toBe(1));
    expect(h.app.quitState).toBe("stopping");
    h.app.secondInstance();
    gate.resolve();
    await quit;
    expect(h.exit).toHaveBeenCalledWith(true);
  });

  it("a reused backend: no work check, no wait, deploy only detaches", async () => {
    const checkWork = vi.fn(async () => BUSY);
    const wait = vi.fn(async () => "quiet" as MemoryWaitResult);
    const h = harness({
      checkWork,
      waitForMemoryWorkers: wait,
      startDeploy: () => {
        const s = fakeSession({ ...READY, owned: false });
        h.sessions.push(s);
        return s;
      },
    });
    await h.app.launch();
    await h.app.requestQuit();
    expect(checkWork).not.toHaveBeenCalled();
    expect(wait).not.toHaveBeenCalled();
    expect(h.sessions[0].stopped.count).toBe(1);
    expect(h.exit).toHaveBeenCalledWith(false);
  });

  it("a backend lost while quitting shows nothing", async () => {
    const h = await launched();
    const gate = deferred<void>();
    h.sessions[0].stopped.gate = gate.promise;
    const quit = h.app.requestQuit();
    await vi.waitFor(() => expect(h.sessions[0].stopped.count).toBe(1));
    h.sessions[0].lose();
    gate.resolve();
    await quit;
    expect(h.deps.writeCrashReport).not.toHaveBeenCalled();
    expect(h.app.screen.kind).not.toBe("error");
  });

  it("a second request while quitting does nothing", async () => {
    const h = await launched();
    await Promise.all([h.app.requestQuit(), h.app.requestQuit()]);
    expect(h.exit).toHaveBeenCalledTimes(1);
  });
});

describe("quit, after the W03a review", () => {
  it("a backend lost during the quit question is shown when the quit is cancelled", async () => {
    const h = await launched({ checkWork: async () => BUSY });
    h.messageBox.mockImplementationOnce(async () => {
      h.sessions[0].lose();
      return { response: 1 };
    });
    await h.app.requestQuit();
    expect(h.app.screen).toMatchObject({
      kind: "error",
      code: "backend_exited",
    });
    expect(h.exit).not.toHaveBeenCalled();
  });

  it("a backend lost during the quit question is not shown when the quit goes on", async () => {
    const h = await launched({ checkWork: async () => BUSY });
    h.messageBox.mockImplementationOnce(async () => {
      h.sessions[0].lose();
      return { response: 0 };
    });
    await h.app.requestQuit();
    expect(h.app.screen.kind).not.toBe("error");
    expect(h.deps.writeCrashReport).not.toHaveBeenCalled();
    expect(h.exit).toHaveBeenCalledWith(false);
  });

  it("a second launch during the last probe cancels whatever the wait returned", async () => {
    const second = { launch: () => {} };
    const h = await launched({
      waitForMemoryWorkers: async () => {
        second.launch();
        return "quiet";
      },
    });
    second.launch = () => h.app.secondInstance();
    await h.app.requestQuit();
    expect(h.exit).not.toHaveBeenCalled();
    expect(h.win.shownAgain).toHaveBeenCalledTimes(1);
  });

  it("a quit waits for the deploy a restart is stopping", async () => {
    const gate = deferred<void>();
    const h = await launched();
    h.sessions[0].stopped.gate = gate.promise;
    const restart = h.app.restartBackend();
    await vi.waitFor(() => expect(h.sessions[0].stopped.count).toBe(1));
    const quit = h.app.requestQuit();
    await settle();
    expect(h.exit).not.toHaveBeenCalled();
    gate.resolve();
    await Promise.all([quit, restart]);
    expect(h.exit).toHaveBeenCalledWith(false);
    // The restart saw the quit and started no new backend.
    expect(h.sessions).toHaveLength(1);
  });
});

describe("the page the user was on", () => {
  it("Restart backend brings back the same page in the same folder", async () => {
    const h = await launched();
    h.win.navigate("http://127.0.0.1:4718/?threadId=t1#end");
    await h.app.restartBackend();
    expect(h.win.calls.at(-1)).toBe(
      "load http://127.0.0.1:4718/?threadId=t1#end"
    );
  });

  it("a new folder starts at the UI's root", async () => {
    let folder = "/docs/EvoScientist";
    const h = harness({
      startDeploy: () => {
        const s = fakeSession({ ...READY, workspace: folder });
        h.sessions.push(s);
        return s;
      },
    });
    await h.app.launch();
    h.win.navigate("http://127.0.0.1:4718/?threadId=t1");
    folder = "/elsewhere";
    await h.app.restartBackend();
    expect(h.win.calls.at(-1)).toBe("load http://127.0.0.1:4718/");
  });
});

describe("restart backend", () => {
  it("an owned backend: asks when busy, waits, stops deploy and starts it again", async () => {
    const wait = vi.fn(async () => "quiet" as MemoryWaitResult);
    const h = await launched({
      checkWork: async () => BUSY,
      waitForMemoryWorkers: wait,
    });
    await h.app.restartBackend();
    expect(h.messageBox).toHaveBeenCalledTimes(1);
    expect(h.messageBox.mock.calls[0][0]).toMatchObject({
      buttons: ["Restart backend", "Cancel"],
    });
    expect(wait).toHaveBeenCalledWith(READY.url, expect.any(Function));
    expect(h.sessions).toHaveLength(2);
    expect(h.sessions[0].stopped.count).toBe(1);
    expect(h.app.backendUrlFor("http://127.0.0.1:4718")).toBe(READY.url);
  });

  it("Cancel changes nothing", async () => {
    const h = await launched({ checkWork: async () => BUSY });
    h.messageBox.mockResolvedValueOnce({ response: 1 });
    await h.app.restartBackend();
    expect(h.sessions).toHaveLength(1);
    expect(h.sessions[0].stopped.count).toBe(0);
  });

  it("a reused backend: says so and changes nothing", async () => {
    const h = harness({
      startDeploy: () => {
        const s = fakeSession({ ...READY, owned: false });
        h.sessions.push(s);
        return s;
      },
    });
    await h.app.launch();
    await h.app.restartBackend();
    expect(h.messageBox.mock.calls[0][0]).toMatchObject({
      message: "This backend was started outside the app.",
    });
    expect(h.messageBox.mock.calls[0][0].detail).toMatch(
      /run EvoSci server stop in a terminal, then press Retry/
    );
    expect(h.messageBox.mock.calls[0][0].detail).toMatch(
      /ends running work in every project/
    );
    expect(h.sessions).toHaveLength(1);
    expect(h.sessions[0].stopped.count).toBe(0);
  });

  it("a backend lost while the question was open starts a new one", async () => {
    const h = await launched({ checkWork: async () => BUSY });
    h.messageBox.mockImplementationOnce(async () => {
      h.sessions[0].lose();
      return { response: 0 };
    });
    await h.app.restartBackend();
    expect(h.sessions).toHaveLength(2);
    expect(h.app.backendUrlFor("http://127.0.0.1:4718")).toBe(READY.url);
  });
});

describe("sandbox notice (W05)", () => {
  const NOTICE = { id: "2cc3", text: "Sandbox: off.\nFrom v0.5.0" };

  /** A harness whose `deploy` sends `ready` and whose store keeps the last
   *  shown id (or drops it, as a failed write does). */
  function noticeHarness(
    ready: Partial<DeployReady>,
    opts: { kept?: string | null; writes?: boolean } = {}
  ) {
    let kept = opts.kept ?? null;
    const keepSandboxNotice = vi.fn((id: string) => {
      if (opts.writes !== false) kept = id;
    });
    const h = harness({
      shownSandboxNotice: () => kept,
      keepSandboxNotice,
      startDeploy: () => {
        const s = fakeSession({ ...READY, ...ready });
        h.sessions.push(s);
        return s;
      },
    });
    return { ...h, keepSandboxNotice, kept: () => kept };
  }

  /** The start-up boxes opened, as `message` and `detail`. */
  const startBoxes = (h: ReturnType<typeof harness>) =>
    h.messageBox.mock.calls
      .map(([o]) => ({ message: o.message, detail: o.detail }))
      .filter((b) => /^EvoScientist (started|runs)/.test(b.message));

  it("a new id: shown after the warnings in their box, and kept", async () => {
    const h = noticeHarness({ warnings: ["w1"], sandboxNotice: NOTICE });
    await h.app.launch();
    expect(startBoxes(h)).toEqual([
      {
        message: "EvoScientist started with warnings.",
        detail: "w1\n\nSandbox: off.\nFrom v0.5.0",
      },
    ]);
    expect(h.kept()).toBe("2cc3");
  });

  it("a new id without warnings: a box of its own", async () => {
    const h = noticeHarness({ sandboxNotice: NOTICE });
    await h.app.launch();
    expect(startBoxes(h)).toEqual([
      {
        message: "EvoScientist runs commands without a sandbox.",
        detail: "Sandbox: off.\nFrom v0.5.0",
      },
    ]);
  });

  it("the kept id: only the warnings, and no box without them", async () => {
    const withWarnings = noticeHarness(
      { warnings: ["w1"], sandboxNotice: NOTICE },
      { kept: "2cc3" }
    );
    await withWarnings.app.launch();
    expect(startBoxes(withWarnings)).toEqual([
      { message: "EvoScientist started with warnings.", detail: "w1" },
    ]);
    const without = noticeHarness({ sandboxNotice: NOTICE }, { kept: "2cc3" });
    await without.app.launch();
    expect(startBoxes(without)).toEqual([]);
    expect(without.keepSandboxNotice).not.toHaveBeenCalled();
  });

  it("another id than the kept one: shown, and it replaces the kept one", async () => {
    const h = noticeHarness({ sandboxNotice: NOTICE }, { kept: "older" });
    await h.app.launch();
    expect(startBoxes(h)).toHaveLength(1);
    expect(h.kept()).toBe("2cc3");
  });

  it("no notice: the warnings box as before, and nothing kept", async () => {
    const h = noticeHarness({ warnings: ["w1"] });
    await h.app.launch();
    expect(startBoxes(h)).toEqual([
      { message: "EvoScientist started with warnings.", detail: "w1" },
    ]);
    expect(h.keepSandboxNotice).not.toHaveBeenCalled();
  });

  it("not shown again after Restart backend", async () => {
    const h = noticeHarness({ sandboxNotice: NOTICE });
    await h.app.launch();
    await h.app.restartBackend();
    expect(h.sessions).toHaveLength(2);
    expect(startBoxes(h)).toHaveLength(1);
  });

  it("shown again when it could not be kept", async () => {
    const h = noticeHarness({ sandboxNotice: NOTICE }, { writes: false });
    await h.app.launch();
    await h.app.restartBackend();
    expect(h.sessions).toHaveLength(2);
    expect(startBoxes(h)).toHaveLength(2);
  });
});

describe("restart from the page (bridge)", () => {
  /** A harness whose next `deploy` answers `next()` instead of READY. */
  async function launchedWith(next: () => DeployOutcome) {
    let first = true;
    const h = harness({
      startDeploy: () => {
        const s = fakeSession();
        if (!first) s.outcome = Promise.resolve(next());
        first = false;
        h.sessions.push(s);
        return s;
      },
    });
    await h.app.launch();
    expect(h.app.screen.kind).not.toBe("error");
    return h;
  }

  it("same backend URL and folder: the page stays and the result is ok at the new ready", async () => {
    const h = await launched();
    h.win.navigate("http://127.0.0.1:4718/?view=setup");
    const before = h.win.calls.length;
    await expect(h.app.restartFromPage()).resolves.toEqual({ ok: true });
    expect(h.sessions).toHaveLength(2);
    expect(h.sessions[0].stopped.count).toBe(1);
    // No status page, no reload, the same UI server.
    expect(h.win.calls.slice(before)).toEqual([]);
    expect(h.uis).toHaveLength(1);
    expect(h.uis[0].ui.stops).toBe(0);
    expect(h.app.backendUrlFor("http://127.0.0.1:4718")).toBe(READY.url);
  });

  it("a new port: the UI server restarts and the page loads again", async () => {
    const h = await launchedWith(() => ({
      kind: "ready",
      ready: { ...READY, url: "http://127.0.0.1:6200" },
    }));
    h.win.navigate("http://127.0.0.1:4718/?view=settings");
    await expect(h.app.restartFromPage()).resolves.toEqual({ ok: true });
    expect(h.uis).toHaveLength(2);
    expect(h.uis[0].ui.stops).toBe(1);
    expect(h.win.calls.at(-1)).toBe(
      "load http://127.0.0.1:4718/?view=settings"
    );
    expect(h.app.backendUrlFor("http://127.0.0.1:4718")).toBe(
      "http://127.0.0.1:6200"
    );
  });

  it("a new folder: the page loads at the UI's root", async () => {
    const h = await launchedWith(() => ({
      kind: "ready",
      ready: { ...READY, workspace: "/elsewhere" },
    }));
    h.win.navigate("http://127.0.0.1:4718/?view=settings");
    const before = h.win.calls.length;
    await expect(h.app.restartFromPage()).resolves.toEqual({ ok: true });
    expect(h.win.calls.slice(before)).toEqual(["load http://127.0.0.1:4718/"]);
  });

  it("a start that fails shows the error screen and answers its code", async () => {
    const h = await launchedWith(() => ({
      kind: "error",
      error: {
        event: "error",
        code: "port_conflict",
        message: "Port 6200 is taken.",
        detail: {},
      },
    }));
    await expect(h.app.restartFromPage()).resolves.toEqual({
      ok: false,
      code: "port_conflict",
    });
    expect(h.app.screen).toMatchObject({
      kind: "error",
      code: "port_conflict",
    });
  });

  it("Cancel on the busy check answers cancelled and changes nothing", async () => {
    const h = await launched({ checkWork: async () => BUSY });
    h.messageBox.mockResolvedValueOnce({ response: 1 });
    await expect(h.app.restartFromPage()).resolves.toEqual({
      ok: false,
      code: "cancelled",
    });
    expect(h.sessions).toHaveLength(1);
    expect(h.sessions[0].stopped.count).toBe(0);
  });

  it("a reused backend answers not_owned without a dialog", async () => {
    const h = harness({
      startDeploy: () => {
        const s = fakeSession({ ...READY, owned: false });
        h.sessions.push(s);
        return s;
      },
    });
    await h.app.launch();
    await expect(h.app.restartFromPage()).resolves.toEqual({
      ok: false,
      code: "not_owned",
    });
    expect(h.messageBox).not.toHaveBeenCalled();
    expect(h.sessions[0].stopped.count).toBe(0);
  });

  it("answers busy while another restart runs, and restarts nothing more", async () => {
    const gate = deferred<void>();
    const h = await launched();
    h.sessions[0].stopped.gate = gate.promise;
    const menu = h.app.restartBackend();
    await vi.waitFor(() => expect(h.sessions[0].stopped.count).toBe(1));
    await expect(h.app.restartFromPage()).resolves.toEqual({
      ok: false,
      code: "busy",
    });
    gate.resolve();
    await menu;
    expect(h.sessions).toHaveLength(2);
  });

  it("serves only the UI's own origin", async () => {
    const h = await launched();
    await expect(h.app.restartFor("http://127.0.0.1:9999")).resolves.toEqual({
      ok: false,
      code: "not_allowed",
    });
    await expect(h.app.restartFor(null)).resolves.toEqual({
      ok: false,
      code: "not_allowed",
    });
    expect(h.sessions).toHaveLength(1);
    await expect(h.app.restartFor("http://127.0.0.1:4718")).resolves.toEqual({
      ok: true,
    });
    expect(h.sessions).toHaveLength(2);
  });

  it("defaultFolder is Documents/EvoScientist, for the UI's origin only", async () => {
    const h = await launched();
    expect(h.app.defaultFolderFor("http://127.0.0.1:4718")).toBe(
      join("/docs", "EvoScientist")
    );
    expect(h.app.defaultFolderFor("http://127.0.0.1:9999")).toBeNull();
    expect(h.app.defaultFolderFor(null)).toBeNull();
  });

  it("no defaultFolder when the Documents folder cannot be resolved", async () => {
    let documents = true;
    const h = await launched({
      documentsDir: () => {
        if (documents) return "/docs";
        throw new Error("Failed to get 'documents' path");
      },
    });
    documents = false;
    expect(h.app.defaultFolderFor("http://127.0.0.1:4718")).toBeNull();
    expect(h.log.lines.at(-1)).toMatch(/^WARN no default folder/);
  });

  it("projectFolders names the default and the page's folder in key form, for the UI's origin only", async () => {
    const h = await launched();
    expect(h.app.projectFoldersFor("http://127.0.0.1:4718")).toEqual({
      default: folderKey(join("/docs", "EvoScientist")),
      launch: folderKey(READY.workspace),
    });
    expect(h.app.projectFoldersFor("http://127.0.0.1:9999")).toBeNull();
    expect(h.app.projectFoldersFor(null)).toBeNull();
  });

  it("projectFolders has no default folder when Documents cannot be resolved", async () => {
    let documents = true;
    const h = await launched({
      documentsDir: () => {
        if (documents) return "/docs";
        throw new Error("Failed to get 'documents' path");
      },
    });
    documents = false;
    expect(h.app.projectFoldersFor("http://127.0.0.1:4718")).toEqual({
      default: null,
      launch: folderKey(READY.workspace),
    });
  });

  it("projectFolders keeps the page's folder while a restart keeps the page", async () => {
    const gate = deferred<void>();
    const h = await launched();
    h.sessions[0].stopped.gate = gate.promise;
    const restart = h.app.restartFromPage();
    await vi.waitFor(() => expect(h.sessions[0].stopped.count).toBe(1));
    // The backend is gone meanwhile; a reload of the page still gets it.
    expect(h.app.backendUrlFor("http://127.0.0.1:4718")).toBeNull();
    expect(h.app.projectFoldersFor("http://127.0.0.1:4718")?.launch).toBe(
      folderKey(READY.workspace)
    );
    gate.resolve();
    await expect(restart).resolves.toEqual({ ok: true });
    expect(h.app.projectFoldersFor("http://127.0.0.1:4718")?.launch).toBe(
      folderKey(READY.workspace)
    );
  });

  it("projectFolders follows a restart that lands on another folder", async () => {
    let first = true;
    const h = await launched({
      startDeploy: () => {
        const s = fakeSession(
          first ? READY : { ...READY, workspace: "/elsewhere" }
        );
        first = false;
        return s;
      },
    });
    expect(h.app.projectFoldersFor("http://127.0.0.1:4718")?.launch).toBe(
      folderKey(READY.workspace)
    );
    await expect(h.app.restartFromPage()).resolves.toEqual({ ok: true });
    expect(h.app.projectFoldersFor("http://127.0.0.1:4718")?.launch).toBe(
      folderKey("/elsewhere")
    );
  });

  it("pickFolder opens the dialog at the given start folder, else at the default folder", async () => {
    const chooseFolder = vi.fn(async () => "D:\\work");
    const h = await launched({ chooseFolder });
    const old = resolve("/srv/old");
    await expect(
      h.app.pickFolderFor("http://127.0.0.1:4718", old)
    ).resolves.toBe("D:\\work");
    expect(chooseFolder).toHaveBeenLastCalledWith("Choose a folder", old);
    for (const start of [undefined, ""]) {
      await h.app.pickFolderFor("http://127.0.0.1:4718", start);
      expect(chooseFolder).toHaveBeenLastCalledWith(
        "Choose a folder",
        resolve("/docs", "EvoScientist")
      );
    }
  });

  it("pickFolder opens a start folder as typed in its resolved form", async () => {
    const chooseFolder = vi.fn(async () => null);
    const h = await launched({ chooseFolder });
    await h.app.pickFolderFor("http://127.0.0.1:4718", "/srv/a/./b/");
    expect(chooseFolder).toHaveBeenLastCalledWith(
      "Choose a folder",
      resolve("/srv/a/b")
    );
  });

  it("pickFolder opens a start folder under ~ in the home folder", async () => {
    const chooseFolder = vi.fn(async () => null);
    const h = await launched({ chooseFolder });
    await h.app.pickFolderFor("http://127.0.0.1:4718", "~/work");
    expect(chooseFolder).toHaveBeenLastCalledWith(
      "Choose a folder",
      join(homedir(), "work")
    );
  });

  it("pickFolder opens a relative start folder at the default folder", async () => {
    const chooseFolder = vi.fn(async () => null);
    const h = await launched({ chooseFolder });
    await h.app.pickFolderFor("http://127.0.0.1:4718", "work");
    expect(chooseFolder).toHaveBeenLastCalledWith(
      "Choose a folder",
      resolve("/docs", "EvoScientist")
    );
  });

  it("pickFolder answers null on a cancel or a failed dialog", async () => {
    const chooseFolder = vi
      .fn<AppDeps["chooseFolder"]>()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("no window"));
    const h = await launched({ chooseFolder });
    await expect(
      h.app.pickFolderFor("http://127.0.0.1:4718", undefined)
    ).resolves.toBeNull();
    await expect(
      h.app.pickFolderFor("http://127.0.0.1:4718", undefined)
    ).resolves.toBeNull();
    expect(h.log.lines.at(-1)).toMatch(/^WARN folder dialog/);
    chooseFolder.mockResolvedValueOnce("/after");
    await expect(
      h.app.pickFolderFor("http://127.0.0.1:4718", undefined)
    ).resolves.toBe("/after");
  });

  it("projectFolders spells the page's folder as a key once, while it exists", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "evo-app-")));
    try {
      mkdirSync(join(dir, "real", "work"), { recursive: true });
      symlinkSync(join(dir, "real"), join(dir, "link"), "junction");
      const h = await launched({
        startDeploy: () =>
          fakeSession({ ...READY, workspace: join(dir, "link", "work") }),
      });
      const key = join(dir, "real", "work").replaceAll("\\", "/");
      expect(h.app.projectFoldersFor("http://127.0.0.1:4718")?.launch).toBe(
        key
      );
      unlinkSync(join(dir, "link"));
      expect(h.app.projectFoldersFor("http://127.0.0.1:4718")?.launch).toBe(
        key
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pickFolder opens a missing start folder at its nearest existing parent", async () => {
    const chooseFolder = vi.fn(async () => null);
    const existing = resolve("/srv");
    const h = await launched({
      chooseFolder,
      isFolder: (p) => p === existing || p === resolve("/"),
    });
    await h.app.pickFolderFor(
      "http://127.0.0.1:4718",
      resolve("/srv/new/deeper")
    );
    expect(chooseFolder).toHaveBeenLastCalledWith("Choose a folder", existing);
  });

  it("pickFolder passes no start folder when nothing on the way up exists", async () => {
    const chooseFolder = vi.fn(async () => null);
    const h = await launched({ chooseFolder, isFolder: () => false });
    await h.app.pickFolderFor("http://127.0.0.1:4718", resolve("/srv/new"));
    expect(chooseFolder).toHaveBeenLastCalledWith("Choose a folder", undefined);
  });

  it("pickFolder serves only the UI's origin and a string or no argument", async () => {
    const chooseFolder = vi.fn(async () => "/picked");
    const h = await launched({ chooseFolder });
    for (const origin of ["http://127.0.0.1:9999", null])
      await expect(h.app.pickFolderFor(origin, undefined)).resolves.toBeNull();
    for (const arg of [42, null, { path: "/x" }])
      await expect(
        h.app.pickFolderFor("http://127.0.0.1:4718", arg)
      ).resolves.toBeNull();
    expect(chooseFolder).not.toHaveBeenCalled();
  });

  it("pickFolder answers null while its dialog is open, and opens again after", async () => {
    const answer = deferred<string | null>();
    const chooseFolder = vi
      .fn<AppDeps["chooseFolder"]>()
      .mockReturnValueOnce(answer.promise)
      .mockResolvedValue("/second");
    const h = await launched({ chooseFolder });
    const first = h.app.pickFolderFor("http://127.0.0.1:4718", undefined);
    await expect(
      h.app.pickFolderFor("http://127.0.0.1:4718", undefined)
    ).resolves.toBeNull();
    answer.resolve("/first");
    await expect(first).resolves.toBe("/first");
    await expect(
      h.app.pickFolderFor("http://127.0.0.1:4718", undefined)
    ).resolves.toBe("/second");
    expect(chooseFolder).toHaveBeenCalledTimes(2);
  });

  it("asks again for work started during the wait, and Cancel stops nothing", async () => {
    const gate = deferred<void>();
    let work: WorkCheck = NO_WORK;
    const checks = vi.fn(async () => work);
    const h = await launched({
      checkWork: checks,
      waitForMemoryWorkers: async () => (await gate.promise, "quiet"),
    });
    h.messageBox.mockResolvedValueOnce({ response: 1 });
    const result = h.app.restartFromPage();
    await settle();
    // The page stays usable: the user starts a chat during the wait.
    work = BUSY;
    gate.resolve();
    await expect(result).resolves.toEqual({ ok: false, code: "cancelled" });
    expect(checks).toHaveBeenCalledTimes(2);
    expect(h.messageBox).toHaveBeenCalledTimes(1);
    expect(h.messageBox.mock.calls[0][0].detail).toContain(
      "2 chats are still running."
    );
    expect(h.sessions[0].stopped.count).toBe(0);
  });

  it("does not ask twice about the work the user already answered for", async () => {
    const checks = vi.fn(async () => BUSY);
    const h = await launched({ checkWork: checks });
    await expect(h.app.restartFromPage()).resolves.toEqual({ ok: true });
    expect(checks).toHaveBeenCalledTimes(2);
    expect(h.messageBox).toHaveBeenCalledTimes(1);
    expect(h.sessions[0].stopped.count).toBe(1);
  });

  it("answers ui_server_exited when only the UI server fails after a new port", async () => {
    const h = await launchedWith(() => ({
      kind: "ready",
      ready: { ...READY, url: "http://127.0.0.1:6200" },
    }));
    h.deps.startUiServer = () => {
      throw new Error("no UI server");
    };
    await expect(h.app.restartFromPage()).resolves.toEqual({
      ok: false,
      code: "ui_server_exited",
    });
    expect(h.app.screen).toMatchObject({
      kind: "error",
      code: "ui_server_exited",
    });
  });

  it("answers internal_error when the restart throws", async () => {
    const h = await launched({
      waitForMemoryWorkers: async () => {
        throw new Error("boom");
      },
    });
    await expect(h.app.restartFromPage()).resolves.toEqual({
      ok: false,
      code: "internal_error",
    });
    expect(h.app.screen).toMatchObject({
      kind: "error",
      code: "internal_error",
    });
  });

  it("answers busy once a quit has begun", async () => {
    const gate = deferred<void>();
    const h = await launched({
      waitForMemoryWorkers: async () => (await gate.promise, "quiet"),
    });
    const quit = h.app.requestQuit();
    await vi.waitFor(() => expect(h.app.quitState).not.toBe("none"));
    await expect(h.app.restartFromPage()).resolves.toEqual({
      ok: false,
      code: "busy",
    });
    gate.resolve();
    await quit;
    expect(h.sessions).toHaveLength(1);
  });

  it("a step that needs the status page shows it, then the page comes back", async () => {
    let record: string | null = "0.3.8";
    const h = await launched({
      readSetupRecord: () => record,
      runCollect: async (_f, args) =>
        args[0] === "--version"
          ? ok([VERSION_LINE])
          : args[1] === "--manifest"
          ? ok(['{"protocol":1,"stages":[{"id":"node","title":"Node.js"}]}'])
          : ok([]),
    });
    h.win.navigate("http://127.0.0.1:4718/?view=settings");
    // The core changed since the last setup: the restart runs setup.
    record = null;
    const before = h.win.calls.length;
    await expect(h.app.restartFromPage()).resolves.toEqual({ ok: true });
    const after = h.win.calls.slice(before);
    expect(after[0]).toBe("status page");
    expect(after.at(-1)).toBe("load http://127.0.0.1:4718/?view=settings");
  });

  it("a menu restart after a page restart shows the status page again", async () => {
    const h = await launched();
    await h.app.restartFromPage();
    const before = h.win.calls.length;
    await h.app.restartBackend();
    expect(h.win.calls.slice(before)[0]).toBe("status page");
  });

  it("the menu's restart still shows the status page", async () => {
    const h = await launched();
    const before = h.win.calls.length;
    await h.app.restartBackend();
    expect(h.win.calls.slice(before)[0]).toBe("status page");
  });

  it("a second call while the restart runs waits for it", async () => {
    const gate = deferred<void>();
    const h = await launched({
      waitForMemoryWorkers: async () => (await gate.promise, "quiet"),
    });
    const first = h.app.restartFromPage();
    await settle();
    const second = h.app.restartFromPage();
    gate.resolve();
    await expect(first).resolves.toEqual({ ok: true });
    await expect(second).resolves.toEqual({ ok: true });
    expect(h.sessions).toHaveLength(2);
    await expect(h.app.restartFromPage()).resolves.toEqual({ ok: true });
    expect(h.sessions).toHaveLength(3);
  });

  it("a backend lost during the wait starts a new one without a second question", async () => {
    const gate = deferred<void>();
    let lost = false;
    const h = await launched({
      checkWork: async () =>
        lost ? { kind: "unknown", reason: "fetch failed" } : BUSY,
      waitForMemoryWorkers: async () => (await gate.promise, "unreachable"),
    });
    const result = h.app.restartFromPage();
    await settle();
    lost = true;
    h.sessions[0].lose();
    gate.resolve();
    await expect(result).resolves.toEqual({ ok: true });
    expect(h.messageBox).toHaveBeenCalledTimes(1);
    expect(h.sessions).toHaveLength(2);
  });

  it("a backend lost during the second check is not asked about", async () => {
    const second = deferred<WorkCheck>();
    let calls = 0;
    const h = await launched({
      checkWork: async () => (++calls === 1 ? BUSY : second.promise),
    });
    const result = h.app.restartFromPage();
    await vi.waitFor(() => expect(calls).toBe(2));
    h.sessions[0].lose();
    second.resolve({ kind: "unknown", reason: "fetch failed" });
    await expect(result).resolves.toEqual({ ok: true });
    expect(h.messageBox).toHaveBeenCalledTimes(1);
    expect(h.sessions).toHaveLength(2);
  });

  it("Cancel at the second question brings back a page the UI server lost", async () => {
    let work: WorkCheck = BUSY;
    const h = await launched({ checkWork: async () => work });
    h.messageBox
      .mockImplementationOnce(async () => {
        h.uis[0].exit(1);
        await settle();
        work = { ...BUSY, busyThreads: 1, threadIds: ["t3"] };
        return { response: 0 };
      })
      .mockResolvedValueOnce({ response: 1 });
    await expect(h.app.restartFromPage()).resolves.toEqual({
      ok: false,
      code: "cancelled",
    });
    expect(h.messageBox).toHaveBeenCalledTimes(2);
    expect(h.sessions[0].stopped.count).toBe(0);
    expect(h.uis).toHaveLength(2);
    expect(h.win.calls.at(-1)).toBe("load http://127.0.0.1:4718/");
  });

  it("a quit during the wait answers busy and restarts nothing", async () => {
    const gate = deferred<void>();
    const h = await launched({
      waitForMemoryWorkers: async () => (await gate.promise, "quiet"),
    });
    const result = h.app.restartFromPage();
    await settle();
    const quit = h.app.requestQuit();
    await vi.waitFor(() => expect(h.app.quitState).not.toBe("none"));
    gate.resolve();
    await expect(result).resolves.toEqual({ ok: false, code: "busy" });
    expect(h.log.lines.some((l) => l.includes("after the wait"))).toBe(false);
    await quit;
    expect(h.sessions).toHaveLength(1);
  });

  it("a quit while the second question is open answers busy", async () => {
    let work: WorkCheck = NO_WORK;
    const gate = deferred<void>();
    const answer = deferred<{ response: number }>();
    const h = await launched({
      checkWork: async () => work,
      waitForMemoryWorkers: async () => (await gate.promise, "quiet"),
    });
    h.messageBox.mockImplementationOnce(() => answer.promise);
    const result = h.app.restartFromPage();
    await settle();
    work = BUSY;
    gate.resolve();
    await vi.waitFor(() => expect(h.messageBox).toHaveBeenCalledTimes(1));
    const quit = h.app.requestQuit();
    await vi.waitFor(() => expect(h.app.quitState).not.toBe("none"));
    answer.resolve({ response: 0 });
    await expect(result).resolves.toEqual({ ok: false, code: "busy" });
    await quit;
    expect(h.sessions).toHaveLength(1);
  });
});

describe("end of the session", () => {
  it("closes both stdin pipes once, and a quit after it skips the question and the wait", async () => {
    const wait = vi.fn(async () => "quiet" as MemoryWaitResult);
    const h = await launched({
      checkWork: async () => BUSY,
      waitForMemoryWorkers: wait,
    });
    h.app.endOfSession("session-end (logoff)");
    h.app.endOfSession("session-end (logoff)");
    expect(h.sessions[0].stdinClosed).toBe(1);
    expect(h.uis[0].ui.stdinClosed).toBe(1);
    await h.app.requestQuit();
    expect(h.messageBox).not.toHaveBeenCalled();
    expect(wait).not.toHaveBeenCalled();
    expect(h.exit).toHaveBeenCalled();
  });

  it("a backend lost right after the session-end question is dropped when the session ends", async () => {
    const h = await launched();
    h.setNow(1_000);
    h.app.querySessionEnd(["logoff"]);
    h.sessions[0].lose();
    expect(h.app.screen.kind).not.toBe("error");
    h.app.endOfSession("session-end (logoff)");
    h.later.forEach((fn) => fn());
    expect(h.app.screen.kind).not.toBe("error");
    expect(h.deps.writeCrashReport).not.toHaveBeenCalled();
  });

  it("shows it after the grace period when the sign-out was cancelled", async () => {
    const h = await launched();
    h.app.querySessionEnd(["logoff"]);
    h.sessions[0].lose();
    expect(h.app.screen.kind).not.toBe("error");
    h.later.forEach((fn) => fn());
    expect(h.app.screen).toMatchObject({
      kind: "error",
      code: "backend_exited",
    });
  });
});

describe("second launch", () => {
  it("brings the window to the front", async () => {
    const h = await launched();
    h.app.secondInstance();
    expect(h.win.calls.at(-1)).toBe("front");
  });
});

// The UI server sets a process title, for which Node registers it with macOS:
// as the app's own executable it got a second, blank Dock icon.
describe("the executable that runs the UI server", () => {
  const contents = "/Applications/EvoScientist.app/Contents";
  const execPath = `${contents}/MacOS/EvoScientist`;
  const helper = `${contents}/Frameworks/EvoScientist Helper.app/Contents/MacOS/EvoScientist Helper`;

  const NO_HELPER =
    "WARN the app's helper executable was not found: the UI server runs as the app's own executable and gets a Dock icon of its own";

  it("is the app's helper on macOS", async () => {
    const h = await launched({ platform: "darwin", execPath });
    expect(h.uiExecs).toEqual([helper]);
    expect(h.log.lines).not.toContain(NO_HELPER);
  });

  it("is the app's own executable on macOS when the helper is not there", async () => {
    const h = await launched({
      platform: "darwin",
      execPath,
      fileExists: (p) => p !== helper,
    });
    expect(h.uiExecs).toEqual([execPath]);
    expect(h.log.lines).toContain(NO_HELPER);
  });

  it.each(["win32", "linux"] as const)(
    "is the app's own executable on %s",
    async (platform) => {
      const h = await launched({ platform, execPath });
      expect(h.uiExecs).toEqual([execPath]);
      expect(h.log.lines).not.toContain(NO_HELPER);
    }
  );
});

// A Mac app stays in the Dock when its window is closed; the window comes
// back with its page as it was.
describe("the window on macOS", () => {
  const mac = { platform: "darwin" as const };

  it("closing the window hides it and stops nothing", async () => {
    const h = await launched({ ...mac, checkWork: async () => BUSY });
    h.app.closeWindow();
    await settle();
    expect(h.win.calls.at(-1)).toBe("hide window");
    expect(h.app.quitState).toBe("none");
    expect(h.messageBox).not.toHaveBeenCalled();
    expect(h.uis[0].ui.stops).toBe(0);
    expect(h.sessions[0].stopped.count).toBe(0);
    expect(h.exit).not.toHaveBeenCalled();
  });

  it.each(["win32", "linux"] as const)(
    "on %s closing the window quits, as before",
    async (platform) => {
      const h = await launched({ platform });
      h.app.closeWindow();
      await vi.waitFor(() => expect(h.exit).toHaveBeenCalledWith(false));
      expect(h.win.calls).not.toContain("hide window");
      expect(h.sessions[0].stopped.count).toBe(1);
    }
  );

  it("a click on the Dock icon brings the hidden window back", async () => {
    const h = await launched(mac);
    h.app.windowShown();
    h.app.closeWindow();
    h.app.activate();
    expect(h.win.calls.slice(-2)).toEqual(["hide window", "front"]);
  });

  it("an activation before the window was first shown does nothing", async () => {
    const h = await launched(mac);
    const before = h.win.calls.length;
    h.app.activate();
    expect(h.win.calls).toHaveLength(before);
    h.app.windowShown();
    h.app.activate();
    expect(h.win.calls.at(-1)).toBe("front");
  });

  it("a click on the Dock icon during the memory wait cancels the quit and shows the window, also one closed before", async () => {
    let cancelledFn: () => boolean = () => false;
    const waiting = deferred<void>();
    const h = await launched({
      ...mac,
      waitForMemoryWorkers: async (_url, cancelled) => {
        cancelledFn = cancelled;
        waiting.resolve();
        while (!cancelledFn()) await settle();
        return "cancelled" as MemoryWaitResult;
      },
    });
    h.app.windowShown();
    h.app.closeWindow();
    const quit = h.app.requestQuit();
    await waiting.promise;
    h.app.activate();
    await quit;
    expect(h.win.shownAgain).toHaveBeenCalledTimes(1);
    expect(h.win.calls.at(-1)).toBe("front");
    expect(h.exit).not.toHaveBeenCalled();
    expect(h.app.quitState).toBe("none");
  });

  it("a click on the Dock icon while stopping relaunches after the exit", async () => {
    const gate = deferred<void>();
    const h = await launched(mac);
    h.app.windowShown();
    h.sessions[0].stopped.gate = gate.promise;
    const quit = h.app.requestQuit();
    await vi.waitFor(() => expect(h.sessions[0].stopped.count).toBe(1));
    h.app.activate();
    gate.resolve();
    await quit;
    expect(h.exit).toHaveBeenCalledWith(true);
  });
});

describe("status page actions", () => {
  /** A core older than the range: its screen has the install command. */
  async function onError(over: Partial<AppDeps> = {}) {
    const h = harness({
      runCollect: async (_f, args) =>
        args[0] === "--version"
          ? ok([VERSION_LINE.replace("0.3.8", "0.3.8rc1")])
          : ok([]),
      ...over,
    });
    await h.app.launch();
    expect(h.app.screen).toMatchObject({ kind: "error", code: "core_too_old" });
    return h;
  }

  it("copy_command, open_logs and open_config", async () => {
    const h = await onError();
    await h.app.act("copy_command", undefined);
    await h.app.act("open_logs", undefined);
    await h.app.act("open_config", undefined);
    expect(h.deps.copyText).toHaveBeenCalledWith(
      expect.stringContaining("install.ps1")
    );
    expect(h.deps.openPath).toHaveBeenNthCalledWith(1, "/runtime");
    expect(h.deps.openPath).toHaveBeenNthCalledWith(2, "/config");
  });

  it("retry launches again", async () => {
    let version = "0.3.8rc1";
    const h = await onError({
      runCollect: async (_f, args) =>
        args[0] === "--version"
          ? ok([VERSION_LINE.replace("0.3.8", version)])
          : ok([]),
    });
    version = "0.3.8";
    await h.app.act("retry", undefined);
    expect(h.sessions).toHaveLength(1);
    expect(h.win.calls.at(-1)).toBe("load http://127.0.0.1:4718/");
  });

  it("set_port saves the port with EvoSci config set, then launches; an invalid port is ignored", async () => {
    const calls: string[][] = [];
    const h = await launched({
      runCollect: async (_f, args) => {
        calls.push(args);
        return args[0] === "--version"
          ? ok([
              JSON.stringify({
                version: "0.3.8",
                protocol: 1,
                webui_compat: ">=0.3,<0.5",
              }),
            ])
          : ok([]);
      },
    });
    await h.app.act("set_port", 70000);
    expect(calls.some((a) => a[0] === "config")).toBe(false);
    await h.app.act("set_port", 6200);
    expect(calls).toContainEqual([
      "config",
      "set",
      "langgraph_dev_port",
      "6200",
    ]);
    expect(h.sessions).toHaveLength(2);
  });

  it("a failed config set adds its output to the error screen", async () => {
    const h = await onError({
      runCollect: async (_f, args) =>
        args[0] === "config"
          ? ok(["locked"], 1)
          : ok([VERSION_LINE.replace("0.3.8", "0.3.8rc1")]),
    });
    await h.app.act("set_port", 6200);
    expect(h.app.screen).toMatchObject({ kind: "error", code: "core_too_old" });
    expect((h.app.screen as { lines: string[] }).lines.at(-1)).toBe(
      "Could not save langgraph_dev_port: locked"
    );
  });

  it("quit from the error screen exits without a work check", async () => {
    const checkWork = vi.fn(async () => BUSY);
    const h = await onError({ checkWork });
    await h.app.act("quit", undefined);
    expect(checkWork).not.toHaveBeenCalled();
    expect(h.exit).toHaveBeenCalledWith(false);
  });
});

describe("first launch", () => {
  it("asks about mirrors, installs with the answer, sets up and shows the UI", async () => {
    const runInstall = vi.fn((_cn: boolean, onLine: (l: string) => void) => {
      onLine("Downloading uv 0.12.23...");
      f.state.installed = true;
      return installRun(0, ["Downloading uv 0.12.23..."]);
    });
    const f = freshMachine({ runInstall });
    const launch = f.app.launch();
    await vi.waitFor(() =>
      expect(f.app.screen).toMatchObject({ kind: "question" })
    );
    await f.app.act("mirror_cn", undefined);
    await launch;
    expect(f.deps.keepMirror).toHaveBeenCalledWith(true);
    expect(runInstall).toHaveBeenCalledWith(true, expect.any(Function));
    expect(f.deps.writeSetupRecord).toHaveBeenCalledWith("0.3.8");
    expect(f.win.calls.at(-1)).toBe("load http://127.0.0.1:4718/");
  });

  it("shows the install output on its own screen", async () => {
    const p = pendingRun({ exit: { code: 0, signal: null }, lines: [] });
    const f = freshMachine({
      keptMirror: () => false,
      runInstall: (_cn, onLine) => {
        onLine("Resolved 149 packages");
        return p.run;
      },
    });
    const launch = f.app.launch();
    await vi.waitFor(() =>
      expect(f.app.screen).toMatchObject({
        kind: "install",
        output: ["Resolved 149 packages"],
      })
    );
    f.state.installed = true;
    p.finish();
    await launch;
  });

  it.each([
    ["darwin", true],
    ["linux", true],
    ["win32", false],
  ] as const)(
    "on %s the install screen mentions the shell profile: %s",
    async (platform, mentioned) => {
      const p = pendingRun({ exit: { code: 0, signal: null }, lines: [] });
      const f = freshMachine({
        platform,
        keptMirror: () => false,
        runInstall: () => p.run,
      });
      const launch = f.app.launch();
      await vi.waitFor(() =>
        expect(f.app.screen).toMatchObject({ kind: "install" })
      );
      const message = (f.app.screen as { message: string }).message;
      expect(message.includes("shell profile")).toBe(mentioned);
      f.state.installed = true;
      p.finish();
      await launch;
    }
  );

  it("closing during the install asks; Cancel lets it go on, Quit stops its tree and exits", async () => {
    const p = pendingRun({ exit: { code: 1, signal: null }, lines: [] });
    const f = freshMachine({
      keptMirror: () => false,
      runInstall: () => p.run,
    });
    const launch = f.app.launch();
    await vi.waitFor(() => expect(f.app.screen.kind).toBe("install"));
    f.messageBox.mockResolvedValueOnce({ response: 1 });
    await f.app.requestQuit();
    expect(f.messageBox.mock.calls[0][0]).toMatchObject({
      message: "EvoScientist is being installed.",
      buttons: ["Quit", "Cancel"],
      defaultId: 1,
    });
    expect(p.cancel).not.toHaveBeenCalled();
    expect(f.exit).not.toHaveBeenCalled();
    await f.app.requestQuit();
    expect(p.cancel).toHaveBeenCalledTimes(1);
    expect(f.exit).toHaveBeenCalledWith(false);
    await launch;
    // The killed script's exit is no error to show.
    expect(f.app.screen.kind).not.toBe("error");
    expect(f.deps.writeCrashReport).not.toHaveBeenCalled();
  });

  it("an install that fails during the close question shows its error on Cancel", async () => {
    const p = pendingRun({
      exit: { code: 1, signal: null },
      lines: ["Error: Cannot download x"],
    });
    const f = freshMachine({
      keptMirror: () => false,
      runInstall: () => p.run,
    });
    const launch = f.app.launch();
    await vi.waitFor(() => expect(f.app.screen.kind).toBe("install"));
    f.messageBox.mockImplementationOnce(async () => {
      p.finish();
      await launch;
      return { response: 1 };
    });
    await f.app.requestQuit();
    expect(f.app.screen).toMatchObject({
      kind: "error",
      code: "install_failed",
    });
  });

  it("closing during setup asks with its own text", async () => {
    const p = pendingRun({
      exit: { code: 1, signal: null },
      stages: [] as Stage[],
    });
    const f = freshMachine({ keptMirror: () => false, runSetup: () => p.run });
    f.state.installed = true;
    const launch = f.app.launch();
    await vi.waitFor(() => expect(f.app.screen.kind).toBe("setup"));
    await f.app.requestQuit();
    expect(f.messageBox.mock.calls[0][0]).toMatchObject({
      message: "EvoScientist is being set up.",
    });
    expect(p.cancel).toHaveBeenCalledTimes(1);
    await launch;
    expect(f.exit).toHaveBeenCalled();
  });

  it("Retry with mainland China mirrors installs with -Cn and keeps the choice", async () => {
    const runInstall = vi.fn((_cn: boolean, _onLine: (l: string) => void) =>
      installRun(1, ["Error: x"])
    );
    let kept: boolean | null = false;
    const f = freshMachine({
      keptMirror: () => kept,
      keepMirror: (cn) => void (kept = cn),
      runInstall,
    });
    await f.app.launch();
    expect(f.app.screen).toMatchObject({
      kind: "error",
      code: "install_failed",
      actions: ["retry", "retry_cn", "open_logs"],
    });
    await f.app.act("retry_cn", undefined);
    expect(kept).toBe(true);
    expect(f.app.screen).toMatchObject({
      code: "install_failed",
      actions: ["retry", "open_logs"],
    });
    // A plain Retry later still uses them: the answer was kept.
    await f.app.act("retry", undefined);
    expect(runInstall.mock.calls.map((c) => c[0])).toEqual([false, true, true]);
  });

  it("a plain Retry after Retry with mirrors still uses them over mirror: default in config.yaml", async () => {
    const runInstall = vi.fn((_cn: boolean, _onLine: (l: string) => void) =>
      installRun(1, ["Error: x"])
    );
    const f = freshMachine({
      readStartConfig: () => ({
        defaultWorkdir: null,
        port: 6174,
        mirror: "default",
      }),
      runInstall,
    });
    await f.app.launch();
    await f.app.act("retry_cn", undefined);
    await f.app.act("retry", undefined);
    expect(runInstall.mock.calls.map((c) => c[0])).toEqual([false, true, true]);
  });

  it("Continue after a failed setup starts without it, and records nothing", async () => {
    const stages: Stage[] = [
      { id: "node", title: "Node.js", state: "error", code: "download_failed" },
    ];
    const f = freshMachine({ runSetup: () => setupRun(1, stages) });
    f.state.installed = true;
    await f.app.launch();
    expect(f.app.screen).toMatchObject({
      kind: "error",
      code: "setup_failed",
      actions: ["retry", "retry_cn", "continue", "open_logs"],
    });
    await f.app.act("continue", undefined);
    expect(f.win.calls.at(-1)).toBe("load http://127.0.0.1:4718/");
    expect(f.deps.writeSetupRecord).not.toHaveBeenCalled();
  });

  it("Continue holds for the session: Restart backend does not run the failed setup again", async () => {
    const stages: Stage[] = [
      { id: "node", title: "Node.js", state: "error", code: "download_failed" },
    ];
    const runSetup = vi.fn(() => setupRun(1, stages));
    const f = freshMachine({ runSetup });
    f.state.installed = true;
    await f.app.launch();
    await f.app.act("continue", undefined);
    await f.app.restartBackend();
    expect(runSetup).toHaveBeenCalledTimes(1);
    expect(f.sessions).toHaveLength(2);
    expect(f.win.calls.at(-1)).toBe("load http://127.0.0.1:4718/");
  });

  it("a setup that ends during the close question: Cancel brings up the UI, with no error", async () => {
    const p = pendingRun({
      exit: { code: 0, signal: null },
      stages: [] as Stage[],
    });
    const f = freshMachine({ keptMirror: () => false, runSetup: () => p.run });
    f.state.installed = true;
    const launch = f.app.launch();
    await vi.waitFor(() => expect(f.app.screen.kind).toBe("setup"));
    f.messageBox.mockImplementationOnce(async () => {
      p.finish();
      await launch;
      return { response: 1 };
    });
    await f.app.requestQuit();
    await vi.waitFor(() =>
      expect(f.win.calls.at(-1)).toBe("load http://127.0.0.1:4718/")
    );
    expect(f.app.screen.kind).not.toBe("error");
    expect(f.deps.writeCrashReport).not.toHaveBeenCalled();
  });

  it("shows a progress screen while setup --manifest runs", async () => {
    const manifest = deferred<Collected>();
    const f = freshMachine({
      runCollect: async (_f, args) =>
        args[0] === "--version"
          ? ok([VERSION_LINE])
          : args[1] === "--manifest"
          ? manifest.promise
          : ok([]),
    });
    f.state.installed = true;
    const launch = f.app.launch();
    await vi.waitFor(() =>
      expect(f.app.screen).toMatchObject({
        kind: "progress",
        title: "Setting up EvoScientist",
        message: "Preparing the setup steps...",
      })
    );
    manifest.resolve(
      ok(['{"protocol":1,"stages":[{"id":"node","title":"Node.js"}]}'])
    );
    await launch;
  });
});

describe("native error", () => {
  it("Reload reloads the UI; Quit quits", async () => {
    const h = await launched();
    await h.app.nativeError("renderer_gone", "gone");
    expect(h.win.calls.at(-1)).toBe("load http://127.0.0.1:4718/");
    h.messageBox.mockResolvedValueOnce({ response: 1 });
    await h.app.nativeError("renderer_gone", "gone");
    await vi.waitFor(() => expect(h.exit).toHaveBeenCalled());
  });
});

describe("core update (W03c)", () => {
  const versionOf = (version: string) =>
    JSON.stringify({ version, protocol: 1, webui_compat: ">=0.3,<0.5" });

  /** A 0.3.7 core and an `EvoSci update` that ends when `finish` is called. */
  function oldCore(over: Partial<AppDeps> = {}) {
    const state = { version: "0.3.7" };
    let onUpdate: ((v: UpdateView) => void) | null = null;
    const done = deferred<{ outcome: UpdateOutcome; view: UpdateView }>();
    let waiting = false;
    const cancelWhenWaiting = vi.fn(() => waiting);
    const cancelNow = vi.fn(() => waiting);
    const run: UpdateRun = {
      done: done.promise,
      cancelWhenWaiting,
      cancelNow,
      waiting: () => waiting,
    };
    const view = (
      w: UpdateView["waiting"],
      afterFailedRun?: boolean
    ): UpdateView => ({
      update: { progress: 0.25, message: "Update pending" },
      stages: [{ id: "node", title: "Node.js", state: "pending" }],
      waiting: w,
      ...(afterFailedRun ? { afterFailedRun } : {}),
    });
    const h = harness({
      readSetupRecord: () => "0.3.7",
      runCollect: async (_f, args) =>
        args[0] === "--version"
          ? ok([versionOf(state.version)])
          : args[1] === "--manifest"
          ? ok(['{"protocol":1,"stages":[{"id":"node","title":"Node.js"}]}'])
          : ok(['{"protocol":1,"stage":"node","status":"done"}']),
      runUpdate: (_f, _v, _s, cb) => {
        onUpdate = cb;
        return run;
      },
      ...over,
    });
    return {
      ...h,
      state,
      cancelWhenWaiting,
      cancelNow,
      /** The update reports a line. */
      report: (w: UpdateView["waiting"], afterFailedRun?: boolean) => {
        waiting = w !== null;
        onUpdate?.(view(w, afterFailedRun));
      },
      finish: (outcome: UpdateOutcome = { kind: "done", version: "0.3.8" }) => {
        if (outcome.kind === "done") state.version = "0.3.8";
        waiting = false;
        done.resolve({ outcome, view: view(null) });
      },
    };
  }

  const PYTHON = [{ pid: 7, name: "python", path: "C:\\env\\python.exe" }];

  it("offers the update; Update runs it with its rows, records setup and shows the UI", async () => {
    const c = oldCore();
    const launch = c.app.launch();
    await vi.waitFor(() =>
      expect(c.app.screen).toMatchObject({
        kind: "question",
        title: "Update EvoScientist",
        actions: ["update", "quit"],
      })
    );
    await c.app.act("update", undefined);
    await vi.waitFor(() => expect(c.app.screen.kind).toBe("setup"));
    c.report(null);
    await vi.waitFor(() =>
      expect(c.app.screen).toMatchObject({
        kind: "setup",
        title: "Updating EvoScientist",
        stages: [
          { id: "update", state: "running", progress: 0.25 },
          { id: "node", state: "pending" },
        ],
      })
    );
    c.finish();
    await launch;
    expect(c.deps.writeSetupRecord).toHaveBeenCalledWith("0.3.8");
    expect(c.win.calls.at(-1)).toBe("load http://127.0.0.1:4718/");
  });

  it("the waiting screen lists the processes; Cancel creates the cancel file", async () => {
    const c = oldCore();
    const launch = c.app.launch();
    await vi.waitFor(() => expect(c.app.screen.kind).toBe("question"));
    await c.app.act("update", undefined);
    await vi.waitFor(() => expect(c.app.screen.kind).toBe("setup"));
    c.report(PYTHON);
    await vi.waitFor(() =>
      expect(c.app.screen).toMatchObject({
        kind: "setup",
        actions: ["cancel_update"],
        lines: expect.arrayContaining(["python (7): C:\\env\\python.exe"]),
      })
    );
    await c.app.act("cancel_update", undefined);
    // The button cancels only a wait that is on now; closing arms it.
    expect(c.cancelNow).toHaveBeenCalledTimes(1);
    expect(c.cancelWhenWaiting).not.toHaveBeenCalled();
    c.finish({
      kind: "error",
      code: "environment_busy",
      message: "Update cancelled",
      detail: { waiting_for: PYTHON },
    });
    await launch;
    expect(c.app.screen).toMatchObject({
      kind: "error",
      code: "environment_busy",
      actions: ["retry", "open_logs"],
    });
  });

  it("closing during the update asks, keeps the window, and quits after its terminal line", async () => {
    const c = oldCore();
    const launch = c.app.launch();
    await vi.waitFor(() => expect(c.app.screen.kind).toBe("question"));
    await c.app.act("update", undefined);
    await vi.waitFor(() => expect(c.app.screen.kind).toBe("setup"));
    c.report(null);
    const quit = c.app.requestQuit();
    await vi.waitFor(() =>
      expect(c.app.screen).toMatchObject({
        title: "Finishing the update",
        lines: ["The app quits when the update is done."],
      })
    );
    expect(c.messageBox.mock.calls[0][0]).toMatchObject({
      message: "EvoScientist is being updated.",
      detail: expect.stringMatching(
        /^The update finishes first.*: closing then cancels it\./
      ),
      buttons: ["Quit after the update", "Cancel"],
      defaultId: 1,
    });
    // Cancel is requested for a wait that may still come.
    expect(c.cancelWhenWaiting).toHaveBeenCalled();
    expect(c.win.calls).not.toContain("hide");
    await settle();
    expect(c.exit).not.toHaveBeenCalled();
    c.finish();
    await quit;
    await launch;
    expect(c.exit).toHaveBeenCalledWith(false);
    expect(c.uis).toHaveLength(0);
    expect(c.deps.writeSetupRecord).toHaveBeenLastCalledWith("0.3.8");
    expect(
      vi.mocked(c.deps.writeSetupRecord).mock.invocationCallOrder.at(-1)
    ).toBeLessThan(c.exit.mock.invocationCallOrder[0]);
  });

  it("closing while it waits says that closing cancels it", async () => {
    const c = oldCore();
    const launch = c.app.launch();
    await vi.waitFor(() => expect(c.app.screen.kind).toBe("question"));
    await c.app.act("update", undefined);
    await vi.waitFor(() => expect(c.app.screen.kind).toBe("setup"));
    c.report(PYTHON);
    const quit = c.app.requestQuit();
    await vi.waitFor(() => expect(c.cancelWhenWaiting).toHaveBeenCalled());
    expect(c.messageBox.mock.calls[0][0]).toMatchObject({
      detail: expect.stringContaining("Closing cancels the update"),
    });
    c.finish({
      kind: "error",
      code: "environment_busy",
      message: "m",
      detail: {},
    });
    await quit;
    await launch;
    expect(c.exit).toHaveBeenCalled();
  });

  it("closing during the wait after a failed install attempt says a repair may follow", async () => {
    const c = oldCore();
    const launch = c.app.launch();
    await vi.waitFor(() => expect(c.app.screen.kind).toBe("question"));
    await c.app.act("update", undefined);
    await vi.waitFor(() => expect(c.app.screen.kind).toBe("setup"));
    c.report(PYTHON, true);
    const quit = c.app.requestQuit();
    await vi.waitFor(() => expect(c.cancelWhenWaiting).toHaveBeenCalled());
    const detail = c.messageBox.mock.calls[0][0].detail as string;
    expect(detail).toMatch(/may need a repair at the next launch/);
    expect(detail).not.toMatch(/nothing is changed/);
    c.finish({
      kind: "error",
      code: "install_failed",
      message: "Update cancelled after a failed install",
      detail: {},
    });
    await quit;
    await launch;
    expect(c.exit).toHaveBeenCalled();
  });

  it("Cancel at the close question lets the update go on", async () => {
    const c = oldCore();
    const launch = c.app.launch();
    await vi.waitFor(() => expect(c.app.screen.kind).toBe("question"));
    await c.app.act("update", undefined);
    await vi.waitFor(() => expect(c.app.screen.kind).toBe("setup"));
    c.messageBox.mockResolvedValueOnce({ response: 1 });
    await c.app.requestQuit();
    expect(c.cancelWhenWaiting).not.toHaveBeenCalled();
    expect(c.app.quitState).toBe("none");
    c.finish();
    await launch;
    expect(c.exit).not.toHaveBeenCalled();
    expect(c.win.calls.at(-1)).toBe("load http://127.0.0.1:4718/");
  });

  it("after a separate install for a pip core, says once that the pip copy is still the old one", async () => {
    const c = oldCore({
      uvToolEnvExists: async () => false,
      runInstall: () => {
        c.state.version = "0.3.8";
        return installRun(0);
      },
    });
    const launch = c.app.launch();
    await vi.waitFor(() => expect(c.app.screen.kind).toBe("question"));
    await c.app.act("update", undefined);
    await vi.waitFor(() => expect(c.app.screen.kind).toBe("setup"));
    c.finish({
      kind: "error",
      code: "manual_update",
      message: "Installed with pip or conda.",
      detail: {},
    });
    await vi.waitFor(() =>
      expect(c.app.screen).toMatchObject({
        kind: "question",
        title: "Install a separate copy for the app?",
        actions: ["install_copy", "quit"],
      })
    );
    await c.app.act("install_copy", undefined);
    await launch;
    expect(c.win.calls.at(-1)).toBe("load http://127.0.0.1:4718/");
    const info = c.messageBox.mock.calls.find((m) => m[0].type === "info");
    expect(info?.[0]).toMatchObject({
      message: "EvoScientist was installed for the app.",
      detail: expect.stringContaining("is still 0.3.7"),
    });
  });
});

describe("restart to update (W04)", () => {
  function fakeAppUpdate(kind: "none" | "ready" = "ready", calls?: string[]) {
    const u = {
      state:
        kind === "ready"
          ? ({ kind: "ready", version: "0.4.3" } as const)
          : ({ kind: "none" } as const),
      start: vi.fn(),
      check: vi.fn(async () => {}),
      download: vi.fn(),
      installable: vi.fn(() => u.state.kind === "ready"),
      /** What each install was given to call when the system refuses it. */
      refusals: [] as ((() => void) | undefined)[],
      install: vi.fn((onFailed?: () => void) => {
        calls?.push("install");
        u.refusals.push(onFailed);
        return u.state.kind === "ready";
      }),
      abandonInstall: vi.fn(),
      installPending: vi.fn(() => false),
      stop: vi.fn(),
    };
    return u;
  }
  const never = () => new Promise<void>(() => {});
  /** Lets what a resolved promise started run. */
  const turn = () => new Promise<void>((r) => setTimeout(r, 0));
  const NOT_INSTALLED = expect.objectContaining({
    message: "The update could not be installed.",
  });
  const CANNOT_REPLACE = expect.objectContaining({
    message: "EvoScientist can't update itself here.",
    buttons: ["Open the download page", "OK"],
  });

  it("starts the update checks with the app, also before the UI loads", () => {
    const appUpdate = fakeAppUpdate("none");
    const h = harness({ appUpdate });
    h.app.start();
    expect(appUpdate.start).toHaveBeenCalledTimes(1);
  });

  it("answers not_ready without a downloaded update", async () => {
    const appUpdate = fakeAppUpdate("none");
    const h = await launched({ appUpdate });
    await expect(h.app.restartToUpdate()).resolves.toEqual({
      ok: false,
      code: "not_ready",
    });
    expect(appUpdate.install).not.toHaveBeenCalled();
    expect(h.sessions[0].stopped.count).toBe(0);
  });

  it("with no work: no question, the UI server and the backend stop before the installer starts", async () => {
    const calls: string[] = [];
    const appUpdate = fakeAppUpdate("ready", calls);
    const h = await launched({ appUpdate, installWait: never });
    const stop = h.sessions[0].stop;
    h.sessions[0].stop = async () => (calls.push("deploy stop"), stop());
    const uiStop = h.uis[0].ui.stop;
    h.uis[0].ui.stop = async () => (calls.push("ui stop"), uiStop());
    await expect(h.app.restartToUpdate()).resolves.toEqual({ ok: true });
    expect(h.messageBox).not.toHaveBeenCalled();
    expect(calls).toEqual(["ui stop", "deploy stop", "install"]);
    expect(h.app.exiting).toBe(true);
    expect(appUpdate.stop).toHaveBeenCalled();
    expect(h.app.screen).toMatchObject({
      kind: "progress",
      title: "Updating the EvoScientist app",
    });
    expect(h.exit).not.toHaveBeenCalled();
  });

  it("asks while work runs; Cancel keeps the backend and installs nothing", async () => {
    const appUpdate = fakeAppUpdate();
    const h = await launched({ appUpdate, checkWork: async () => BUSY });
    h.messageBox.mockResolvedValueOnce({ response: 1 });
    await expect(h.app.restartToUpdate()).resolves.toEqual({
      ok: false,
      code: "cancelled",
    });
    expect(h.messageBox.mock.calls[0][0].buttons).toEqual(["Update", "Cancel"]);
    expect(appUpdate.install).not.toHaveBeenCalled();
    expect(h.sessions[0].stopped.count).toBe(0);
    expect(h.app.exiting).toBe(false);
    expect(h.app.quitState).toBe("none");
  });

  it("asks again for work that started during the memory wait; Cancel brings the app back", async () => {
    let work: WorkCheck = NO_WORK;
    const appUpdate = fakeAppUpdate();
    const h = await launched({
      appUpdate,
      checkWork: async () => work,
      waitForMemoryWorkers: async () => {
        // A scheduled task starts while the app waits.
        work = { ...NO_WORK, busyThreads: 1, threadIds: ["t9"] };
        return "quiet";
      },
    });
    h.messageBox.mockResolvedValueOnce({ response: 1 });
    await expect(h.app.restartToUpdate()).resolves.toEqual({
      ok: false,
      code: "cancelled",
    });
    expect(h.messageBox).toHaveBeenCalledTimes(1);
    expect(appUpdate.install).not.toHaveBeenCalled();
    expect(h.sessions[0].stopped.count).toBe(0);
    await vi.waitFor(() =>
      expect(h.win.calls.at(-1)).toBe("load http://127.0.0.1:4718/")
    );
  });

  it("after a confirmed question and nothing new during the wait, installs without asking again", async () => {
    const appUpdate = fakeAppUpdate();
    const h = await launched({
      appUpdate,
      checkWork: async () => BUSY,
      installWait: never,
    });
    await expect(h.app.restartToUpdate()).resolves.toEqual({ ok: true });
    expect(h.messageBox).toHaveBeenCalledTimes(1);
    expect(h.log.lines).toContain(
      `INFO work check before the app update, after the wait: ${JSON.stringify(
        BUSY
      )}`
    );
    expect(appUpdate.install).toHaveBeenCalledTimes(1);
  });

  it("leaves a reused backend running and installs", async () => {
    const appUpdate = fakeAppUpdate();
    const wait = vi.fn(async () => "quiet" as MemoryWaitResult);
    const h = await launched({
      appUpdate,
      installWait: never,
      checkWork: async () => BUSY,
      waitForMemoryWorkers: wait,
      startDeploy: () => fakeSession({ ...READY, owned: false }),
    });
    await expect(h.app.restartToUpdate()).resolves.toEqual({ ok: true });
    expect(h.messageBox).not.toHaveBeenCalled();
    expect(wait).not.toHaveBeenCalled();
    expect(
      h.log.lines.some((l) => l.includes("stopping deploy (reused)"))
    ).toBe(true);
    expect(appUpdate.install).toHaveBeenCalled();
  });

  it("answers busy while a launch runs", async () => {
    const appUpdate = fakeAppUpdate();
    const gate = deferred<void>();
    const h = harness({
      appUpdate,
      locateEvoSci: async () => (
        await gate.promise, { path: "C:\\bin\\EvoSci.exe", via: "uv-tool-bin" }
      ),
    });
    const launching = h.app.launch();
    await expect(h.app.restartToUpdate()).resolves.toEqual({
      ok: false,
      code: "busy",
    });
    gate.resolve();
    await launching;
    expect(appUpdate.install).not.toHaveBeenCalled();
  });

  it("never installs on an ordinary quit or at the end of the session", async () => {
    const appUpdate = fakeAppUpdate();
    const h = await launched({ appUpdate });
    h.app.endOfSession("session-end (logoff)");
    await h.app.requestQuit();
    expect(h.exit).toHaveBeenCalled();
    const q = await launched({ appUpdate });
    await q.app.requestQuit();
    expect(q.exit).toHaveBeenCalled();
    expect(appUpdate.install).not.toHaveBeenCalled();
    // And Restart to update itself refuses once the session ends.
    const s = await launched({ appUpdate });
    s.app.endOfSession("session-end (logoff)");
    await expect(s.app.restartToUpdate()).resolves.toMatchObject({
      code: "busy",
    });
    expect(appUpdate.install).not.toHaveBeenCalled();
  });

  it("starts again on the current version when the installer did not end the app", async () => {
    const appUpdate = fakeAppUpdate();
    const h = await launched({ appUpdate, installWait: async () => {} });
    await expect(h.app.restartToUpdate()).resolves.toEqual({ ok: true });
    await vi.waitFor(() => expect(h.sessions).toHaveLength(2));
    expect(h.app.exiting).toBe(false);
    expect(h.app.quitState).toBe("none");
    // The checks are scheduled again, and the status page gets its button
    // back.
    expect(appUpdate.start).toHaveBeenCalledTimes(1);
    expect(h.win.calls.filter((c) => c.startsWith("update ")).at(-1)).toBe(
      "update ready restart_to_update"
    );
    await vi.waitFor(() =>
      expect(h.messageBox).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "The update could not be installed.",
        })
      )
    );
    expect(h.log.lines.some((l) => l.includes("no update was installed"))).toBe(
      true
    );
  });

  // macOS: the system checks the update while the app still runs, and says
  // when it refuses it (a signature it does not accept).
  it("starts again at once when the system refuses the update", async () => {
    const appUpdate = fakeAppUpdate();
    const h = await launched({ appUpdate, installWait: never });
    await expect(h.app.restartToUpdate()).resolves.toEqual({ ok: true });
    expect(h.sessions).toHaveLength(1);
    expect(appUpdate.abandonInstall).not.toHaveBeenCalled();
    appUpdate.refusals[0]?.();
    await vi.waitFor(() => expect(h.sessions).toHaveLength(2));
    expect(h.app.exiting).toBe(false);
    expect(h.app.quitState).toBe("none");
    expect(appUpdate.abandonInstall).toHaveBeenCalledTimes(1);
    expect(appUpdate.start).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(h.messageBox).toHaveBeenCalledWith(NOT_INSTALLED)
    );
    expect(
      h.log.lines.some((l) =>
        l.includes("no update was installed (the system refused the update)")
      )
    ).toBe(true);
    // The refusal counts once.
    appUpdate.refusals[0]?.();
    await turn();
    expect(h.sessions).toHaveLength(2);
  });

  // Left alone, an answer the system gives later would quit the app again.
  it("forgets the install when the wait runs out", async () => {
    const appUpdate = fakeAppUpdate();
    const h = await launched({ appUpdate, installWait: async () => {} });
    await expect(h.app.restartToUpdate()).resolves.toEqual({ ok: true });
    await vi.waitFor(() => expect(h.sessions).toHaveLength(2));
    expect(appUpdate.abandonInstall).toHaveBeenCalledTimes(1);
  });

  it("an earlier attempt's wait and refusal do not end a later attempt", async () => {
    const waits: (() => void)[] = [];
    const appUpdate = fakeAppUpdate();
    const h = await launched({
      appUpdate,
      installWait: () => new Promise<void>((r) => waits.push(r)),
    });
    await expect(h.app.restartToUpdate()).resolves.toEqual({ ok: true });
    appUpdate.refusals[0]?.();
    // The app is back once the box shows: the launch comes first.
    await vi.waitFor(() =>
      expect(h.messageBox).toHaveBeenCalledWith(NOT_INSTALLED)
    );
    await expect(h.app.restartToUpdate()).resolves.toEqual({ ok: true });
    expect(h.app.quitState).toBe("stopping");
    const boxes = h.messageBox.mock.calls.length;
    const sessions = h.sessions.length;
    waits[0](); // the first attempt's 15 s
    appUpdate.refusals[0]?.();
    await turn();
    expect(h.app.exiting).toBe(true);
    expect(h.app.quitState).toBe("stopping");
    expect(h.sessions).toHaveLength(sessions);
    expect(h.messageBox.mock.calls).toHaveLength(boxes);
    expect(appUpdate.abandonInstall).toHaveBeenCalledTimes(1);
    // The second attempt's own wait still counts.
    waits[1]();
    await vi.waitFor(() => expect(h.sessions).toHaveLength(sessions + 1));
    expect(appUpdate.abandonInstall).toHaveBeenCalledTimes(2);
  });

  // macOS: the system needs seconds to check the update, and the whole wait
  // when it gives no answer. A window the user closes meanwhile is hidden as
  // at any other time: closed for good, it would be gone when the update is
  // refused and the app comes back.
  it("on macOS, while it waits for the system, only the quit itself closes the window", async () => {
    const appUpdate = fakeAppUpdate();
    const h = await launched({
      appUpdate,
      installWait: never,
      platform: "darwin",
    });
    // The app runs: every close is the user's, and no quit has begun.
    expect(h.app.closePasses()).toBe(false);
    h.app.quitBegan();
    expect(h.app.closePasses()).toBe(false);
    await expect(h.app.restartToUpdate()).resolves.toEqual({ ok: true });
    expect(h.app.exiting).toBe(true);
    expect(h.app.closePasses()).toBe(false);
    h.app.closeWindow();
    expect(h.win.calls.at(-1)).toBe("hide window");
    expect(h.exit).not.toHaveBeenCalled();
    // The update is refused: the app is back, with its window.
    appUpdate.refusals[0]?.();
    await vi.waitFor(() => expect(h.sessions).toHaveLength(2));
    expect(h.app.closePasses()).toBe(false);
    // A quit of the app that came back closes the window as any quit does.
    await vi.waitFor(() =>
      expect(h.messageBox).toHaveBeenCalledWith(NOT_INSTALLED)
    );
    await h.app.requestQuit();
    expect(h.exit).toHaveBeenCalled();
    expect(h.app.closePasses()).toBe(true);
  });

  // The updater's quit closes the windows first; the user's Quit closes
  // them too. From then on the app cannot come back: its window is closing,
  // or closed. The quit gets a wait of its own, counted from its beginning;
  // if the app still runs after it, the app ends itself, or it would run on
  // without a window. The system installs what it holds once the app has
  // ended.
  it("on macOS, once the quit has begun, the window closes, and a quit that does not end the app ends with the app's own exit", async () => {
    const waits: (() => void)[] = [];
    const appUpdate = fakeAppUpdate();
    const h = await launched({
      appUpdate,
      installWait: () => new Promise<void>((r) => waits.push(r)),
      platform: "darwin",
    });
    await expect(h.app.restartToUpdate()).resolves.toEqual({ ok: true });
    expect(waits).toHaveLength(1);
    h.app.quitBegan();
    expect(h.app.closePasses()).toBe(true);
    // The quit's own wait; a second report of the quit starts no other.
    expect(waits).toHaveLength(2);
    h.app.quitBegan();
    expect(waits).toHaveLength(2);
    // The install's wait runs out, and the system reports an error: the
    // quit is under way, so neither brings the app back nor ends it.
    waits[0]();
    appUpdate.refusals[0]?.();
    await turn();
    expect(h.exit).not.toHaveBeenCalled();
    expect(h.app.exiting).toBe(true);
    expect(h.sessions).toHaveLength(1);
    expect(appUpdate.abandonInstall).not.toHaveBeenCalled();
    // A click on the Dock icon meanwhile asks for a relaunch after the
    // exit, as during any stop. Here it must not: the app would start under
    // the install.
    h.app.windowShown();
    h.app.activate();
    expect(
      h.log.lines.some((l) => l.includes("second launch (quit state stopping)"))
    ).toBe(true);
    // The quit's wait runs out and the app is still there.
    waits[1]();
    await turn();
    expect(h.exit).toHaveBeenCalledTimes(1);
    expect(h.exit).toHaveBeenCalledWith(false);
    expect(h.messageBox).not.toHaveBeenCalled();
    expect(
      h.log.lines.some((l) => l.includes("the quit did not end the app"))
    ).toBe(true);
  });

  it("on macOS a quit that began outside an update's wait starts no wait", async () => {
    const waits: (() => void)[] = [];
    const h = await launched({
      installWait: () => new Promise<void>((r) => waits.push(r)),
      platform: "darwin",
    });
    await h.app.requestQuit();
    expect(h.exit).toHaveBeenCalledTimes(1);
    h.app.quitBegan();
    expect(waits).toHaveLength(0);
    expect(h.exit).toHaveBeenCalledTimes(1);
  });

  it("on Windows the window closes while the installer is awaited, as before", async () => {
    const appUpdate = fakeAppUpdate();
    const h = await launched({ appUpdate, installWait: never });
    await expect(h.app.restartToUpdate()).resolves.toEqual({ ok: true });
    expect(h.app.closePasses()).toBe(true);
  });

  // electron-updater begins the quit right after it started the installer,
  // on every install. The wait is for a quit that then does not end the app.
  it("on Windows the wait still brings the app back after the quit has begun", async () => {
    const waits: (() => void)[] = [];
    const appUpdate = fakeAppUpdate();
    const h = await launched({
      appUpdate,
      installWait: () => new Promise<void>((r) => waits.push(r)),
    });
    await expect(h.app.restartToUpdate()).resolves.toEqual({ ok: true });
    h.app.quitBegan();
    waits[0]();
    await vi.waitFor(() => expect(h.sessions).toHaveLength(2));
    expect(h.app.exiting).toBe(false);
    await vi.waitFor(() =>
      expect(h.messageBox).toHaveBeenCalledWith(NOT_INSTALLED)
    );
  });

  // The app came back from a refused update and now quits, within the 15 s
  // of that install: its wait must not start the app again under the quit.
  it("a given-up attempt's wait does nothing when the app quits afterwards", async () => {
    const waits: (() => void)[] = [];
    const appUpdate = fakeAppUpdate();
    const h = await launched({
      appUpdate,
      installWait: () => new Promise<void>((r) => waits.push(r)),
    });
    await expect(h.app.restartToUpdate()).resolves.toEqual({ ok: true });
    appUpdate.refusals[0]?.();
    await vi.waitFor(() =>
      expect(h.messageBox).toHaveBeenCalledWith(NOT_INSTALLED)
    );
    const boxes = h.messageBox.mock.calls.length;
    const sessions = h.sessions.length;
    await h.app.requestQuit();
    expect(h.exit).toHaveBeenCalled();
    expect(h.app.exiting).toBe(true);
    waits[0](); // the refused attempt's 15 s
    await turn();
    expect(h.app.exiting).toBe(true);
    expect(h.sessions).toHaveLength(sessions);
    expect(h.messageBox.mock.calls).toHaveLength(boxes);
  });

  it("on macOS an exit that is no update closes the window", async () => {
    const h = await launched({ platform: "darwin" });
    await h.app.requestQuit();
    expect(h.exit).toHaveBeenCalled();
    expect(h.app.exiting).toBe(true);
    expect(h.app.closePasses()).toBe(true);
  });

  // macOS: the wait ran out, but the system still works on that install.
  it("answers update_pending, and stops nothing, while the system still works on an install that was given up", async () => {
    const appUpdate = fakeAppUpdate();
    appUpdate.installPending.mockReturnValue(true);
    const h = await launched({ appUpdate });
    await expect(h.app.restartToUpdate()).resolves.toEqual({
      ok: false,
      code: "update_pending",
    });
    expect(appUpdate.install).not.toHaveBeenCalled();
    expect(appUpdate.stop).not.toHaveBeenCalled();
    expect(h.sessions[0].stopped.count).toBe(0);
    expect(h.app.quitState).toBe("none");
    expect(h.messageBox).not.toHaveBeenCalled();
    // Once it has answered, the same click goes on.
    appUpdate.installPending.mockReturnValue(false);
    await expect(h.app.restartToUpdate()).resolves.toEqual({ ok: true });
    expect(appUpdate.install).toHaveBeenCalledTimes(1);
  });

  // macOS: on a read-only volume (run from the dmg) or in a folder the
  // account cannot change, the system cannot put the new version in place.
  it("answers cannot_replace before anything stops where the app can't be replaced, and offers the download page", async () => {
    const appUpdate = fakeAppUpdate();
    const h = await launched({ appUpdate, canReplaceApp: () => false });
    await expect(h.app.restartToUpdate()).resolves.toEqual({
      ok: false,
      code: "cannot_replace",
    });
    expect(appUpdate.installable).not.toHaveBeenCalled();
    expect(appUpdate.install).not.toHaveBeenCalled();
    expect(appUpdate.stop).not.toHaveBeenCalled();
    expect(h.sessions[0].stopped.count).toBe(0);
    expect(h.app.quitState).toBe("none");
    expect(h.app.exiting).toBe(false);
    expect(h.messageBox).toHaveBeenCalledTimes(1);
    expect(h.messageBox).toHaveBeenCalledWith(CANNOT_REPLACE);
    // The box's first button (the harness answers 0).
    await vi.waitFor(() =>
      expect(h.deps.openExternal).toHaveBeenCalledWith(RELEASES_PAGE)
    );
    expect(RELEASES_PAGE).toBe(
      "https://github.com/EvoScientist/EvoScientist-WebUI/releases/latest"
    );
  });

  it("opens no page when that box is closed with OK", async () => {
    const appUpdate = fakeAppUpdate();
    const messageBox = vi.fn(async () => ({ response: 1 }));
    const h = await launched({
      appUpdate,
      canReplaceApp: () => false,
      messageBox,
    });
    await h.app.restartToUpdate();
    expect(messageBox).toHaveBeenCalledWith(CANNOT_REPLACE);
    await turn();
    expect(h.deps.openExternal).not.toHaveBeenCalled();
  });

  it("starts no download where the app can't be replaced", async () => {
    const appUpdate = {
      ...fakeAppUpdate(),
      state: { kind: "available", version: "0.4.3", failed: false } as const,
    };
    const h = await launched({ appUpdate, canReplaceApp: () => false });
    h.win.calls.length = 0;
    h.app.downloadUpdateFor(null, true);
    expect(appUpdate.download).not.toHaveBeenCalled();
    expect(h.messageBox).toHaveBeenCalledWith(CANNOT_REPLACE);
    // The status page disabled its button for the click and waits for the
    // offer: it comes again, as no change of state will bring it.
    expect(h.win.calls).toEqual(["update available download_update"]);
    // Where it can be replaced the download starts, without a box.
    const ok = { ...appUpdate, download: vi.fn() };
    const g = await launched({ appUpdate: ok, canReplaceApp: () => true });
    g.app.downloadUpdateFor(null, true);
    expect(ok.download).toHaveBeenCalledTimes(1);
    expect(g.messageBox).not.toHaveBeenCalled();
  });

  it("asks where the app can be replaced only for an offer it would download", async () => {
    const canReplaceApp = vi.fn(() => false);
    const appUpdate = fakeAppUpdate("none");
    const h = await launched({ appUpdate, canReplaceApp });
    h.app.downloadUpdateFor(null, true);
    expect(h.messageBox).not.toHaveBeenCalled();
    await expect(h.app.restartToUpdate()).resolves.toEqual({
      ok: false,
      code: "not_ready",
    });
    expect(h.messageBox).not.toHaveBeenCalled();
  });

  it("stops nothing when the downloaded installer cannot be opened", async () => {
    const appUpdate = fakeAppUpdate();
    appUpdate.installable.mockReturnValue(false);
    const h = await launched({ appUpdate, checkWork: async () => BUSY });
    await expect(h.app.restartToUpdate()).resolves.toEqual({
      ok: false,
      code: "not_ready",
    });
    expect(h.messageBox).not.toHaveBeenCalled();
    expect(h.sessions[0].stopped.count).toBe(0);
    expect(appUpdate.install).not.toHaveBeenCalled();
    expect(h.app.quitState).toBe("none");
  });

  it("an error before the stops cancels: the backend keeps running and Quit still works", async () => {
    const appUpdate = fakeAppUpdate();
    const h = await launched({ appUpdate, checkWork: async () => BUSY });
    h.messageBox.mockRejectedValueOnce(new Error("no window"));
    await expect(h.app.restartToUpdate()).resolves.toEqual({
      ok: false,
      code: "cancelled",
    });
    expect(h.app.quitState).toBe("none");
    expect(h.sessions[0].stopped.count).toBe(0);
    expect(appUpdate.install).not.toHaveBeenCalled();
    expect(
      h.log.lines.some((l) => l.includes("restart to update failed: no window"))
    ).toBe(true);
    h.messageBox.mockResolvedValue({ response: 0 });
    await h.app.requestQuit();
    expect(h.exit).toHaveBeenCalled();
  });

  it("an error after the stops starts the app again on the current version", async () => {
    const appUpdate = fakeAppUpdate();
    const h = await launched({ appUpdate });
    h.uis[0].ui.stop = async () => {
      throw new Error("record not written");
    };
    await expect(h.app.restartToUpdate()).resolves.toMatchObject({
      ok: false,
      code: "update_failed",
    });
    expect(appUpdate.install).not.toHaveBeenCalled();
    expect(h.app.exiting).toBe(false);
    expect(h.app.quitState).toBe("none");
    expect(h.sessions).toHaveLength(2);
  });

  it("a second launch during the memory wait cancels the update", async () => {
    let cancelledFn: () => boolean = () => false;
    const waiting = deferred<void>();
    const appUpdate = fakeAppUpdate();
    const h = await launched({
      appUpdate,
      waitForMemoryWorkers: async (_url, cancelled) => {
        cancelledFn = cancelled;
        waiting.resolve();
        while (!cancelledFn()) await settle();
        return "cancelled" as MemoryWaitResult;
      },
    });
    const restart = h.app.restartToUpdate();
    await waiting.promise;
    expect(h.app.quitState).toBe("waiting");
    h.app.secondInstance();
    await expect(restart).resolves.toEqual({ ok: false, code: "cancelled" });
    expect(h.sessions[0].stopped.count).toBe(0);
    expect(appUpdate.install).not.toHaveBeenCalled();
    expect(h.app.quitState).toBe("none");
  });

  it("after a confirmed question, asks again for work that started during the memory wait", async () => {
    let work: WorkCheck = BUSY;
    const appUpdate = fakeAppUpdate();
    const h = await launched({
      appUpdate,
      checkWork: async () => work,
      waitForMemoryWorkers: async () => {
        work = {
          ...BUSY,
          busyThreads: 3,
          threadIds: [...BUSY.threadIds, "t9"],
        };
        return "quiet";
      },
    });
    h.messageBox
      .mockResolvedValueOnce({ response: 0 })
      .mockResolvedValueOnce({ response: 1 });
    await expect(h.app.restartToUpdate()).resolves.toEqual({
      ok: false,
      code: "cancelled",
    });
    expect(h.messageBox).toHaveBeenCalledTimes(2);
    expect(appUpdate.install).not.toHaveBeenCalled();
    expect(h.sessions[0].stopped.count).toBe(0);
  });

  it("a launch during the stops of an update that does not install relaunches nothing later", async () => {
    const appUpdate = fakeAppUpdate();
    appUpdate.install.mockReturnValue(false);
    const h = await launched({ appUpdate });
    const stop = h.sessions[0].stop;
    h.sessions[0].stop = async () => (h.app.secondInstance(), stop());
    await expect(h.app.restartToUpdate()).resolves.toMatchObject({
      code: "update_failed",
    });
    await h.app.requestQuit();
    expect(h.exit).toHaveBeenCalledWith(false);
  });

  it("an installer's quit request during the stops of an update that does not install is answered at once", async () => {
    const appUpdate = fakeAppUpdate();
    appUpdate.install.mockReturnValue(false);
    const installQuitCancelled = vi.fn();
    const h = await launched({
      appUpdate,
      installQuitCancelled,
      checkWork: async () => BUSY,
    });
    const stop = h.sessions[0].stop;
    h.sessions[0].stop = async () => (h.app.secondInstance(true), stop());
    await expect(h.app.restartToUpdate()).resolves.toMatchObject({
      code: "update_failed",
    });
    // The app stays: the installer stops instead of waiting for it.
    expect(installQuitCancelled).toHaveBeenCalledOnce();
    // The user's own quit, cancelled, is no installer's.
    h.messageBox.mockResolvedValueOnce({ response: 1 });
    await h.app.requestQuit();
    expect(installQuitCancelled).toHaveBeenCalledOnce();
  });

  it("exits without the installer when the session ends during the stops", async () => {
    const appUpdate = fakeAppUpdate();
    const h = await launched({ appUpdate });
    const stop = h.sessions[0].stop;
    h.sessions[0].stop = async () => {
      h.app.endOfSession("session-end (logoff)");
      return stop();
    };
    await expect(h.app.restartToUpdate()).resolves.toEqual({
      ok: false,
      code: "busy",
    });
    expect(h.exit).toHaveBeenCalled();
    expect(appUpdate.install).not.toHaveBeenCalled();
  });
});

describe("app update on the pages (W04)", () => {
  const ready = {
    state: { kind: "ready", version: "0.4.3" } as const,
    start: vi.fn(),
    check: vi.fn(async () => {}),
    download: vi.fn(),
    installable: vi.fn(() => true),
    install: vi.fn(() => true),
    abandonInstall: vi.fn(),
    installPending: vi.fn(() => false),
    stop: vi.fn(),
  };
  const UI = "http://127.0.0.1:4718";

  it("sends each change to the page shown: the state for the WebUI, the offer for the status page", async () => {
    const h = await launched({ appUpdate: ready });
    h.app.updateChanged({ kind: "available", version: "0.4.3", failed: false });
    expect(h.win.calls.at(-1)).toBe("update available download_update");
    h.app.updateChanged({ kind: "none" });
    expect(h.win.calls.at(-1)).toBe("update none -");
  });

  it("answers the UI's origin and the status page, and nothing else", async () => {
    const h = await launched({ appUpdate: ready });
    expect(h.app.updateFor(UI, false)).toEqual(ready.state);
    expect(h.app.updateFor(null, true)).toEqual(ready.state);
    expect(h.app.updateFor("https://evil.example", false)).toEqual({
      kind: "none",
    });
    expect(h.app.updateOfferFor(true)).toMatchObject({
      action: "restart_to_update",
    });
    expect(h.app.updateOfferFor(false)).toBeNull();
    h.app.downloadUpdateFor("https://evil.example", false);
    expect(ready.download).not.toHaveBeenCalled();
    h.app.downloadUpdateFor(UI, false);
    expect(ready.download).toHaveBeenCalledTimes(1);
    await expect(
      h.app.restartToUpdateFor("https://evil.example", false)
    ).resolves.toEqual({ ok: false, code: "not_allowed" });
    expect(ready.install).not.toHaveBeenCalled();
  });

  it("offers no button on the status page while Restart to update runs, and the button again after Cancel", async () => {
    const h = await launched({ appUpdate: ready, checkWork: async () => BUSY });
    let during: unknown;
    let sent: string | undefined;
    let changed: string | undefined;
    h.messageBox.mockImplementationOnce(async () => {
      during = h.app.updateOfferFor(true);
      sent = h.win.calls.at(-1);
      h.app.updateChanged(ready.state);
      changed = h.win.calls.at(-1);
      return { response: 1 };
    });
    await expect(h.app.restartToUpdate()).resolves.toMatchObject({
      code: "cancelled",
    });
    expect(during).toMatchObject({ action: null });
    // A status page already open drops its button too, also on a change.
    expect(sent).toBe("update ready -");
    expect(changed).toBe("update ready -");
    expect(h.win.calls.at(-1)).toBe("update ready restart_to_update");
    expect(h.app.updateOfferFor(true)).toMatchObject({
      action: "restart_to_update",
    });
  });

  it("offers nothing where the app does not update itself", async () => {
    const h = await launched();
    expect(h.app.updateFor(UI, false)).toEqual({ kind: "none" });
    expect(h.app.updateOfferFor(true)).toBeNull();
    await expect(h.app.restartToUpdateFor(UI, false)).resolves.toEqual({
      ok: false,
      code: "not_ready",
    });
  });
});

describe("the installer asks the app to quit (D12)", () => {
  it("runs the normal quit, with its busy question", async () => {
    const installQuitCancelled = vi.fn();
    const h = await launched({
      checkWork: async () => BUSY,
      installQuitCancelled,
    });
    h.app.secondInstance(true);
    await vi.waitFor(() => expect(h.exit).toHaveBeenCalled());
    expect(h.messageBox).toHaveBeenCalledTimes(1);
    expect(h.sessions[0].stopped.count).toBe(1);
    expect(installQuitCancelled).not.toHaveBeenCalled();
  });

  it("on Cancel keeps running and leaves the marker for the installer, once", async () => {
    const installQuitCancelled = vi.fn();
    const h = await launched({
      checkWork: async () => BUSY,
      installQuitCancelled,
    });
    h.messageBox.mockResolvedValueOnce({ response: 1 });
    h.app.secondInstance(true);
    await vi.waitFor(() => expect(installQuitCancelled).toHaveBeenCalledOnce());
    expect(h.exit).not.toHaveBeenCalled();
    expect(h.sessions[0].stopped.count).toBe(0);
    // A later quit the user cancels is not the installer's.
    h.messageBox.mockResolvedValueOnce({ response: 1 });
    await h.app.requestQuit();
    expect(installQuitCancelled).toHaveBeenCalledOnce();
  });

  it("while a quit waits for the memory workers: neither cancels nor relaunches", async () => {
    const gate = deferred<void>();
    const h = await launched({
      waitForMemoryWorkers: async () => (await gate.promise, "quiet"),
    });
    const quit = h.app.requestQuit();
    await vi.waitFor(() => expect(h.app.quitState).toBe("waiting"));
    h.app.secondInstance(true);
    gate.resolve();
    await quit;
    expect(h.exit).toHaveBeenCalledWith(false);
    expect(h.sessions[0].stopped.count).toBe(1);
  });

  it("an ordinary second launch during that wait still cancels the quit, and the installer is told", async () => {
    const gate = deferred<void>();
    const installQuitCancelled = vi.fn();
    const h = await launched({
      installQuitCancelled,
      waitForMemoryWorkers: async () => (await gate.promise, "quiet"),
    });
    const quit = h.app.requestQuit();
    await vi.waitFor(() => expect(h.app.quitState).toBe("waiting"));
    h.app.secondInstance(true);
    h.app.secondInstance();
    gate.resolve();
    await quit;
    expect(h.exit).not.toHaveBeenCalled();
    expect(installQuitCancelled).toHaveBeenCalledOnce();
  });

  it("a launch while that quit stops does not start the old version again, in either order", async () => {
    const a = await launched();
    const stopA = a.sessions[0].stop;
    a.sessions[0].stop = async () => (a.app.secondInstance(), stopA());
    a.app.secondInstance(true);
    await vi.waitFor(() => expect(a.exit).toHaveBeenCalled());
    expect(a.exit).toHaveBeenCalledWith(false);

    const b = await launched();
    const stopB = b.sessions[0].stop;
    b.sessions[0].stop = async () => (
      b.app.secondInstance(), b.app.secondInstance(true), stopB()
    );
    await b.app.requestQuit();
    expect(b.exit).toHaveBeenCalledWith(false);
  });

  it("is ignored once the app exits for its own update", async () => {
    const installQuitCancelled = vi.fn();
    const h = await launched({
      installQuitCancelled,
      installWait: () => new Promise<void>(() => {}),
      appUpdate: {
        state: { kind: "ready", version: "0.4.3" },
        start: vi.fn(),
        check: vi.fn(async () => {}),
        download: vi.fn(),
        installable: vi.fn(() => true),
        install: vi.fn(() => true),
        abandonInstall: vi.fn(),
        installPending: vi.fn(() => false),
        stop: vi.fn(),
      },
    });
    await h.app.restartToUpdate();
    h.app.secondInstance(true);
    expect(h.app.quitState).toBe("stopping");
    expect(h.messageBox).not.toHaveBeenCalled();
  });
});

/** `EvoSci login chatgpt --json` stand-ins: each run waits for `finish`;
 *  cancel answers `cancelled`, as the core does. */
function fakeSignIn() {
  const runs: {
    onUrl: (url: string) => void;
    done: ReturnType<typeof deferred<SignInOutcome>>;
    cancel: ReturnType<typeof vi.fn>;
    closeStdinNow: ReturnType<typeof vi.fn>;
  }[] = [];
  const startSignIn = vi.fn(
    (_evosci: string, onUrl: (url: string) => void): SignInRun => {
      const done = deferred<SignInOutcome>();
      const r = {
        onUrl,
        done,
        cancel: vi.fn(async () =>
          done.resolve({
            ok: false,
            code: "cancelled",
            message: "ChatGPT sign-in was cancelled.",
          })
        ),
        closeStdinNow: vi.fn(),
      };
      runs.push(r);
      return {
        done: done.promise,
        cancel: r.cancel,
        closeStdinNow: r.closeStdinNow,
      };
    }
  );
  return {
    startSignIn,
    runs,
    url: (u: string) => runs[runs.length - 1].onUrl(u),
    finish: (o: SignInOutcome) => runs[runs.length - 1].done.resolve(o),
  };
}

const SIGN_IN_URL = "https://auth.openai.com/oauth/authorize?x=1";
const SIGN_IN_REQUIRED = {
  event: "error" as const,
  code: "sign_in_required",
  message:
    'ChatGPT sign-in required (openai_auth_mode is "oauth"). Sign in with EvoSci login chatgpt, or from Settings in the desktop app.',
  detail: { provider: "openai" },
};

describe("ChatGPT sign-in", () => {
  /** A launch that stops on `sign_in_required` until `signedIn` is set. */
  async function signInError(over: Partial<AppDeps> = {}) {
    const fake = fakeSignIn();
    const state = { signedIn: false };
    const deploys: DeploySession[] = [];
    const h = harness({
      startSignIn: fake.startSignIn,
      startDeploy: () => {
        const s = fakeSession();
        deploys.push(s);
        if (!state.signedIn)
          s.outcome = Promise.resolve({
            kind: "error",
            error: SIGN_IN_REQUIRED,
          });
        return s;
      },
      ...over,
    });
    await h.app.launch();
    expect(h.app.screen).toMatchObject({
      kind: "error",
      code: "sign_in_required",
      title: "Sign in to ChatGPT",
    });
    return { ...h, fake, state, deploys };
  }
  const linesOf = (h: { app: { screen: unknown } }) =>
    (h.app.screen as { lines: string[] }).lines;

  it("shows progress, then the waiting screen at the url, opens it, and launches again on success", async () => {
    const h = await signInError();
    const acting = h.app.act("sign_in", undefined);
    await settle();
    expect(h.app.screen).toMatchObject({
      kind: "progress",
      title: "Signing in to ChatGPT",
    });
    h.fake.url(SIGN_IN_URL);
    expect(h.app.screen).toMatchObject({
      kind: "waiting",
      title: "Finish signing in in your browser",
    });
    expect(h.deps.openExternal).toHaveBeenCalledWith(SIGN_IN_URL);
    h.state.signedIn = true;
    h.fake.finish({ ok: true, plan: "plus" });
    await acting;
    expect(h.fake.startSignIn).toHaveBeenCalledWith(
      "C:\\bin\\EvoSci.exe",
      expect.any(Function)
    );
    expect(h.deploys).toHaveLength(2);
    expect(h.win.calls.at(-1)).toBe("load http://127.0.0.1:4718/");
  });

  it("port_in_use returns to the error screen with its line, without a browser", async () => {
    const h = await signInError();
    const acting = h.app.act("sign_in", undefined);
    await settle();
    h.fake.finish({
      ok: false,
      code: "port_in_use",
      message: "Port 1455 is in use.",
    });
    await acting;
    expect(h.app.screen).toMatchObject({
      kind: "error",
      code: "sign_in_required",
    });
    expect(linesOf(h).at(-1)).toBe(
      "The sign-in needs port 1455, and another program uses it (another ChatGPT or Codex sign-in, for example). Close it, then sign in again."
    );
    expect(h.deps.openExternal).not.toHaveBeenCalled();
    expect(h.deploys).toHaveLength(1);
  });

  it("a failure line replaces the one from an earlier attempt", async () => {
    const h = await signInError();
    const before = linesOf(h).length;
    for (const code of ["timed_out", "sign_in_failed"]) {
      const acting = h.app.act("sign_in", undefined);
      await settle();
      h.fake.finish({ ok: false, code, message: "m" });
      await acting;
    }
    expect(linesOf(h)).toHaveLength(before + 1);
    expect(linesOf(h).at(-1)).toBe("The sign-in did not finish: m");
  });

  it("offers Cancel before the link arrives", async () => {
    const h = await signInError();
    const before = linesOf(h);
    const acting = h.app.act("sign_in", undefined);
    await settle();
    expect(h.app.screen).toMatchObject({
      kind: "progress",
      title: "Signing in to ChatGPT",
      actions: ["cancel_sign_in"],
    });
    await h.app.act("cancel_sign_in", undefined);
    expect(h.fake.runs[0].cancel).toHaveBeenCalledTimes(1);
    await acting;
    expect(h.app.screen).toMatchObject({
      kind: "error",
      code: "sign_in_required",
    });
    expect(linesOf(h)).toEqual(before);
  });

  it("a cancel returns to the error screen without a line", async () => {
    const h = await signInError();
    const before = linesOf(h);
    const acting = h.app.act("sign_in", undefined);
    await settle();
    h.fake.url(SIGN_IN_URL);
    await h.app.act("cancel_sign_in", undefined);
    expect(h.fake.runs[0].cancel).toHaveBeenCalledTimes(1);
    await acting;
    expect(h.app.screen).toMatchObject({
      kind: "error",
      code: "sign_in_required",
    });
    expect(linesOf(h)).toEqual(before);
  });

  it("open_sign_in_page and copy_sign_in_link use the running sign-in's url", async () => {
    const h = await signInError();
    const acting = h.app.act("sign_in", undefined);
    await settle();
    await h.app.act("open_sign_in_page", undefined);
    await h.app.act("copy_sign_in_link", undefined);
    expect(h.deps.openExternal).not.toHaveBeenCalled();
    expect(h.deps.copyText).not.toHaveBeenCalled();
    h.fake.url(SIGN_IN_URL);
    await h.app.act("open_sign_in_page", undefined);
    await h.app.act("copy_sign_in_link", undefined);
    expect(h.deps.openExternal).toHaveBeenCalledTimes(2);
    expect(h.deps.copyText).toHaveBeenCalledWith(SIGN_IN_URL);
    h.fake.finish({ ok: false, code: "cancelled", message: "" });
    await acting;
  });

  it("use_api_key saves openai_auth_mode=api_key, then launches", async () => {
    const calls: string[][] = [];
    const h = await signInError({
      runCollect: async (_f, args) => {
        calls.push(args);
        return args[0] === "--version" ? ok([VERSION_LINE]) : ok([]);
      },
    });
    await h.app.act("use_api_key", undefined);
    expect(calls).toContainEqual([
      "config",
      "set",
      "openai_auth_mode",
      "api_key",
    ]);
    expect(h.deploys).toHaveLength(2);
  });

  it("a failed save of the mode adds its output and launches nothing", async () => {
    const h = await signInError({
      runCollect: async (_f, args) =>
        args[0] === "config"
          ? ok(["locked"], 1)
          : args[0] === "--version"
          ? ok([VERSION_LINE])
          : ok([]),
    });
    await h.app.act("use_api_key", undefined);
    expect(linesOf(h).at(-1)).toBe("Could not save openai_auth_mode: locked");
    expect(h.deploys).toHaveLength(1);
  });

  it("offers no API key when the environment sets the mode", async () => {
    const h = await signInError({
      env: { EVOSCIENTIST_OPENAI_AUTH_MODE: "oauth" },
    });
    expect((h.app.screen as { actions: string[] }).actions).toEqual([
      "sign_in",
      "retry",
      "copy_command",
    ]);
  });

  it("a quit cancels the sign-in; its answer shows nothing and launches nothing", async () => {
    const h = await signInError();
    const acting = h.app.act("sign_in", undefined);
    await settle();
    h.fake.url(SIGN_IN_URL);
    await h.app.requestQuit();
    expect(h.fake.runs[0].cancel).toHaveBeenCalled();
    expect(h.exit).toHaveBeenCalledWith(false);
    await acting;
    expect(h.deploys).toHaveLength(1);
  });

  it("a quit waits for the login to stop before the app exits", async () => {
    const stopped = deferred<void>();
    const fake = fakeSignIn();
    const startSignIn = vi.fn((evosci: string, onUrl: (u: string) => void) => {
      const r = fake.startSignIn(evosci, onUrl);
      // A login that takes its time to end.
      return { ...r, cancel: vi.fn(() => stopped.promise) };
    });
    const h = await signInError({ startSignIn });
    void h.app.act("sign_in", undefined);
    await settle();
    fake.url(SIGN_IN_URL);
    const quitting = h.app.requestQuit();
    await settle();
    expect(h.exit).not.toHaveBeenCalled();
    stopped.resolve();
    await quitting;
    expect(h.exit).toHaveBeenCalledWith(false);
  });

  it("the end of the session closes the login's stdin", async () => {
    const h = await signInError();
    void h.app.act("sign_in", undefined);
    await settle();
    h.app.endOfSession("session-end");
    expect(h.fake.runs[0].closeStdinNow).toHaveBeenCalled();
  });
});

describe("ChatGPT from the page", () => {
  const UI = "http://127.0.0.1:4718";

  it("answers only the UI's own origin", async () => {
    const fake = fakeSignIn();
    const h = await launched({ startSignIn: fake.startSignIn });
    expect(await h.app.chatgptSignInFor("http://evil.example")).toEqual({
      ok: false,
      code: "not_allowed",
      message: "",
    });
    expect(await h.app.chatgptSignOutFor(null)).toEqual({
      ok: false,
      code: "not_allowed",
      message: "",
    });
    h.app.cancelChatgptSignInFor("http://evil.example");
    expect(fake.startSignIn).not.toHaveBeenCalled();
    expect(h.deps.signOut).not.toHaveBeenCalled();
  });

  it("a sign-in from the page opens the browser and never changes the window", async () => {
    const fake = fakeSignIn();
    const h = await launched({ startSignIn: fake.startSignIn });
    const calls = [...h.win.calls];
    const result = h.app.chatgptSignInFor(UI);
    fake.url(SIGN_IN_URL);
    expect(h.deps.openExternal).toHaveBeenCalledWith(SIGN_IN_URL);
    fake.finish({ ok: true, plan: "plus" });
    expect(await result).toEqual({ ok: true, plan: "plus" });
    expect(h.win.calls).toEqual(calls);
  });

  it("a second sign-in joins the running one and opens its page again", async () => {
    const fake = fakeSignIn();
    const h = await launched({ startSignIn: fake.startSignIn });
    const first = h.app.chatgptSignInFor(UI);
    fake.url(SIGN_IN_URL);
    const second = h.app.chatgptSignInFor(UI);
    expect(fake.startSignIn).toHaveBeenCalledTimes(1);
    expect(h.deps.openExternal).toHaveBeenNthCalledWith(2, SIGN_IN_URL);
    fake.finish({ ok: true, plan: "plus" });
    expect(await first).toEqual({ ok: true, plan: "plus" });
    expect(await second).toEqual({ ok: true, plan: "plus" });
    // Done: the next one starts a new run.
    void h.app.chatgptSignInFor(UI);
    expect(fake.startSignIn).toHaveBeenCalledTimes(2);
  });

  it("tells the page whether a sign-in runs, for the UI's origin only", async () => {
    const fake = fakeSignIn();
    const h = await launched({ startSignIn: fake.startSignIn });
    expect(h.app.chatgptRunningFor(UI)).toBe(false);
    const result = h.app.chatgptSignInFor(UI);
    expect(h.app.chatgptRunningFor(UI)).toBe(true);
    expect(h.app.chatgptRunningFor("http://evil.example")).toBe(false);
    expect(h.app.chatgptRunningFor(null)).toBe(false);
    fake.finish({ ok: true, plan: "plus" });
    await result;
    expect(h.app.chatgptRunningFor(UI)).toBe(false);
  });

  it("a page that waits gets the running sign-in's answer and opens nothing", async () => {
    const fake = fakeSignIn();
    const h = await launched({ startSignIn: fake.startSignIn });
    expect(await h.app.waitChatgptSignInFor(UI)).toBeNull();
    const first = h.app.chatgptSignInFor(UI);
    fake.url(SIGN_IN_URL);
    const waited = h.app.waitChatgptSignInFor(UI);
    expect(await h.app.waitChatgptSignInFor("http://evil.example")).toBeNull();
    expect(await h.app.waitChatgptSignInFor(null)).toBeNull();
    expect(fake.startSignIn).toHaveBeenCalledTimes(1);
    expect(h.deps.openExternal).toHaveBeenCalledTimes(1);
    const failed = { ok: false as const, code: "port_in_use", message: "" };
    fake.finish(failed);
    expect(await waited).toEqual(failed);
    expect(await first).toEqual(failed);
    expect(await h.app.waitChatgptSignInFor(UI)).toBeNull();
  });

  it("a waiting page hears a cancel from another page", async () => {
    const fake = fakeSignIn();
    const h = await launched({ startSignIn: fake.startSignIn });
    void h.app.chatgptSignInFor(UI);
    const waited = h.app.waitChatgptSignInFor(UI);
    h.app.cancelChatgptSignInFor(UI);
    expect(await waited).toMatchObject({ ok: false, code: "cancelled" });
    expect(h.app.chatgptRunningFor(UI)).toBe(false);
  });

  /** Deploys that answer in this order: ready, or sign_in_required. */
  function deploysOf(kinds: ("ready" | "sign_in")[]) {
    let i = 0;
    const deploys: DeploySession[] = [];
    return {
      deploys,
      startDeploy: () => {
        const s = fakeSession();
        if (kinds[Math.min(i++, kinds.length - 1)] === "sign_in")
          s.outcome = Promise.resolve({
            kind: "error",
            error: SIGN_IN_REQUIRED,
          });
        deploys.push(s);
        return s;
      },
    };
  }

  it("a page sign-in that succeeds on the sign-in error screen launches again", async () => {
    const fake = fakeSignIn();
    const d = deploysOf(["ready", "sign_in", "ready"]);
    const h = await launched({
      startSignIn: fake.startSignIn,
      startDeploy: d.startDeploy,
    });
    const page = h.app.chatgptSignInFor(UI);
    fake.url(SIGN_IN_URL);
    // Restart now before the browser part is done.
    await h.app.restartFor(UI);
    expect(h.app.screen).toMatchObject({
      kind: "error",
      code: "sign_in_required",
    });
    fake.finish({ ok: true, plan: "plus" });
    expect(await page).toEqual({ ok: true, plan: "plus" });
    await vi.waitFor(() => expect(d.deploys).toHaveLength(3));
    await settle();
    expect(h.app.screen.kind).not.toBe("error");
  });

  it("the sign-in error screen joins a page sign-in and launches once", async () => {
    const fake = fakeSignIn();
    const d = deploysOf(["ready", "sign_in", "ready"]);
    const h = await launched({
      startSignIn: fake.startSignIn,
      startDeploy: d.startDeploy,
    });
    const page = h.app.chatgptSignInFor(UI);
    fake.url(SIGN_IN_URL);
    await h.app.restartFor(UI);
    const acting = h.app.act("sign_in", undefined);
    await settle();
    expect(h.app.screen).toMatchObject({ kind: "waiting" });
    expect(fake.startSignIn).toHaveBeenCalledTimes(1);
    fake.finish({ ok: true, plan: "plus" });
    await acting;
    expect(await page).toEqual({ ok: true, plan: "plus" });
    await settle();
    expect(d.deploys).toHaveLength(3);
  });

  it("the page's Cancel cancels the running sign-in", async () => {
    const fake = fakeSignIn();
    const h = await launched({ startSignIn: fake.startSignIn });
    const result = h.app.chatgptSignInFor(UI);
    h.app.cancelChatgptSignInFor(UI);
    expect(fake.runs[0].cancel).toHaveBeenCalledTimes(1);
    expect(await result).toMatchObject({ ok: false, code: "cancelled" });
  });

  it("sign-out asks first; Cancel keeps the token", async () => {
    const messageBox = vi.fn(async () => ({ response: 1 }));
    const h = await launched({ checkWork: async () => BUSY, messageBox });
    expect(await h.app.chatgptSignOutFor(UI)).toEqual({
      ok: false,
      code: "cancelled",
      message: "",
    });
    expect(messageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Work is still running.",
        buttons: ["Sign out", "Cancel"],
      })
    );
    expect(h.deps.signOut).not.toHaveBeenCalled();
  });

  it("sign-out runs logout once confirmed, or at once when nothing runs", async () => {
    const h = await launched();
    expect(await h.app.chatgptSignOutFor(UI)).toEqual({ ok: true });
    expect(h.deps.signOut).toHaveBeenCalledWith("C:\\bin\\EvoSci.exe");
    expect(h.messageBox).not.toHaveBeenCalled();
  });

  it("sign-out is busy while a sign-in or another sign-out runs", async () => {
    const fake = fakeSignIn();
    const out = deferred<{ ok: true }>();
    const h = await launched({
      startSignIn: fake.startSignIn,
      signOut: vi.fn(() => out.promise),
    });
    const signingIn = h.app.chatgptSignInFor(UI);
    expect(await h.app.chatgptSignOutFor(UI)).toMatchObject({
      ok: false,
      code: "busy",
    });
    fake.finish({ ok: true, plan: null });
    await signingIn;
    const first = h.app.chatgptSignOutFor(UI);
    expect(await h.app.chatgptSignOutFor(UI)).toMatchObject({
      ok: false,
      code: "busy",
    });
    out.resolve({ ok: true });
    expect(await first).toEqual({ ok: true });
  });

  it("a sign-in while the sign-out question is open is busy", async () => {
    const fake = fakeSignIn();
    const answer = deferred<{ response: number }>();
    const h = await launched({
      startSignIn: fake.startSignIn,
      checkWork: async () => BUSY,
      messageBox: vi.fn(() => answer.promise),
    });
    const out = h.app.chatgptSignOutFor(UI);
    await settle();
    expect(await h.app.chatgptSignInFor(UI)).toMatchObject({
      ok: false,
      code: "busy",
    });
    expect(fake.startSignIn).not.toHaveBeenCalled();
    answer.resolve({ response: 0 });
    expect(await out).toEqual({ ok: true });
  });

  it("is busy during a quit", async () => {
    const fake = fakeSignIn();
    const gate = deferred<{ response: number }>();
    const h = await launched({
      startSignIn: fake.startSignIn,
      checkWork: async () => BUSY,
      messageBox: vi.fn(() => gate.promise),
    });
    void h.app.requestQuit();
    await settle();
    expect(await h.app.chatgptSignInFor(UI)).toMatchObject({
      ok: false,
      code: "busy",
    });
    expect(await h.app.chatgptSignOutFor(UI)).toMatchObject({
      ok: false,
      code: "busy",
    });
    expect(fake.startSignIn).not.toHaveBeenCalled();
    gate.resolve({ response: 1 });
  });
});
