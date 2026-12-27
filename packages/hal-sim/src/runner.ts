import path from "node:path";

import type { BoardId } from "#boards";

import { ProjectWatcher } from "./project-watcher.ts";
import type {
  HttpServerState,
  JsonSimEvent,
  SimProject,
  SimRunnerOptions,
  SimSnapshot,
  VirtualHttpPorts,
  WifiRoute,
} from "./types.ts";
import type {
  AppErrorMessage,
  RunnerListener,
  RunnerMessage,
  ShutDownMessage,
  SimCommand,
  SnapshotResponse,
  WorkerMessage,
  WorkerRequest,
} from "./worker-protocol.ts";

const BOOT_DEADLINE_MS = 5000;
/** An app that blocks its worker cannot answer. */
const SHUT_DOWN_DEADLINE_MS = 500;
/** Preferred over any free port when the app asks for one that needs privileges. */
export const DEFAULT_HTTP_PORT = 8080;
const BOOT_OVERDUE = `the app has been loading for ${BOOT_DEADLINE_MS} ms: does an endless loop or an \`await\` at the top level of a module block it?`;

interface Boot {
  readonly settle: () => void;
  readonly fail: (error: Error) => void;
  readonly deadline: Timer;
}

interface SnapshotRequest {
  readonly resolve: (snapshot: SimSnapshot) => void;
  readonly reject: (error: Error) => void;
}

/** Runs an unmodified Panio project in a worker, which every reload replaces. */
export class SimRunner {
  readonly #options: SimRunnerOptions;
  readonly #projectRoot: string;
  readonly #listeners = new Set<RunnerListener>();
  /** A reload passes the unanswered ones on to the next worker. */
  readonly #requests = new Map<number, SnapshotRequest>();
  #lastRequestId = 0;
  /** Outlast reloads, so that they also answer what the app requests while it starts. */
  readonly #wifiRoutes = new Map<string, WifiRoute>();
  /** Wins over the board in the config. */
  #board: BoardId | undefined;
  #project: SimProject | undefined;
  #worker: Worker | undefined;
  /** Set while the app is being loaded. */
  #boot: Boot | undefined;
  #isServingHttp = false;
  /** Of the last HTTP server, so that its URL outlasts reloads. */
  #httpPort: number | undefined;
  readonly #shutDownListeners = new Set<() => void>();
  #hasStarted = false;
  #stopped = false;
  #appError: AppErrorMessage | undefined;
  #watcher: ProjectWatcher | undefined;

  constructor(options: SimRunnerOptions = {}) {
    this.#options = options;
    this.#projectRoot = path.resolve(options.projectRoot ?? ".");
    this.#board = options.board;
    if (options.onMessage !== undefined) {
      this.#listeners.add(options.onMessage);
    }
  }

  /** Board and entry module of the last valid config; `undefined` before `start`. */
  get project(): SimProject | undefined {
    return this.#project;
  }

  /** The latest error of the running app. */
  get appError(): AppErrorMessage | undefined {
    return this.#appError;
  }

  /** Streams every later message; `snapshot` has the state so far. */
  subscribe(listener: RunnerListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Resolves once the app is loaded, or has failed to load with an `app_error`. Rejects when there
   * is no board to simulate.
   */
  async start(): Promise<void> {
    await this.#launch();
    this.#hasStarted = true;
  }

  /** Restarts the app from its current sources. Observers get `reloaded` and a new `snapshot`. */
  async reload(): Promise<void> {
    await this.#launch();
  }

  /** Restarts the app on another board. */
  async switchBoard(boardId: BoardId): Promise<void> {
    this.#board = boardId;
    await this.#launch();
  }

  async snapshot(): Promise<SimSnapshot> {
    this.#lastRequestId += 1;
    const requestId = this.#lastRequestId;
    this.#post({ type: "snapshot", requestId });
    return new Promise((resolve, reject) => {
      this.#requests.set(requestId, { resolve, reject });
    });
  }

  /** A command that the board rejects is reported as an `app_error`. */
  async send(command: SimCommand): Promise<void> {
    if (command.type === "reload") {
      await this.reload();
    } else if (command.type === "switchBoard") {
      await this.switchBoard(command.boardId);
    } else {
      if (command.type === "wifiMockHttp") {
        this.#keepRoute(command);
      }
      this.#post(command);
    }
  }

  /** Final: later reloads do nothing. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#watcher?.close();
    await this.#closeHttpServer();
    this.#terminate();
    this.#rejectRequests("the simulation was stopped");
    this.#listeners.clear();
  }

  #keepRoute({ method, url, status, body }: SimCommand<"wifiMockHttp">): void {
    this.#wifiRoutes.set(`${method} ${url}`, { method, url, reply: { status, body } });
  }

  async #launch(): Promise<void> {
    await this.#closeHttpServer();
    if (this.#stopped) {
      return;
    }
    this.#terminate();
    this.#appError = undefined;
    this.#worker = this.#spawn();
    this.#postStart();
    for (const requestId of this.#requests.keys()) {
      this.#post({ type: "snapshot", requestId });
    }
    await new Promise<void>((settle, fail) => {
      const deadline = setTimeout(() => this.#onOverdue(), BOOT_DEADLINE_MS);
      this.#boot = { settle, fail, deadline };
    });
  }

  #spawn(): Worker {
    const worker = new Worker(new URL("sim-worker.ts", import.meta.url));
    const whileCurrent = (handle: () => void): void => {
      if (this.#worker === worker) {
        handle();
      }
    };
    worker.addEventListener("message", (event: MessageEvent<WorkerMessage>) =>
      whileCurrent(() => this.#receive(event.data)),
    );
    worker.addEventListener("error", ({ message }) => whileCurrent(() => this.#onExit(message)));
    worker.addEventListener("close", ({ code }) =>
      whileCurrent(() => this.#onExit(`the app exited with code ${code}`)),
    );
    return worker;
  }

  /** The port of a terminated worker stays taken for a moment, so its server is stopped first. */
  async #closeHttpServer(): Promise<void> {
    if (!this.#isServingHttp) {
      return;
    }
    await new Promise<void>((resolve) => {
      const deadline = setTimeout(resolve, SHUT_DOWN_DEADLINE_MS);
      this.#shutDownListeners.add(() => {
        clearTimeout(deadline);
        resolve();
      });
      this.#post({ type: "shutDown" });
    });
  }

  #onShutDown(): void {
    this.#isServingHttp = false;
    for (const listener of this.#shutDownListeners) {
      listener();
    }
    this.#shutDownListeners.clear();
  }

  #trackHttpServer({ running, port }: HttpServerState): void {
    this.#isServingHttp = running;
    if (running) {
      this.#httpPort = port;
    }
  }

  #terminate(): void {
    this.#worker?.terminate();
    this.#worker = undefined;
    this.#onShutDown();
    this.#finishBoot()?.settle();
  }

  #finishBoot(): Boot | undefined {
    const boot = this.#boot;
    clearTimeout(boot?.deadline);
    this.#boot = undefined;
    return boot;
  }

  #httpPorts(): VirtualHttpPorts {
    const { httpPort: port } = this.#options;
    const preferredPort = this.#httpPort ?? (port === undefined ? DEFAULT_HTTP_PORT : 0);
    return { preferredPort, ...(port !== undefined && { port }) };
  }

  #post(message: WorkerRequest): void {
    if (this.#worker === undefined) {
      throw new Error("the simulation is not running");
    }
    this.#worker.postMessage(message, []);
  }

  #postStart(): void {
    const { entry, clock = "realtime", autoDevices = true } = this.#options;
    const board = this.#board;
    const fallbackBoard = this.#project && (board ?? this.#project.boardId);
    this.#post({
      type: "start",
      projectRoot: this.#projectRoot,
      clock,
      autoDevices,
      wifiRoutes: [...this.#wifiRoutes.values()],
      http: this.#httpPorts(),
      ...(board !== undefined && { board }),
      ...(entry !== undefined && { entry }),
      ...(fallbackBoard !== undefined && { fallbackBoard }),
    });
  }

  #receive(message: WorkerMessage): void {
    switch (message.type) {
      case "configured": {
        this.#configure(message.project);
        break;
      }
      case "booted": {
        this.#onBooted(message.snapshot);
        break;
      }
      case "start_failed": {
        this.#finishBoot()?.fail(new Error(message.message));
        break;
      }
      case "snapshot_response": {
        this.#answer(message);
        break;
      }
      case "app_error": {
        this.#onError(message);
        break;
      }
      default: {
        this.#onEvent(message);
      }
    }
  }

  #onEvent(message: JsonSimEvent | ShutDownMessage): void {
    if (message.type === "shut_down") {
      this.#onShutDown();
      return;
    }
    if (message.type === "http_server") {
      this.#trackHttpServer(message);
    }
    this.#emit(message);
  }

  #answer({ requestId, snapshot }: SnapshotResponse): void {
    this.#requests.get(requestId)?.resolve(snapshot);
    this.#requests.delete(requestId);
  }

  #configure(project: SimProject): void {
    const { entry, api } = project;
    const { assetsDir } = api;
    const hasMoved = entry !== this.#project?.entry || assetsDir !== this.#project.api.assetsDir;
    this.#project = project;
    if (hasMoved && this.#options.watch !== false) {
      this.#watcher?.close();
      this.#watcher = new ProjectWatcher({
        projectRoot: this.#projectRoot,
        entry,
        assetsDir,
        onAssets: (files) => this.#onAssets(files, assetsDir),
        onChange: () => void this.reload(),
        onError: ({ message }) => this.#onError({ type: "app_error", source: "command", message }),
      });
    }
  }

  #onAssets(files: readonly string[], assetsDir: string): void {
    const paths = files.map((file) => file.slice(assetsDir.length).replaceAll("\\", "/"));
    this.#emit({ type: "assets_changed", paths });
  }

  #onBooted(snapshot: SimSnapshot): void {
    const boot = this.#finishBoot();
    if (this.#appError?.message === BOOT_OVERDUE) {
      this.#appError = undefined;
    }
    if (this.#hasStarted) {
      this.#emit({ type: "reloaded", boardId: snapshot.board.id });
    }
    if (this.#appError !== undefined) {
      this.#emit(this.#appError);
    }
    if (this.#hasStarted) {
      this.#emit({ type: "snapshot", snapshot });
    }
    boot?.settle();
  }

  #onOverdue(): void {
    this.#finishBoot()?.settle();
    this.#onError({ type: "app_error", source: "app", message: BOOT_OVERDUE });
  }

  #onExit(message: string): void {
    this.#worker = undefined;
    this.#onShutDown();
    this.#finishBoot()?.settle();
    this.#onError({ type: "app_error", source: "app", message });
    this.#rejectRequests(message);
  }

  /** `#onBooted` reports errors of an app that is still being loaded, after `reloaded`. */
  #onError(error: AppErrorMessage): void {
    if (error.source === "app") {
      this.#appError = error;
    }
    if (error.source === "command" || this.#boot === undefined) {
      this.#emit(error);
    }
  }

  #rejectRequests(reason: string): void {
    for (const { reject } of this.#requests.values()) {
      reject(new Error(reason));
    }
    this.#requests.clear();
  }

  #emit(message: RunnerMessage): void {
    for (const listener of this.#listeners) {
      listener(message);
    }
  }
}

/** Starts a project without the workbench. */
export async function startSimProject(options: SimRunnerOptions = {}): Promise<SimRunner> {
  const runner = new SimRunner(options);
  try {
    await runner.start();
  } catch (error) {
    await runner.stop();
    throw error;
  }
  return runner;
}
