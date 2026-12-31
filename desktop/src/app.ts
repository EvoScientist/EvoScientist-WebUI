// The desktop app's controller: the state and the flows of the main process
// (launch with install, repair and setup, the UI server, restart backend,
// quit, the end of the session, the status page's actions), with Electron and the processes behind injected
// dependencies so they can be tested without either. main.ts builds the
// dependencies and wires Electron's events to the methods here.
import type { MessageBoxOptions } from "electron";
import { dirname, isAbsolute, join, sep } from "node:path";
import {
  boot,
  defaultFolder,
  type BootError,
  type BootOptions,
  type BootState,
  type Manifest,
} from "./boot";
import type { SignInOutcome, SignInRun, SignOutOutcome } from "./chatgpt";
import {
  confirmation,
  workStartedSince,
  type MemoryWaitResult,
  type StopPurpose,
  type WorkCheck,
} from "./closeCheck";
import { FATAL_CODES, type CrashInfo } from "./crash";
import type { DeploySession } from "./deploy";
import type { InstallRun } from "./install";
import type { UiRecord } from "./leftover";
import { detailLogFile, type DeployReady, type VersionInfo } from "./lines";
import type { Located } from "./locate";
import type { Lookup } from "./release";
import {
  BACKEND_LOG,
  DEFAULT_BACKEND_PORT,
  expandWorkdir,
  folderKey,
  runtimeDir,
  withReadyFolders,
  type Env,
  type Folders,
  type StartConfig,
} from "./paths";
import type { Collected, Logger } from "./proc";
import { SessionEnd } from "./sessionEnd";
import type { SetupRun, Stage } from "./setup";
import {
  errorScreen,
  installScreen,
  mirrorQuestion,
  progressScreen,
  separateInstallQuestion,
  setupScreen,
  signInFailureLine,
  signInWaitingScreen,
  updateQuestion,
  updateOffer,
  updateScreen,
  type ActionId,
  type UpdateOffer,
  type ErrorScreen,
  type Screen,
} from "./screens";
import { uiServerExec, type UiServer } from "./uiServer";
import type { AppUpdate, UpdateState } from "./appUpdate";
import type { UpdateRun, UpdateView } from "./update";

/** How long the UI server gets to answer `/` after it starts. */
export const UI_START_MS = 60_000;
/** The install script's lines and setup's stages reach the status page at
 *  most this often. */
export const SCREEN_INTERVAL_MS = 100;

/** The log files as the controller uses them (FileLog). */
export interface AppLog extends Logger {
  readonly path: string;
  readonly folder: string;
  moveTo(dir: string): void;
  close(): void;
}

/** The main window, as far as the controller drives it. */
export interface AppWindow {
  /** Loads the static status page, which then asks for the screen. */
  loadStatusPage(): Promise<void>;
  /** Sends a screen to the status page that is already loaded. */
  sendScreen(s: Screen): void;
  loadUrl(url: string): Promise<void>;
  /** The page the window shows or is loading. */
  currentUrl(): string;
  /** Restores, shows and focuses the window (a second launch). */
  bringToFront(): void;
  focus(): void;
  /** Hides the app's own window, with its page left as it is (closing the
   *  window on macOS). */
  hide(): void;
  /** Hides every visible window of the app, the ones the UI opened too, and
   *  returns a function that shows them again. */
  hideAll(): () => void;
  /** Sends the app update's state to the page shown: the WebUI's
   *  bridge reads `state`, the status page `offer`. */
  sendUpdate(state: UpdateState, offer: UpdateOffer | null): void;
}

export interface AppDeps {
  appVersion: string;
  platform: NodeJS.Platform;
  /** The app's own environment (`process.env`). */
  env: Env;
  manifest: Manifest;
  /** The fixed UI port from package.json. */
  uiPort: number;
  folders: Folders;
  /** The environment of every `EvoSci` child (folderEnv). */
  childEnv: NodeJS.ProcessEnv;
  /** Where `langgraph_dev.log` may be before `ready` names it, newest first
   *  (runtimeDirs). */
  runtimeDirs: string[];
  /** The bundled WebUI's `server.js` and the entry script that runs it. */
  uiServerJs: string;
  uiEntry: string;
  /** Electron's binary. It runs the UI server as Node, on macOS through the
   *  app's helper (`uiServerExec`). */
  execPath: string;
  /** The bundled WebUI's version, read again for each crash report: when the
   *  bundle cannot be read (a missing server.js), the manifest's uiVersion has
   *  fallen back to the app's version. */
  bundledUiVersion(): string | null;
  log: AppLog;
  uiLog: AppLog;

  // Electron
  messageBox(opts: MessageBoxOptions): Promise<{ response: number }>;
  /** A native folder dialog, opened at `defaultPath` (absolute, native)
   *  when given; null when cancelled. */
  chooseFolder(title: string, defaultPath?: string): Promise<string | null>;
  openPath(path: string): void;
  /** Opens a web page in the user's browser. */
  openExternal(url: string): void;
  showItemInFolder(path: string): void;
  copyText(text: string): void;
  documentsDir(): string;
  /** Ends the process, after a relaunch when asked. */
  exit(relaunch: boolean): void;

  // Files
  fileExists(path: string): boolean;
  /** `path` is an existing folder. */
  isFolder(path: string): boolean;
  ensureDir(path: string): void;
  recordEvoSci(found: Located): void;
  readUiRecord(): UiRecord | null;
  writeUiRecord(record: UiRecord | null): void;
  writeCrashReport(dir: string, info: CrashInfo): string | null;
  readStartConfig(): StartConfig;
  /** The `id` of the last `ready.sandbox_notice` shown (userData); null
   *  when none was, or the file cannot be read. */
  shownSandboxNotice(): string | null;
  /** Keeps `id` as the last notice shown; a failed write is logged, and the
   *  notice shows again at the next start. */
  keepSandboxNotice(id: string): void;

  // Processes
  locateEvoSci(): Promise<Located | null>;
  runCollect(
    file: string,
    args: string[],
    cwd: string,
    timeoutMs: number
  ): Promise<Collected>;
  startDeploy(evosci: string, workspace: string): DeploySession;
  pickUiPort(preferred: number): Promise<{ port: number; fallback: boolean }>;
  startUiServer(opts: {
    execPath: string;
    entryScript: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    port: number;
    log: Logger;
  }): UiServer;
  uiServerEnv(target: {
    uiPort: number;
    backendUrl: string;
    dataDir: string;
    configDir: string;
    serverJs: string;
  }): NodeJS.ProcessEnv;
  stopLeftoverUi(record: UiRecord | null): Promise<unknown>;
  processStartTime(pid: number): Promise<string | null>;

  // The backend
  checkWork(url: string): Promise<WorkCheck>;
  waitForMemoryWorkers(
    url: string,
    cancelled: () => boolean
  ): Promise<MemoryWaitResult>;

  // Install, repair and setup
  keptMirror(): boolean | null;
  keepMirror(cn: boolean): void;
  windowsArm64(): Promise<boolean>;
  updateLockHeld(): boolean;
  backupConfig(): string | null;
  runInstall(cn: boolean, onLine: (line: string) => void): InstallRun;
  runSetup(
    evosci: string,
    cn: boolean,
    stages: Stage[],
    onUpdate: (stages: Stage[]) => void
  ): SetupRun;
  readSetupRecord(): string | null;
  writeSetupRecord(coreVersion: string | null): void;
  pause?(ms: number): Promise<void>;

  // Core updates
  /** The newest core release inside the range (Electron's `net.fetch`). */
  lookupRelease(cn: boolean): Promise<Lookup>;
  runUpdate(
    evosci: string,
    version: string,
    stages: Stage[],
    onUpdate: (view: UpdateView) => void
  ): UpdateRun;
  /** Whether a backend answers `/ok` with 200 on this loopback port. */
  backendAnswers(port: number): Promise<boolean>;
  uvToolEnvExists(): Promise<boolean | null>;

  // ChatGPT sign-in
  /** `EvoSci login chatgpt --json` (chatgpt.ts `startSignIn`). */
  startSignIn(evosci: string, onUrl: (url: string) => void): SignInRun;
  /** `EvoSci logout chatgpt --json` (chatgpt.ts `signOut`). */
  signOut(evosci: string): Promise<SignOutOutcome>;

  sessionEnd?: SessionEnd;

  // App updates: null where the app does not update itself (not
  // packaged, or on Linux).
  appUpdate?: AppUpdate | null;
  /** macOS: whether the system can put a new version in the app's place
   *  (appUpdate.ts `canReplaceApp`). Absent elsewhere. */
  canReplaceApp?(): boolean;
  /** Resolves when the installer had its time to end the app; default 15 s. */
  installWait?(): Promise<void>;
  /** The user cancelled a quit the installer asked for: leaves the
   *  marker the installer waits for (installer/check-app-running.nsh). */
  installQuitCancelled?(): void;
}

/** The argument the installer starts the app with to ask a running app to
 *  quit before it replaces files (installer/check-app-running.nsh). */
export const QUIT_FOR_INSTALL = "--quit-for-install";
/** The file in userData that tells the installer the quit was cancelled. */
export const QUIT_FOR_INSTALL_CANCELLED = "quit-for-install-cancelled";
/** Where the newest release's files are, for an app that cannot update
 *  itself. */
export const RELEASES_PAGE =
  "https://github.com/EvoScientist/EvoScientist-WebUI/releases/latest";

export type QuitState = "none" | "checking" | "waiting" | "stopping";

/** What the bridge's `restartBackend()` answers the page
 *  (`src/lib/desktop.ts`): `not_owned` for a reused backend, `cancelled` when
 *  the user cancelled a busy check, `busy` while a launch, a restart from the
 *  menu, a screen action or a quit runs or when a quit or the end of the
 *  session starts during the restart, else the code of the error screen the
 *  restart showed (`internal_error` for an exception, `ui_server_exited` when
 *  only the UI server failed). */
export type RestartResult = { ok: true } | { ok: false; code: string };

/** Launch phases that a restart from the page keeps off the window: the page
 *  stays until the backend is back or something needs the status page. */
const QUIET_PHASES: ReadonlySet<BootState["phase"]> = new Set([
  "checking_core",
  "preparing_node",
  "starting_backend",
]);

export interface App {
  attachWindow(w: AppWindow): void;
  /** Shows the first screen and starts the launch. With `loginPath` (the
   *  login shell's PATH, being read: the packaged macOS app) the launch
   *  waits for it, the screen says so meanwhile, and the PATH it gives
   *  replaces the app's own and its children's, which the launch needs to
   *  find and run EvoSci. Null (no shell answered) keeps the PATH; a failure
   *  is only logged. */
  start(loginPath?: Promise<string | null>): void;
  launch(): Promise<void>;
  restartBackend(): Promise<void>;
  /** The bridge's restart, for the WebUI's settings page. */
  restartFromPage(): Promise<RestartResult>;
  /** "Restart to update": busy checks and stops as at quit, then the
   *  installer of the downloaded update. `not_ready` without one (or when
   *  its file cannot be opened), `busy` while a launch, restart, install,
   *  setup, core update or quit runs or when the session ends meanwhile,
   *  `update_pending` while the system still works on an install that was
   *  given up (macOS), `cannot_replace` where the app cannot be replaced (macOS: nothing
   *  stops, a box offers the download page), `cancelled` on Cancel,
   *  `update_failed` when the app started again on the current version. On
   *  success the app ends. */
  restartToUpdate(): Promise<RestartResult>;
  /** The app update's state changed: tells the page shown. */
  updateChanged(state: UpdateState): void;
  /** The app update for the WebUI page from `senderOrigin` or the status
   *  page (`statusPage`); any other page gets nothing and starts nothing
   *  (`not_allowed`). */
  updateFor(senderOrigin: string | null, statusPage: boolean): UpdateState;
  updateOfferFor(statusPage: boolean): UpdateOffer | null;
  downloadUpdateFor(senderOrigin: string | null, statusPage: boolean): void;
  restartToUpdateFor(
    senderOrigin: string | null,
    statusPage: boolean
  ): Promise<RestartResult>;
  requestQuit(): Promise<void>;
  act(id: ActionId, arg: unknown): Promise<void>;
  /** The renderer or the preload is broken: a native dialog instead. */
  nativeError(code: string, message: string): Promise<void>;
  crashReport(code: string, message: string, detail?: unknown): string | null;
  /** A second launch; `forInstall` when the installer asks the app to quit
   *  (`--quit-for-install`). */
  secondInstance(forInstall?: boolean): void;
  /** Whether a window's close goes through, or is the user's and handled by
   *  `closeWindow`. It goes through once the app exits. One exception, on
   *  macOS: while the app waits for the system to take an update, only the
   *  quit itself (`quitBegan`) closes the window. The system needs seconds
   *  for its check, and a window the user closed meanwhile would be gone
   *  when the update is refused and the app comes back. */
  closePasses(): boolean;
  /** macOS: a quit has begun while the app exits: the updater's (it closes
   *  the windows first, then quits) or the user's Quit. The closes that
   *  follow are the quit's, and nothing brings the app back any more. A
   *  quit for an update that has not ended the app 15 s after it began ends
   *  with the app's own exit.
   *  Ignored while the app runs, and on Windows: there electron-updater
   *  begins the quit right after it started the installer, on every
   *  install, and the 15 s wait is for a quit that does not end the app. */
  quitBegan(): void;
  /** The user closes the app's window. On macOS the window only hides: the
   *  app stays in the Dock with its backend and its page, as Mac apps do.
   *  Elsewhere closing the window quits the app (`requestQuit`). */
  closeWindow(): void;
  /** The app's window was shown for the first time. */
  windowShown(): void;
  /** macOS: a click on the Dock icon, or the app opened again. Handled as a
   *  second launch, so it shows the same window and cancels a quit that
   *  waits for the memory workers. Ignored until the window was first
   *  shown: macOS can send it while the app starts. */
  activate(): void;
  querySessionEnd(reasons: string[]): void;
  endOfSession(why: string): void;
  /** The current screen, for `status:get`. */
  readonly screen: Screen;
  /** The UI's origin while a UI server runs. */
  uiOrigin(): string | null;
  /** The backend URL for the preload of a page from `senderOrigin`. */
  backendUrlFor(senderOrigin: string | null): string | null;
  /** The bridge's `defaultFolder` for a page from `senderOrigin`: null for
   *  another origin, or when the Documents folder cannot be resolved. */
  defaultFolderFor(senderOrigin: string | null): string | null;
  /** The bridge's `projectFolders` for a page from `senderOrigin`, in the
   *  core's key form: the default folder and the folder of the page shown,
   *  each null when unknown. Null for another origin. */
  projectFoldersFor(senderOrigin: string | null): ProjectFolders | null;
  /** The bridge's `pickFolder()`: a folder dialog opened at `defaultPath`,
   *  else at the default folder. Null for another origin, an argument that is
   *  not a string, a cancel, or while another dialog from the page is open. */
  pickFolderFor(
    senderOrigin: string | null,
    defaultPath: unknown
  ): Promise<string | null>;
  /** The bridge's `restartBackend()` for a page from `senderOrigin`; another
   *  origin gets `not_allowed` and restarts nothing. */
  restartFor(senderOrigin: string | null): Promise<RestartResult>;
  /** The bridge's ChatGPT sign-in for a page from `senderOrigin`: starts it,
   *  or joins the one that runs (its page opens again), and resolves with
   *  its end. `not_allowed` for another origin, `busy` during a quit. */
  chatgptSignInFor(senderOrigin: string | null): Promise<SignInOutcome>;
  cancelChatgptSignInFor(senderOrigin: string | null): void;
  /** Whether a ChatGPT sign-in runs, for a page from `senderOrigin`
   *  (false for another origin): a page that comes back during one shows
   *  it. */
  chatgptRunningFor(senderOrigin: string | null): boolean;
  /** The end of the sign-in that runs, or null at once when none does (and
   *  for another origin). Opens nothing, unlike a joining
   *  `chatgptSignInFor`. */
  waitChatgptSignInFor(
    senderOrigin: string | null
  ): Promise<SignInOutcome | null>;
  /** The bridge's sign-out: the work check first (Cancel answers
   *  `cancelled` and keeps the token), then `EvoSci logout chatgpt`.
   *  `not_allowed` for another origin; `busy` during a quit, a sign-in or
   *  another sign-out. */
  chatgptSignOutFor(senderOrigin: string | null): Promise<SignOutOutcome>;
  /** True once the app exits: close and quit events go through. */
  readonly exiting: boolean;
  readonly quitState: QuitState;
}

/** The ChatGPT sign-in that runs: its link once the core sent it, and
 *  whether the status page follows it (the sign-in from the error screen). */
interface SignInState {
  run: SignInRun;
  url: string | null;
  done: Promise<SignInOutcome>;
  onScreen: boolean;
}

export interface ProjectFolders {
  default: string | null;
  launch: string | null;
}

const INSTALL_WAIT_MS = 15_000;
const defaultInstallWait = () =>
  new Promise<void>((r) => setTimeout(r, INSTALL_WAIT_MS).unref?.());

/** Builds the controller; main.ts attaches the window and calls `start()`. */
export function createApp(deps: AppDeps): App {
  const { log, uiLog, folders } = deps;
  const sessionEnd = deps.sessionEnd ?? new SessionEnd();

  let win: AppWindow | null = null;
  let windowWasShown = false;
  let screen: Screen = progressScreen({ phase: "checking_core" });
  let onStatusPage = false;
  let evosci: string | null = null;
  /** For crash reports: the core of the last version check (boot's
   *  coreFound), none from the start of a boot until its check answers and
   *  while an install or an update may replace the core. Until the next boot
   *  starts (a restart's question, wait and stop included), it keeps what the
   *  last boot left. */
  let core: VersionInfo | null = null;
  let startConfig: StartConfig | null = null;
  /** The current `deploy` process, from its start on (also before `ready`). */
  let session: DeploySession | null = null;
  let ready: DeployReady | null = null;
  let ui: UiServer | null = null;
  /** The backend URL the running UI server was started with. */
  let uiBackendUrl: string | null = null;
  /** The window shows the UI (not the status page). */
  let showingUi = false;
  /** The UI page the window showed or was loading before a status screen
   *  replaced it, and the folder it belongs to: Retry and Restart backend
   *  bring the user back to it. */
  let lastUiUrl: string | null = null;
  let lastUiWorkspace: string | null = null;
  /** `lastUiWorkspace` in the core's key form, spelled while it exists. */
  let lastUiKey: string | null = null;
  /** A folder dialog from the page is open. */
  let picking = false;
  /** A launch, restart or action on the error screen is running. */
  let working = false;
  let quitState: QuitState = "none";
  let quitCancelled = false;
  /** A backend loss or UI server exit that came while a quit was being
   *  decided; shown if the quit is cancelled. */
  let heldError: BootError | null = null;
  /** The stop of a `deploy` that a restart or relaunch already let go of; a
   *  quit waits for it. */
  let stoppingDeploy: Promise<"stopped" | "killed"> | null = null;
  let relaunchAfterExit = false;
  /** The running quit was asked for by the installer. */
  let quitForInstall = false;
  let exiting = false;
  /** Counts the installs of an app update asked for and given up: what
   *  gives one up acts only for its own, and only once. */
  let installAttempt = 0;
  /** The app has asked for the install of an update and waits for it to
   *  end the app. */
  let awaitingInstall = false;
  /** macOS: a quit has begun while the app exits (`quitBegan`). */
  let quitBegun = false;
  /** The install script, setup or `EvoSci update` while it runs: closing
   *  asks, then stops the script or setup or waits for the update,
   *  which is never killed. */
  let step: {
    kind: "install" | "setup" | "update";
    cancel(): Promise<void>;
    /** The update waits for processes. */
    waiting?(): boolean;
    /** Cancels the update while it waits, now or later. */
    cancelWhenWaiting?(): boolean;
    /** Cancels the update only while it waits now. */
    cancelNow?(): boolean;
  } | null = null;
  /** The ChatGPT sign-in while it runs: one at a time. */
  let signIn: SignInState | null = null;
  /** The sign_in_required screen as showError built it, without a failure
   *  line, so the lines of failed attempts do not pile up. */
  let signInScreen: ErrorScreen | null = null;
  /** The progress screen of the sign-in from the status page, shown until
   *  the link comes. */
  let signInProgress: Screen | null = null;
  let signingOut = false;
  /** Answers the mirror question on the screen. */
  let answerMirror: ((cn: boolean) => void) | null = null;
  /** Answers the update offer or the separate-install question. */
  let answerUpdate: (() => void) | null = null;
  /** The running update's latest view, and whether a quit waits for it. */
  let updateView: UpdateView | null = null;
  let quitAfterUpdate = false;
  /** "Retry with mainland China mirrors" holds for the rest of this session:
   *  a later plain Retry uses them too, also over `mirror: default` in
   *  config.yaml, which only a setup with `--cn` changes. */
  let preferCn = false;
  /** "Continue" after a failed setup holds for the rest of this session too
   *  (Restart backend, Retry), except after a fresh install. */
  let skipSetup = false;
  /** A restart from the page runs: its quiet phases leave the page shown. */
  let pageRestart = false;
  /** The code of the error screen shown last; a restart from the page
   *  clears it first and answers with it. */
  let shownError: string | null = null;
  let pendingScreen: Screen | null = null;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSent = 0;
  const pause =
    deps.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  /** The running UI server's origin: links to it stay in the app. */
  const uiOrigin = (): string | null => (ui ? new URL(ui.url).origin : null);
  /** A page from the running UI server (the only one the bridge serves). */
  const fromUi = (senderOrigin: string | null): boolean => {
    const origin = uiOrigin();
    return origin !== null && senderOrigin === origin;
  };

  /** The default folder, or null when the Documents folder cannot be
   *  resolved. */
  function defaultFolderOrNull(): string | null {
    try {
      return defaultFolder(deps);
    } catch (e) {
      log.warn(`no default folder for the page: ${e}`);
      return null;
    }
  }

  /** The nearest existing folder at or above `path`: a dialog given a
   *  missing one would offer its last part as the name to create. */
  function existingFolder(path: string): string | undefined {
    for (let current = path; ; current = dirname(current)) {
      if (deps.isFolder(current)) return current;
      if (dirname(current) === current) return undefined;
    }
  }

  async function pickFolder(defaultPath: string | undefined) {
    // The dialog is modal to the window, so a second request hardly ever
    // comes; answering it as a cancel is enough.
    if (picking) return null;
    picking = true;
    try {
      // A relative path would be resolved against the app's own working
      // folder, which the user never chose.
      const typed =
        defaultPath &&
        (isAbsolute(defaultPath) ||
          defaultPath === "~" ||
          defaultPath.startsWith("~/") ||
          defaultPath.startsWith(`~${sep}`))
          ? defaultPath
          : null;
      const start = typed || defaultFolderOrNull();
      // As default_workdir is read: a leading `~` and a key-form path
      // (forward slashes on Windows) become a native one.
      return await deps.chooseFolder(
        "Choose a folder",
        start ? existingFolder(expandWorkdir(start)) : undefined
      );
    } catch (e) {
      log.warn(`folder dialog: ${e}`);
      return null;
    } finally {
      picking = false;
    }
  }

  // --- Screens ------------------------------------------------------------------

  function showScreen(s: Screen): void {
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
      pendingScreen = null;
    }
    screen = s;
    // Only an http page counts: a load still in progress never records the
    // status page.
    if (showingUi && win) {
      const page = win.currentUrl();
      if (page.startsWith("http")) lastUiUrl = page;
    }
    showingUi = false;
    if (!win) return;
    if (onStatusPage) {
      win.sendScreen(s);
      return;
    }
    onStatusPage = true;
    win.loadStatusPage().catch((e) => log.warn(`status page: ${e}`));
  }

  /** Shows a screen that changes with every output line (install, setup) at
   *  most every SCREEN_INTERVAL_MS; the latest one wins. */
  function showSoon(s: Screen): void {
    pendingScreen = s;
    if (pendingTimer) return;
    const wait = Math.max(0, lastSent + SCREEN_INTERVAL_MS - Date.now());
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      const next = pendingScreen;
      pendingScreen = null;
      if (!next) return;
      lastSent = Date.now();
      showScreen(next);
    }, wait);
  }

  /** The screen for a launch phase; none for the end phases. */
  function onBootState(state: BootState): void {
    switch (state.phase) {
      case "ready":
      case "error":
      case "asking_mirror":
      case "asking_update":
        return;
      case "installing":
        return showSoon(
          installScreen({ ...state, shellProfile: deps.platform !== "win32" })
        );
      case "updating":
        updateView = state.view;
        return showSoon(updateScreen(state.view, quitAfterUpdate));
      case "setting_up":
        // Before `setup --manifest` answers there is no stage list yet.
        return state.stages.length > 0
          ? showSoon(setupScreen(state.stages))
          : showScreen(progressScreen(state));
      default:
        if (pageRestart && showingUi && QUIET_PHASES.has(state.phase)) return;
        return showScreen(progressScreen(state));
    }
  }

  /** Keeps the install script or setup while it runs, for the close question. */
  function track<R extends InstallRun | SetupRun>(
    kind: "install" | "setup",
    r: R
  ): R {
    const current = { kind, cancel: r.cancel };
    step = current;
    void r.done.finally(() => {
      if (step === current) step = null;
    });
    return r;
  }

  /** Keeps `EvoSci update` while it runs: closing waits for its terminal
   *  line, after cancelling it if it waits for processes. */
  function trackUpdate(r: UpdateRun): UpdateRun {
    const current = {
      kind: "update" as const,
      cancel: async () => {
        r.cancelWhenWaiting();
        await r.done;
      },
      waiting: r.waiting,
      cancelWhenWaiting: r.cancelWhenWaiting,
      cancelNow: r.cancelNow,
    };
    step = current;
    void r.done.finally(() => {
      if (step === current) step = null;
      updateView = null;
    });
    return r;
  }

  /** The update offer and the separate-install question: the screen's
   *  button resolves; Quit quits the app. */
  function askOnScreen(question: Screen): Promise<void> {
    return new Promise<void>((resolve) => {
      answerUpdate = resolve;
      showScreen(question);
    });
  }

  /** Before a core update: the busy check with its own wording, then
   *  a stop of the backend the app started, as Restart backend does. A
   *  backend the app reused is left alone; the update then ends with
   *  `server_running`. Callers hold `working`.
   *  Not reached today: `launchLocked` stops `deploy` before every boot, so
   *  the version check never runs with the app's own backend up. It is here
   *  for the issue's order of steps and for a later caller that updates
   *  with the backend running ("Restart to update"). */
  async function stopOwnBackend(): Promise<boolean> {
    if (!ready || !session || !ready.owned) return true;
    if (!(await confirmStop("update"))) return false;
    const current = ready;
    if (!current || !session) return true;
    showScreen(progressScreen("stopping"));
    log.info("waiting for the memory workers before the update");
    log.info(
      `memory workers: ${await deps.waitForMemoryWorkers(
        current.url,
        () => quitState !== "none" || sessionEnd.ending
      )}`
    );
    if (!session) return true;
    const old = session;
    session = null;
    ready = null;
    log.info(`update: stopping deploy (${await stopDeploy(old)})`);
    return true;
  }

  /** Writes a crash report next to the logs and returns its path. */
  function crashReport(code: string, message: string, detail?: unknown) {
    const file = deps.writeCrashReport(log.folder, {
      appVersion: deps.appVersion,
      uiVersion: deps.bundledUiVersion() ?? "unknown",
      coreVersion: core?.version ?? null,
      code,
      message,
      detail,
      // The log the failure line names (before `ready` too), else ready's log
      // while there is one, else the one in the folder runtimeDir picks.
      logs: [
        log.path,
        uiLog.path,
        detailLogFile(detail) ??
          ready?.logFile ??
          join(runtimeDir(deps.runtimeDirs, deps.fileExists), BACKEND_LOG),
      ],
    });
    if (file) log.warn(`crash report: ${file}`);
    return file;
  }

  /** Shows the error screen for a code, with a crash report for fatal codes; nothing while quitting. */
  function showError(error: BootError): void {
    // A quit ends the backend and the UI server on purpose; what fails because
    // of that is no crash and has no window to show in.
    if (quitState !== "none") {
      // During the quit question the quit may still be cancelled: keep it.
      if (quitState === "checking" && error.code !== "quitting")
        heldError ??= error;
      log.info(`error during quit, not shown: ${error.code}: ${error.message}`);
      return;
    }
    log.warn(`error screen ${error.code}: ${error.message}`);
    shownError = error.code;
    const report = FATAL_CODES.has(error.code)
      ? crashReport(error.code, error.message, error.detail)
      : null;
    const built = errorScreen(error, {
      platform: deps.platform,
      port: startConfig?.port ?? DEFAULT_BACKEND_PORT,
      logFolder: log.folder,
      crashReport: report,
      portFromEnv: Boolean(deps.env.EVOSCIENTIST_LANGGRAPH_DEV_PORT?.trim()),
      workspaceFromEnv: Boolean(deps.env.EVOSCIENTIST_WORKSPACE_DIR?.trim()),
      authModeFromEnv: Boolean(deps.env.EVOSCIENTIST_OPENAI_AUTH_MODE?.trim()),
    });
    signInScreen = error.code === "sign_in_required" ? built : null;
    showScreen(built);
  }

  /** The renderer or the preload is broken: the status page may not render
   *  either, so a native dialog shows the error. */
  async function nativeError(code: string, message: string): Promise<void> {
    const report = crashReport(code, message);
    const r = await deps.messageBox({
      type: "error",
      title: "EvoScientist",
      message: "The EvoScientist window stopped working.",
      detail: `${message}${report ? `\n\nCrash report: ${report}` : ""}`,
      buttons: ["Reload", "Quit"],
      defaultId: 0,
      noLink: true,
    });
    if (r.response === 1) return void requestQuit();
    if (showingUi && ui) {
      win?.loadUrl(ui.url).catch((e) => log.warn(`reload: ${e}`));
    } else {
      onStatusPage = false;
      showScreen(screen);
    }
  }

  // --- Launch -------------------------------------------------------------------

  /** Version check and `deploy` (a running `deploy` is stopped first), then
   *  the UI. Callers hold `working`. */
  async function launchLocked(): Promise<void> {
    if (session) {
      const old = session;
      session = null;
      ready = null;
      await stopDeploy(old);
    }
    if (quitState !== "none") return;
    const options: BootOptions = { cn: preferCn, skipSetup };
    try {
      deps.ensureDir(folders.dataDir);
    } catch (e) {
      log.warn(`cannot create ${folders.dataDir}: ${e}`);
    }
    const result = await boot(
      {
        manifest: deps.manifest,
        platform: deps.platform,
        log,
        dataDir: folders.dataDir,
        locate: async () => {
          const found = await deps.locateEvoSci();
          evosci = found?.path ?? null;
          if (found) deps.recordEvoSci(found);
          return evosci;
        },
        runCollect: deps.runCollect,
        startConfig: () => (startConfig = deps.readStartConfig()),
        documentsDir: deps.documentsDir,
        ensureDir: deps.ensureDir,
        startDeploy: (file, workspace) =>
          (session = deps.startDeploy(file, workspace)),
        keptMirror: deps.keptMirror,
        keepMirror: deps.keepMirror,
        askMirror: () =>
          new Promise<boolean>((resolve) => {
            answerMirror = resolve;
            showScreen(mirrorQuestion());
          }),
        windowsArm64: deps.windowsArm64,
        updateLockHeld: deps.updateLockHeld,
        pause,
        // Decided, not only asked: an error during the close question is
        // held and shown if the quit is cancelled.
        stopping: () => quitState === "stopping",
        backupConfig: deps.backupConfig,
        runInstall: (cn, onLine) =>
          track("install", deps.runInstall(cn, onLine)),
        runSetup: (file, cn, stages, onUpdate) =>
          track("setup", deps.runSetup(file, cn, stages, onUpdate)),
        setupRecord: deps.readSetupRecord,
        recordSetup: deps.writeSetupRecord,
        coreFound: (info) => {
          core = info;
        },
        askUpdate: (from) =>
          askOnScreen(updateQuestion(from, deps.manifest.coreRange)),
        askSeparateInstall: (message, from) =>
          askOnScreen(separateInstallQuestion(message, from)),
        stopOwnBackend,
        lookupRelease: deps.lookupRelease,
        runUpdate: (file, version, stages, onUpdate) =>
          trackUpdate(deps.runUpdate(file, version, stages, onUpdate)),
        backendAnswers: deps.backendAnswers,
        uvToolEnvExists: deps.uvToolEnvExists,
      },
      onBootState,
      options
    );
    if (!result.ok) return showError(result.error);

    core = result.core;
    const filled = withReadyFolders(result.ready, folders, deps.fileExists);
    if (filled.missing.length > 0)
      log.warn(
        `ready without ${filled.missing.join(
          ", "
        )}; using the app's own folders`
      );
    ready = filled.ready;
    const logDir = dirname(ready.logFile);
    log.moveTo(logDir);
    uiLog.moveTo(logDir);
    log.info(
      `backend ready at ${ready.url} (owned ${ready.owned}) for ${ready.workspace}`
    );
    // Registered last: a loss that came before registration is delivered at
    // once and clears `ready`.
    const current = result.session;
    current.onLost((e) => {
      if (session !== current) return;
      ready = null;
      const error = {
        code: e.code,
        message: e.message,
        detail: e.detail as Record<string, unknown>,
      };
      if (quitState !== "none") {
        heldError = error;
        return;
      }
      const shown = sessionEnd.report(() => {
        if (session === current && quitState === "none") showError(error);
      });
      if (shown !== "now")
        log.info(`backend lost during the end of the session: ${shown}`);
    });
    await showUiLocked();
    if (result.notice && showingUi) {
      log.info(`notice: ${result.notice}`);
      void deps.messageBox({
        type: "info",
        title: "EvoScientist",
        message: "EvoScientist was installed for the app.",
        detail: result.notice,
        buttons: ["OK"],
        noLink: true,
      });
    }
  }

  /** Starts the UI server for a backend and waits until it answers. Callers hold `working`. */
  async function startUiLocked(r: DeployReady): Promise<void> {
    await stopUi();
    if (quitState !== "none") throw new Error("the app is quitting");
    await deps.stopLeftoverUi(deps.readUiRecord());
    const { port, fallback } = await deps.pickUiPort(deps.uiPort);
    if (fallback)
      log.warn(
        `UI port ${deps.uiPort} is taken; using ${port}. The WebUI's saved settings belong to the port, so they start empty.`
      );
    if (!deps.fileExists(deps.uiServerJs))
      throw new Error(`the bundled WebUI is missing: ${deps.uiServerJs}`);
    const execPath = uiServerExec(
      deps.execPath,
      deps.platform,
      deps.fileExists
    );
    if (deps.platform === "darwin" && execPath === deps.execPath)
      log.warn(
        "the app's helper executable was not found: the UI server runs as the app's own executable and gets a Dock icon of its own"
      );
    const started = deps.startUiServer({
      execPath,
      entryScript: deps.uiEntry,
      cwd: folders.dataDir,
      env: deps.uiServerEnv({
        uiPort: port,
        backendUrl: r.url,
        dataDir: r.dataDir,
        configDir: r.configDir,
        serverJs: deps.uiServerJs,
      }),
      port,
      log: uiLog,
    });
    ui = started;
    uiBackendUrl = r.url;
    log.info(`UI server pid ${started.pid} on ${started.url}`);
    if (started.pid) {
      const pid = started.pid;
      void deps.processStartTime(pid).then((startTime) => {
        if (startTime && ui === started)
          deps.writeUiRecord({ pid, port, startTime });
      });
    }
    started.exited.then((exit) => {
      if (ui !== started) return;
      deps.writeUiRecord(null);
      ui = null;
      uiBackendUrl = null;
      if (!showingUi) return;
      const error = {
        code: "ui_server_exited",
        message: `The WebUI server exited (code ${exit.code}${
          exit.signal ? `, signal ${exit.signal}` : ""
        }).`,
        detail: { exit_code: exit.code },
      };
      // A backend loss held first is the error the user has to act on.
      if (quitState !== "none") {
        heldError ??= error;
        return;
      }
      const shown = sessionEnd.report(() => {
        if (ui === null && quitState === "none") showError(error);
      });
      if (shown !== "now")
        log.info(`UI server exited during the end of the session: ${shown}`);
    });
    await started.whenAnswering(UI_START_MS);
  }

  /** Starts the UI server when none runs for this backend URL (a new port
   *  restarts it), then loads it. */
  async function showUiLocked(): Promise<void> {
    const r = ready;
    if (!r) return;
    try {
      if (!ui || uiBackendUrl !== r.url) {
        showScreen(progressScreen("starting_ui"));
        await startUiLocked(r);
      }
    } catch (e) {
      await stopUi();
      // A backend lost meanwhile has shown its own error.
      if (ready !== r) return;
      // Refused because a quit is being decided (a step ended during the
      // close question): Cancel starts the UI again, Quit stops everything.
      if (quitState !== "none")
        return log.info(`UI start during the quit question, not shown: ${e}`);
      return showError({
        code: "ui_server_exited",
        message: `The WebUI server did not start: ${
          e instanceof Error ? e.message : String(e)
        }`,
        detail: { server_js: deps.uiServerJs },
      });
    }
    if (ready !== r || !win || !ui) return;
    // A restart from the page keeps the page when it still fits: the same UI
    // server (so the same backend URL) and the same folder. Otherwise a status
    // screen has replaced it already, or its saved URL or threads are stale.
    if (pageRestart && showingUi && lastUiWorkspace === r.workspace) {
      log.info("restart from the page: the page stays");
    } else {
      // The same folder gets back the page the user was on, on the current UI
      // server (its port can change); a new folder starts at `/`, since the
      // WebUI would show the old folder's thread read-only.
      const page = new URL(ui.url);
      if (lastUiUrl && lastUiWorkspace === r.workspace) {
        const saved = new URL(lastUiUrl);
        page.pathname = saved.pathname;
        page.search = saved.search;
        page.hash = saved.hash;
      }
      onStatusPage = false;
      showingUi = true;
      lastUiUrl = page.href;
      lastUiWorkspace = r.workspace;
      lastUiKey = folderKey(r.workspace);
      try {
        await win.loadUrl(page.href);
      } catch (e) {
        log.warn(`loading the UI: ${e}`);
        return; // did-fail-load shows the native dialog
      }
    }
    // The sandbox notice shows once per `id`, after the warnings of every
    // start; kept when the box opens, so a quit with it open counts.
    const notice =
      r.sandboxNotice && r.sandboxNotice.id !== deps.shownSandboxNotice()
        ? r.sandboxNotice
        : null;
    if (r.warnings.length > 0 || notice) {
      if (notice) deps.keepSandboxNotice(notice.id);
      void deps.messageBox({
        type: "warning",
        title: "EvoScientist",
        message:
          r.warnings.length > 0
            ? "EvoScientist started with warnings."
            : "EvoScientist runs commands without a sandbox.",
        detail: [...r.warnings, ...(notice ? [notice.text] : [])].join("\n\n"),
        buttons: ["OK"],
        noLink: true,
      });
    }
  }

  /** Stops the UI server and removes its record. */
  async function stopUi(): Promise<void> {
    const current = ui;
    if (!current) return;
    ui = null;
    uiBackendUrl = null;
    await current.stop();
    deps.writeUiRecord(null);
  }

  /** Runs one launch, restart or screen action at a time. */
  async function exclusive(task: () => Promise<void>): Promise<void> {
    if (working || quitState !== "none") return;
    working = true;
    try {
      await task();
    } catch (e) {
      log.warn(`unexpected: ${e instanceof Error ? e.stack : e}`);
      showError({
        code: "internal_error",
        message: e instanceof Error ? e.message : String(e),
        detail: {},
      });
    } finally {
      working = false;
    }
  }

  /** Retry: the whole launch sequence again. */
  const launch = () => exclusive(launchLocked);

  // --- Close check, restart, quit ----------------------------------------------

  /** The busy check before stopping an owned backend; true to go on. */
  async function confirmStop(purpose: StopPurpose): Promise<boolean> {
    if (!ready) return true;
    return askStop(purpose, await checkWorkLogged(ready.url, purpose));
  }

  /** The work check, logged with what it is for. */
  async function checkWorkLogged(
    url: string,
    purpose: string
  ): Promise<WorkCheck> {
    const check = await deps.checkWork(url);
    log.info(`work check before ${purpose}: ${JSON.stringify(check)}`);
    return check;
  }

  /** The question for a work check, when it needs one; true to go on. */
  async function askStop(
    purpose: StopPurpose,
    check: WorkCheck
  ): Promise<boolean> {
    const c = confirmation(check, purpose);
    if (!c) return true;
    const r = await deps.messageBox({
      type: "warning",
      title: "EvoScientist",
      message: c.message,
      detail: c.detail,
      buttons: c.buttons,
      defaultId: c.defaultId,
      cancelId: 1,
      noLink: true,
    });
    log.info(`confirmation: ${r.response === 0 ? c.buttons[0] : "Cancel"}`);
    return r.response === 0;
  }

  /** The question before closing while `EvoSci update` runs: it is
   *  never killed, so the app quits after its terminal line; while it waits
   *  for processes, closing cancels it. True to quit. */
  async function confirmStopUpdate(
    waiting: boolean,
    afterFailedRun: boolean
  ): Promise<boolean> {
    const r = await deps.messageBox({
      type: "warning",
      title: "EvoScientist",
      message: "EvoScientist is being updated.",
      detail: waiting
        ? afterFailedRun
          ? "Closing cancels the update. Its first install attempt failed, so EvoScientist may need a repair at the next launch. The app quits once it has stopped."
          : "Closing cancels the update; nothing is changed. The app quits once it has stopped."
        : `The update finishes first${
            deps.platform === "win32"
              ? " (on Windows it would go on without the app)"
              : ""
          }, unless it still has to wait for programs that run EvoScientist: closing then cancels it. The app quits when it is done.`,
      buttons: ["Quit after the update", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    log.info(
      `confirmation (update): ${
        r.response === 0 ? "Quit after the update" : "Cancel"
      }`
    );
    return r.response === 0;
  }

  /** The question before closing while the install script or setup runs;
   *  true to quit. */
  async function confirmStopStep(kind: "install" | "setup"): Promise<boolean> {
    const what =
      kind === "install"
        ? "EvoScientist is being installed."
        : "EvoScientist is being set up.";
    const r = await deps.messageBox({
      type: "warning",
      title: "EvoScientist",
      message: what,
      detail:
        "Quitting stops it now. The app runs it again at the next launch.",
      buttons: ["Quit", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    log.info(`confirmation (${kind}): ${r.response === 0 ? "Quit" : "Cancel"}`);
    return r.response === 0;
  }

  /** File > Restart backend: asks, waits for the memory workers, stops the owned backend and launches again. A reused backend is left alone. */
  function restartBackend(): Promise<void> {
    return exclusive(async () => void (await restartLocked(false)));
  }

  let pageRun: Promise<RestartResult> | null = null;

  /** The bridge's restart: the menu's steps, while the page stays
   *  shown when it still fits (`showUiLocked`); resolves once the new backend
   *  is ready, or with the reason it did not restart. A call while one runs
   *  waits for that one. */
  function restartFromPage(): Promise<RestartResult> {
    pageRun ??= runPageRestart().finally(() => (pageRun = null));
    return pageRun;
  }

  async function runPageRestart(): Promise<RestartResult> {
    if (working || quitState !== "none") {
      log.info("restart from the page: busy");
      return { ok: false, code: "busy" };
    }
    let result: RestartResult | null = null;
    pageRestart = true;
    shownError = null;
    try {
      await exclusive(async () => {
        result = await restartLocked(true);
      });
    } finally {
      pageRestart = false;
    }
    // An exception ended it: `exclusive` showed `internal_error`.
    result ??= { ok: false, code: shownError ?? "failed" };
    log.info(`restart from the page: ${JSON.stringify(result)}`);
    return result;
  }

  /** The restart itself. From the page, a reused backend and a Cancel are
   *  answered to the page instead of a dialog or silence, and the window keeps
   *  the page while the backend stops. Callers hold `working`. */
  async function restartLocked(fromPage: boolean): Promise<RestartResult> {
    if (!ready || !session) return relaunched();
    if (!ready.owned) {
      log.info("restart backend: reused backend, nothing changed");
      if (fromPage) return { ok: false, code: "not_owned" };
      await deps.messageBox({
        type: "info",
        title: "EvoScientist",
        message: "This backend was started outside the app.",
        detail:
          "To restart it, run EvoSci server stop in a terminal, then press Retry in the app, which starts its own. Stopping it ends running work in every project that uses this backend. The app changed nothing.",
        buttons: ["OK"],
        noLink: true,
      });
      return { ok: false, code: "not_owned" };
    }
    const before = await checkWorkLogged(ready.url, "restart");
    if (!(await askStop("restart", before)))
      return { ok: false, code: "cancelled" };
    // The backend may have gone while the question was open: start a new one.
    const current = ready;
    if (!current || !session) return relaunched();
    if (!fromPage || !showingUi) showScreen(progressScreen("stopping"));
    // The same wait as at quit, so the last turn's observation linker runs.
    log.info("waiting for the memory workers before restarting the backend");
    const memory = await deps.waitForMemoryWorkers(
      current.url,
      () => quitState !== "none" || sessionEnd.ending
    );
    log.info(`memory workers: ${memory}`);
    if (quitState !== "none" || sessionEnd.ending || !session)
      return { ok: false, code: "busy" };
    // The page stayed usable through the wait: work started meanwhile gets
    // its own question (the user answered only for what ran before).
    if (fromPage) {
      const started = workStartedSince(
        before,
        await checkWorkLogged(current.url, "restart, after the wait")
      );
      if (
        started &&
        ready === current &&
        !(await askStop("restart", started))
      ) {
        if (!showingUi) await showUiLocked();
        return { ok: false, code: "cancelled" };
      }
      if (quitState !== "none" || sessionEnd.ending || !session)
        return { ok: false, code: "busy" };
    }
    const old = session;
    session = null;
    ready = null;
    log.info(`restart backend: stopping deploy (${await stopDeploy(old)})`);
    return relaunched();
  }

  /** Launches again; the result is the error the launch showed (also after
   *  `ready`, when the UI server did not start), else the new backend. */
  async function relaunched(): Promise<RestartResult> {
    shownError = null;
    await launchLocked();
    if (shownError) return { ok: false, code: shownError };
    if (ready) return { ok: true };
    return {
      ok: false,
      code: screen.kind === "error" ? screen.code : "failed",
    };
  }

  /** Stops a `deploy` the app has let go of, recorded so a quit waits for it. */
  async function stopDeploy(old: DeploySession): Promise<"stopped" | "killed"> {
    const stop = old.stop();
    stoppingDeploy = stop;
    try {
      return await stop;
    } finally {
      if (stoppingDeploy === stop) stoppingDeploy = null;
    }
  }

  /** "Restart to update": the quit's busy check, then the status page's
   *  "Getting ready to update..." during the memory wait, a second check for
   *  work that started meanwhile (a scheduled task; Cancel brings the app
   *  back with its backend), the stops, and only then the installer, which
   *  first waits for the app to end (installer/check-app-running.nsh). A
   *  backend the app reused keeps running. Never at the end of the session
   *  and never on an ordinary quit: nothing else calls `install()`. An
   *  installer file that cannot be opened stops it before anything stops (the
   *  download is offered again), and so does an app that cannot be replaced
   *  where it is; an error in the steps brings the app back. On macOS the
   *  system checks the update while the app still runs: when it refuses it,
   *  the app comes back at once instead of after the wait. */
  async function restartToUpdate(): Promise<RestartResult> {
    const update = deps.appUpdate;
    if (!update || update.state.kind !== "ready")
      return { ok: false, code: "not_ready" };
    if (working || step || quitState !== "none" || sessionEnd.ending) {
      log.info("restart to update: busy");
      return { ok: false, code: "busy" };
    }
    if (deps.canReplaceApp?.() === false) return cannotReplace();
    // macOS: an install that was given up after the wait is still with the
    // system. It takes no second one meanwhile.
    if (update.installPending()) {
      log.info("restart to update: the system still works on the last install");
      return { ok: false, code: "update_pending" };
    }
    if (!update.installable()) return { ok: false, code: "not_ready" };
    quitState = "checking";
    heldError = null;
    sendUpdateOffer();
    let stopping = false;
    const cancel = (): RestartResult => {
      quitState = "none";
      resumeAfterCancelledQuit();
      return { ok: false, code: "cancelled" };
    };
    try {
      const owned = ready?.owned && session ? ready : null;
      const before = owned
        ? await checkWorkLogged(owned.url, "the app update")
        : null;
      if (before && !(await askStop("update", before))) return cancel();
      // The session ends: Windows ends the app right after (endOfSession).
      if (sessionEnd.ending) return { ok: false, code: "busy" };
      showScreen(progressScreen("preparing_update"));
      if (owned && before && ready === owned) {
        quitState = "waiting";
        quitCancelled = false;
        log.info("waiting for the memory workers before the app update");
        const r = await deps.waitForMemoryWorkers(
          owned.url,
          () => quitCancelled || sessionEnd.ending
        );
        log.info(`memory workers: ${r}`);
        if (sessionEnd.ending) return { ok: false, code: "busy" };
        if (quitCancelled) {
          log.info("second launch during the wait: app update cancelled");
          return cancel();
        }
        const started = workStartedSince(
          before,
          await checkWorkLogged(owned.url, "the app update, after the wait")
        );
        if (started && ready === owned && !(await askStop("update", started)))
          return cancel();
        if (sessionEnd.ending) return { ok: false, code: "busy" };
      }
      quitState = "stopping";
      await cancelSignIn();
      stopping = true;
      await stopUi();
      if (session) {
        const s = session;
        session = null;
        ready = null;
        log.info(
          `stopping deploy (${owned ? "owned" : "reused"}): ${await s.stop()}`
        );
      }
      if (stoppingDeploy)
        log.info(
          `waiting for the deploy being stopped: ${await stoppingDeploy}`
        );
      if (sessionEnd.ending) {
        exitNow();
        return { ok: false, code: "busy" };
      }
      // The installer's `app.quit()` must go through the close handlers.
      exiting = true;
      update.stop();
      // What gives this install up acts only for it, and only while the app
      // still waits for it: a refusal brings the app back within seconds, so
      // a second Restart to update can run before the first one's wait ends.
      const attempt = ++installAttempt;
      const giveUp = (why: string): void => {
        if (attempt !== installAttempt || !exiting || quitState !== "stopping")
          return;
        // macOS: once the quit has begun the window is closing or closed, so
        // the app cannot come back. The quit has a wait of its own
        // (`quitBegan`).
        if (quitBegun) return;
        void updateDidNotStart(why);
      };
      awaitingInstall = true;
      if (!update.install(() => giveUp("the system refused the update")))
        return updateDidNotStart("the downloaded update could not be opened");
      void (deps.installWait ?? defaultInstallWait)().then(() =>
        giveUp("the app still ran 15 s after the install was asked for")
      );
      return { ok: true };
    } catch (e) {
      log.warn(
        `restart to update failed: ${e instanceof Error ? e.message : e}`
      );
      if (!stopping) return cancel();
      return updateDidNotStart("a step failed");
    }
  }

  /** The installer file could not be opened, the steps failed after the
   *  stops, the system refused the update (macOS), or the app was still
   *  running 15 s after the installer was asked for: the app starts again on
   *  the current version and says so. The install is abandoned, so an answer
   *  the system gives later does not quit the app (macOS). (A start of the
   *  installer that fails after electron-updater has quit the app is not
   *  seen: the next launch offers the update again.) */
  async function updateDidNotStart(why: string): Promise<RestartResult> {
    log.warn(
      `restart to update: no update was installed (${why}); launching again`
    );
    // The attempt is over: what else would give it up (its wait, after a
    // refusal) finds another number, also when the app quits meanwhile.
    installAttempt++;
    deps.appUpdate?.abandonInstall();
    awaitingInstall = false;
    exiting = false;
    quitState = "none";
    // A launch during the stops asked for a relaunch after an exit that did
    // not come; the update checks are scheduled again.
    relaunchAfterExit = false;
    releaseInstaller();
    deps.appUpdate?.start();
    sendUpdateOffer();
    await launch();
    void deps.messageBox({
      type: "warning",
      title: "EvoScientist",
      message: "The update could not be installed.",
      detail:
        "EvoScientist runs the current version. The desktop log has the details; the app offers the update again.",
      buttons: ["OK"],
      noLink: true,
    });
    return { ok: false, code: "update_failed" };
  }

  /** macOS: the system cannot put a new version in the app's place (the
   *  app runs from a read-only volume, as the dmg is, or sits in a folder
   *  this account cannot change). Says so and offers the page to download
   *  from; nothing is downloaded and nothing stops. */
  function cannotReplace(): RestartResult {
    log.warn(
      "app update: the app cannot be replaced where it is (a read-only volume, or a folder this account cannot change)"
    );
    void deps
      .messageBox({
        type: "info",
        title: "EvoScientist",
        message: "EvoScientist can't update itself here.",
        detail:
          "The app is on a read-only disk or in a folder your account can't change, so it can't be replaced. Move EvoScientist into the Applications folder and open it from there, or download the new version and replace the app.",
        buttons: ["Open the download page", "OK"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      })
      .then((r) => {
        if (r.response === 0) deps.openExternal(RELEASES_PAGE);
      });
    return { ok: false, code: "cannot_replace" };
  }

  /** A quit the installer asked for will not come: it stops at once. */
  function releaseInstaller(): void {
    if (!quitForInstall) return;
    quitForInstall = false;
    log.info("quit for the installer cancelled: the installer stops");
    deps.installQuitCancelled?.();
  }

  /** The status page's offer: without its button while a quit or a Restart
   *  to update runs, which would only answer `busy`. */
  function offerNow(state: UpdateState): UpdateOffer | null {
    const offer = updateOffer(state);
    return offer && quitState !== "none" ? { ...offer, action: null } : offer;
  }

  /** Tells the page shown the offer again once a quit has ended. */
  function sendUpdateOffer(): void {
    const update = deps.appUpdate;
    if (update) win?.sendUpdate(update.state, offerNow(update.state));
  }

  /** After a cancelled quit: shows an error held during the quit question, or
   *  brings back the UI that a restart or launch left for the quit. */
  function resumeAfterCancelledQuit(): void {
    releaseInstaller();
    sendUpdateOffer();
    const error = heldError;
    heldError = null;
    if (error) return showError(error);
    if (working || showingUi || screen.kind !== "progress") return;
    void exclusive(async () =>
      ready && session ? showUiLocked() : launchLocked()
    );
  }

  /** The end of the system session: no confirmation, no memory wait. On
   *  Windows the process ends right after `session-end` returns, so this only
   *  writes one log line (synchronously) and closes both stdin pipes; the
   *  backend's job object does the rest if `deploy` dies first. At a real
   *  sign-out Windows has usually ended `deploy` already, right after
   *  `query-session-end` (see sessionEnd.ts). */
  function endOfSession(why: string): void {
    if (sessionEnd.ending) return;
    sessionEnd.end();
    log.info(
      `${why}: stopping without confirmation; closing the stdin of deploy and the UI server`
    );
    session?.closeStdinNow();
    ui?.closeStdinNow();
    signIn?.run.closeStdinNow();
  }

  /** Closing the window or Quit: asks when work runs on an owned backend, hides the windows, waits for the memory workers, stops what the app started, then exits. */
  async function requestQuit(): Promise<void> {
    if (quitState !== "none") return;
    quitState = "checking";
    heldError = null;
    try {
      // The install script or setup runs: ask, then stop its tree. The
      // next launch runs that step again. An update is asked about on its
      // own and waited for.
      if (
        step &&
        !sessionEnd.ending &&
        !(await (step.kind === "update"
          ? confirmStopUpdate(
              step.waiting?.() ?? false,
              updateView?.afterFailedRun === true
            )
          : confirmStopStep(step.kind)))
      ) {
        quitState = "none";
        resumeAfterCancelledQuit();
        return;
      }
      // The window stays on the update's rows until it ends.
      const waitForUpdate = step?.kind === "update" && !sessionEnd.ending;
      if (waitForUpdate) {
        quitAfterUpdate = true;
        step?.cancelWhenWaiting?.();
        if (updateView) showScreen(updateScreen(updateView, true));
      }
      const owned = Boolean(ready?.owned && session);
      if (owned && !sessionEnd.ending && !(await confirmStop("quit"))) {
        quitState = "none";
        resumeAfterCancelledQuit();
        return;
      }
      // Hidden, never destroyed: a destroyed window gets no `session-end`.
      // Windows opened from the UI hide too.
      const showAgain = win && !waitForUpdate ? win.hideAll() : () => {};
      if (owned && ready && !sessionEnd.ending) {
        quitState = "waiting";
        quitCancelled = false;
        log.info("waiting for the memory workers before stopping the backend");
        const r = await deps.waitForMemoryWorkers(
          ready.url,
          () => quitCancelled || sessionEnd.ending
        );
        log.info(`memory workers: ${r}`);
        // A second launch during the last probe cancels too, whatever the
        // wait returned.
        if (quitCancelled && !sessionEnd.ending) {
          quitState = "none";
          log.info("second launch during the wait: quit cancelled");
          showAgain();
          // On macOS the user may have closed the window before quitting;
          // the click on the Dock icon that cancelled the quit asks for it.
          if (deps.platform === "darwin") win?.bringToFront();
          else win?.focus();
          resumeAfterCancelledQuit();
          return;
        }
      }
      quitState = "stopping";
      await cancelSignIn();
      if (step) {
        const running = step;
        log.info(
          running.kind === "update"
            ? "waiting for the update to end"
            : `stopping the ${running.kind} step`
        );
        await running.cancel();
      }
      await stopUi();
      if (session) {
        const s = session;
        session = null;
        // A reused backend keeps running: its `deploy` only detaches.
        log.info(
          `stopping deploy (${owned ? "owned" : "reused"}): ${await s.stop()}`
        );
      }
      // A restart's stop still under way finishes, so the job object does not
      // end `deploy` in the middle of it.
      if (stoppingDeploy)
        log.info(
          `waiting for the deploy being stopped: ${await stoppingDeploy}`
        );
    } catch (e) {
      log.warn(`while quitting: ${e instanceof Error ? e.stack : e}`);
    }
    exitNow();
  }

  /** Ends the app (and relaunches it when a second launch came during the stop). */
  function exitNow(): void {
    exiting = true;
    log.info(relaunchAfterExit ? "exit, then relaunch" : "exit");
    log.close();
    uiLog.close();
    deps.exit(relaunchAfterExit);
  }

  /** A second launch: cancels a quit that waits for the memory workers,
   *  relaunches after one that is stopping (not the installer's), else brings
   *  the window back. */
  function secondInstance(forInstall = false): void {
    if (forInstall) {
      // A quit that runs goes on (no cancel, no relaunch) and the installer
      // waits for it; else the normal quit starts, with its busy question.
      // Either way a Cancel tells the installer. Ignored once the app exits
      // (its own "Restart to update" started that installer).
      log.info(`the installer asks the app to quit (quit state ${quitState})`);
      if (exiting) return;
      quitForInstall = true;
      // The installer starts the new version when it is done.
      relaunchAfterExit = false;
      if (quitState === "none") void requestQuit();
      return;
    }
    log.info(`second launch (quit state ${quitState})`);
    if (quitState === "waiting") {
      quitCancelled = true;
      return;
    }
    if (quitState === "stopping") {
      // The installer's quit relaunches nothing: it starts the new version.
      if (!quitForInstall) relaunchAfterExit = true;
      return;
    }
    win?.bringToFront();
  }

  // --- ChatGPT sign-in -------------------------------------------------------

  /** Starts the ChatGPT sign-in, or joins the one that runs and opens its
   *  page again (the user may have closed it). The link goes to the browser;
   *  from the status page, the waiting screen shows once it is there. */
  function signInNow(fromScreen: boolean): Promise<SignInOutcome> {
    const running = signIn;
    if (running) {
      if (fromScreen) running.onScreen = true;
      if (running.url) deps.openExternal(running.url);
      log.info("chatgpt sign-in: joined the one that runs");
      return running.done;
    }
    if (!evosci)
      return Promise.resolve({
        ok: false,
        code: "internal_error",
        message: "EvoSci was not found.",
      });
    const current = { url: null, onScreen: fromScreen } as SignInState;
    current.run = deps.startSignIn(evosci, (url) => {
      current.url = url;
      deps.openExternal(url);
      if (
        current.onScreen &&
        signIn === current &&
        (screen === signInProgress || screen.kind === "waiting")
      )
        showScreen(signInWaitingScreen());
    });
    current.done = current.run.done.finally(() => {
      if (signIn === current) signIn = null;
    });
    // A sign-in from the page can end while the window shows the sign-in
    // error screen (Restart now came first): the start goes on. One the
    // screen joined launches from there.
    void current.done.then((r) => {
      if (
        r.ok &&
        !current.onScreen &&
        quitState === "none" &&
        !working &&
        screen.kind === "error" &&
        screen.code === "sign_in_required"
      ) {
        log.info("signed in to ChatGPT on the sign-in error screen: launching");
        void launch();
      }
    });
    signIn = current;
    log.info(
      `chatgpt sign-in started from the ${fromScreen ? "status page" : "page"}`
    );
    return current.done;
  }

  /** A quit or an update ends the app: the sign-in stops with it, and the
   *  app waits until it has, so nothing keeps the callback port. */
  async function cancelSignIn(): Promise<void> {
    if (!signIn) return;
    log.info("cancelling the ChatGPT sign-in");
    await signIn.run.cancel();
  }

  /** "Sign in with ChatGPT" on the error screen: on success the launch
   *  starts again; otherwise the error screen comes back with the reason. */
  async function signInFromScreen(): Promise<void> {
    const back = signInScreen;
    if (signIn?.url) showScreen(signInWaitingScreen());
    else {
      // Cancel works before the link too: a slow or stuck core start.
      signInProgress = {
        ...progressScreen("starting_sign_in"),
        actions: ["cancel_sign_in"],
      };
      showScreen(signInProgress);
    }
    const r = await signInNow(true);
    signInProgress = null;
    if (quitState !== "none") return;
    if (r.ok) return launchLocked();
    const line = signInFailureLine(r.code, r.message);
    if (back)
      showScreen(line ? { ...back, lines: [...back.lines, line] } : back);
  }

  const BUSY = { ok: false as const, code: "busy", message: "" };

  /** Sign-out from the page: asks first when work runs, as Restart does. */
  async function signOutFromPage(): Promise<SignOutOutcome> {
    if (quitState !== "none" || signIn || signingOut) return BUSY;
    if (!evosci)
      return {
        ok: false,
        code: "internal_error",
        message: "EvoSci was not found.",
      };
    signingOut = true;
    try {
      if (!(await confirmStop("sign_out")))
        return { ok: false, code: "cancelled", message: "" };
      if (quitState !== "none" || signIn) return BUSY;
      return await deps.signOut(evosci);
    } finally {
      signingOut = false;
    }
  }

  // --- Status page actions ---------------------------------------------------

  /** Saves one config key with `EvoSci config set`; true when it worked. */
  async function setConfig(key: string, value: string): Promise<boolean> {
    if (!evosci) return false;
    const r = await deps.runCollect(
      evosci,
      ["config", "set", key, value],
      folders.dataDir,
      60_000
    );
    log.info(`EvoSci config set ${key}: exit ${r.code} ${r.stdout.join(" ")}`);
    if (r.code === 0) return true;
    const s = screen;
    if (s.kind === "error")
      showScreen({
        ...s,
        lines: [
          ...s.lines,
          `Could not save ${key}: ${
            r.stdout.join(" ") || "EvoSci config set failed"
          }`,
        ],
      });
    return false;
  }

  /** Runs an action from the error screen's buttons. */
  async function act(id: ActionId, arg: unknown): Promise<void> {
    const s = screen as ErrorScreen;
    switch (id) {
      case "retry":
        return launch();
      case "restart_ui":
        return exclusive(async () => (ready ? showUiLocked() : launchLocked()));
      case "set_port": {
        const port = Number(arg);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return;
        return exclusive(async () => {
          if (await setConfig("langgraph_dev_port", String(port)))
            await launchLocked();
        });
      }
      case "choose_folder": {
        const folder = await deps.chooseFolder("Choose a folder for your work");
        if (!folder) return;
        return exclusive(async () => {
          if (await setConfig("default_workdir", folder)) await launchLocked();
        });
      }
      case "copy_command":
        if (s.command) deps.copyText(s.command);
        return;
      case "open_logs":
        deps.openPath(log.folder);
        return;
      case "open_config":
        deps.openPath(folders.configDir);
        return;
      case "open_crash":
        if (s.crashReport) deps.showItemInFolder(s.crashReport);
        return;
      case "quit":
        return requestQuit();
      case "mirror_cn":
      case "mirror_default": {
        const answer = answerMirror;
        answerMirror = null;
        answer?.(id === "mirror_cn");
        return;
      }
      case "retry_cn":
        // Remembered: kept as the mirror answer, and setup saves `mirror: cn`.
        deps.keepMirror(true);
        preferCn = true;
        return launch();
      case "continue":
        skipSetup = true;
        return launch();
      case "update":
      case "install_copy": {
        const answer = answerUpdate;
        answerUpdate = null;
        answer?.();
        return;
      }
      case "cancel_update":
        if (step?.kind === "update" && step.cancelNow?.())
          log.info("update cancelled from the waiting screen");
        return;
      case "sign_in":
        return exclusive(signInFromScreen);
      case "use_api_key":
        return exclusive(async () => {
          if (await setConfig("openai_auth_mode", "api_key"))
            await launchLocked();
        });
      // Outside `exclusive`, which the sign-in holds while it waits.
      case "open_sign_in_page":
        if (signIn?.url) deps.openExternal(signIn.url);
        return;
      case "copy_sign_in_link":
        if (signIn?.url) deps.copyText(signIn.url);
        return;
      case "cancel_sign_in":
        void signIn?.run.cancel();
        return;
    }
  }

  return {
    attachWindow: (w) => void (win = w),
    start: (loginPath) => {
      // A shell profile can take seconds, up to the time limit of each shell.
      showScreen(loginPath ? progressScreen("reading_path") : screen);
      // Also when the launch stops on the status page: `core_too_new` tells
      // the user to update the app.
      deps.appUpdate?.start();
      // The wait counts as part of the launch, so a restart from the menu
      // meanwhile does not launch ahead of it.
      void exclusive(async () => {
        try {
          const path = await loginPath;
          if (path) {
            // The UI server's environment is built from the app's own, the
            // EvoSci children's from childEnv, which also is where EvoSci
            // and uv are looked for.
            deps.env.PATH = path;
            deps.childEnv.PATH = path;
          }
        } catch (e) {
          log.warn(`before the launch: ${e}`);
        }
        if (quitState === "none") await launchLocked();
      });
    },
    launch,
    restartBackend,
    restartFromPage,
    restartToUpdate,
    requestQuit,
    act,
    nativeError,
    crashReport,
    secondInstance,
    closePasses: () =>
      exiting &&
      (quitBegun || !(awaitingInstall && deps.platform === "darwin")),
    quitBegan: () => {
      if (!exiting || deps.platform !== "darwin" || quitBegun) return;
      quitBegun = true;
      if (!awaitingInstall) return;
      // The quit for an update ends the app within moments. If the app
      // still runs after a wait counted from here (not from the install: the
      // quit may begin late in that wait), the quit failed after it closed
      // the window, and left alone the app would run on with a Dock icon
      // that does nothing. It ends; the system installs what it holds once
      // the app has ended. No relaunch, also after a click on the Dock
      // icon: the app would start under that install.
      const attempt = installAttempt;
      void (deps.installWait ?? defaultInstallWait)().then(() => {
        if (attempt !== installAttempt || !exiting) return;
        log.warn("restart to update: the quit did not end the app; exiting");
        relaunchAfterExit = false;
        exitNow();
      });
    },
    closeWindow: () => {
      if (deps.platform !== "darwin") return void requestQuit();
      log.info("window closed: hidden, the app keeps running");
      win?.hide();
    },
    windowShown: () => void (windowWasShown = true),
    activate: () => {
      if (!windowWasShown) return;
      log.info("activated (the Dock icon, or the app opened again)");
      secondInstance();
    },
    querySessionEnd: (reasons) => {
      sessionEnd.queried();
      log.info(`query-session-end (${reasons.join(",")})`);
    },
    endOfSession,
    get screen() {
      return screen;
    },
    uiOrigin,
    backendUrlFor: (senderOrigin) =>
      fromUi(senderOrigin) && ready ? ready.url : null,
    defaultFolderFor: (senderOrigin) =>
      fromUi(senderOrigin) ? defaultFolderOrNull() : null,
    projectFoldersFor: (senderOrigin) => {
      if (!fromUi(senderOrigin)) return null;
      const folder = defaultFolderOrNull();
      return {
        default: folder ? folderKey(folder) : null,
        launch: lastUiKey,
      };
    },
    pickFolderFor: async (senderOrigin, defaultPath) => {
      if (!fromUi(senderOrigin)) {
        log.warn(`folder dialog refused for the origin ${senderOrigin}`);
        return null;
      }
      if (defaultPath !== undefined && typeof defaultPath !== "string")
        return null;
      return pickFolder(defaultPath);
    },
    updateChanged: (state) => {
      log.info(`app update: ${JSON.stringify(state)}`);
      win?.sendUpdate(state, offerNow(state));
    },
    updateFor: (senderOrigin, statusPage) =>
      (statusPage || fromUi(senderOrigin)) && deps.appUpdate
        ? deps.appUpdate.state
        : { kind: "none" },
    updateOfferFor: (statusPage) =>
      statusPage && deps.appUpdate ? offerNow(deps.appUpdate.state) : null,
    downloadUpdateFor: (senderOrigin, statusPage) => {
      if (!statusPage && !fromUi(senderOrigin)) {
        log.warn(`update download refused for the origin ${senderOrigin}`);
        return;
      }
      const update = deps.appUpdate;
      if (!update) return;
      // No download of an update the app could not install. The status page
      // disabled its button for the click: the offer goes to it again.
      if (
        update.state.kind === "available" &&
        deps.canReplaceApp?.() === false
      ) {
        cannotReplace();
        sendUpdateOffer();
      } else update.download();
    },
    restartToUpdateFor: async (senderOrigin, statusPage) => {
      if (statusPage || fromUi(senderOrigin)) return restartToUpdate();
      log.warn(`restart to update refused for the origin ${senderOrigin}`);
      return { ok: false, code: "not_allowed" };
    },
    restartFor: async (senderOrigin) => {
      if (fromUi(senderOrigin)) return restartFromPage();
      log.warn(`restart refused for the origin ${senderOrigin}`);
      return { ok: false, code: "not_allowed" };
    },
    chatgptSignInFor: async (senderOrigin) => {
      if (!fromUi(senderOrigin)) {
        log.warn(`chatgpt sign-in refused for the origin ${senderOrigin}`);
        return { ok: false, code: "not_allowed", message: "" };
      }
      // A sign-out being asked about would remove the new sign-in.
      if (quitState !== "none" || signingOut) return BUSY;
      return signInNow(false);
    },
    cancelChatgptSignInFor: (senderOrigin) => {
      if (fromUi(senderOrigin)) void signIn?.run.cancel();
    },
    chatgptRunningFor: (senderOrigin) => fromUi(senderOrigin) && !!signIn,
    waitChatgptSignInFor: async (senderOrigin) =>
      fromUi(senderOrigin) && signIn ? signIn.done : null,
    chatgptSignOutFor: async (senderOrigin) => {
      if (!fromUi(senderOrigin)) {
        log.warn(`chatgpt sign-out refused for the origin ${senderOrigin}`);
        return { ok: false, code: "not_allowed", message: "" };
      }
      return signOutFromPage();
    },
    get exiting() {
      return exiting;
    },
    get quitState() {
      return quitState;
    },
  };
}
