import path from "node:path";

import type { SavedState } from "@0xp/panio/hal";

import type { BoardId } from "#boards";

import { PageBundler, type PagesUpdate } from "./page-bundler.ts";
import { ProjectWatcher } from "./project-watcher.ts";
import { hasWifi } from "./project.ts";
import type {
  HttpServerEvent,
  JsonSimEvent,
  SimProject,
  SimSnapshot,
  SimulatorOptions,
  VirtualHttpPorts,
  WifiRoute,
} from "./types.ts";
import type {
  AppErrorMessage,
  AssetsChangedMessage,
  PagesMessage,
  SavedMessage,
  ShutDownMessage,
  SimCommand,
  SimulatorListener,
  SimulatorMessage,
  SnapshotResponse,
  StartRequest,
  WorkerMessage,
  WorkerRequest,
} from "./worker-protocol.ts";

const BOOT_DEADLINE_MS = 5000;
/** Below the 5 s that `bun test` gives a test, which would end it without a reason. */
const SERVER_DEADLINE_S = 4;
/** An app that blocks its worker cannot answer. */
const SHUT_DOWN_DEADLINE_MS = 500;
/** Preferred over any free port when the app asks for one that needs privileges. */
export const DEFAULT_HTTP_PORT = 8080;
const STOPPED = "the simulation was stopped";
const NO_SERVER = `the app has not started an HTTP server within ${SERVER_DEADLINE_S} s`;
const STEPPED_HINT = 'With `clock: "stepped"`, time only moves when you send `step`';
const BOOT_OVERDUE = `the app has been loading for ${BOOT_DEADLINE_MS} ms: does an endless loop or an \`await\` at the top level of a module block it?`;

interface Boot {
  readonly settle: (failure?: Error) => void;
  /** Stopped while the app waits for its pages. */
  deadline: Timer;
}

interface SnapshotRequest {
  readonly resolve: (snapshot: SimSnapshot) => void;
  readonly reject: (error: Error) => void;
}

/** Does nothing if the worker has been replaced in the meantime. */
function sendPages(worker: Worker | undefined, update: PagesUpdate): void {
  const message: PagesMessage = { type: "pages", ...update };
  worker?.postMessage(message, []);
}

/** Runs an unmodified Panio project in a worker, which every reload replaces. */
export class Simulator {
  readonly #options: SimulatorOptions;
  readonly #projectRoot: string;
  readonly #listeners = new Set<SimulatorListener>();
  /** A reload passes the unanswered ones on to the next worker. */
  readonly #requests = new Map<number, SnapshotRequest>();
  #lastRequestId = 0;
  /** Outlast reloads, so that they also answer what the app requests while it starts. */
  readonly #wifiRoutes = new Map<string, WifiRoute>();
  readonly #saved = new Map<BoardId, SavedState>();
  /** Wins over the board in the config. */
  #board: BoardId | undefined;
  #project: SimProject | undefined;
  #worker: Worker | undefined;
  /** Settles once the last worker is gone, and its ports with it. */
  #exited: Promise<void> | undefined;
  /** Shared by all who ask for a launch until the last of them has got it. */
  #launching: Promise<void> | undefined;
  /** A launch was asked for that has not begun. */
  #isStale = false;
  /** Set while the app is being loaded. */
  #boot: Boot | undefined;
  /** Of the running HTTP server. */
  #serverUrl: string | undefined;
  /** Why the app failed before its HTTP server was up. */
  #serverFailure: string | undefined;
  /** Woken by a launch, an app that fails and a server that is up. */
  readonly #serverWaits = new Set<() => void>();
  /** Of the last HTTP server, so that its URL outlasts reloads. */
  #httpPort: number | undefined;
  /** Set while a worker is asked to stop. */
  #onShutDown: (() => void) | undefined;
  #hasStarted = false;
  #stopped = false;
  #appError: AppErrorMessage | undefined;
  #webError: AppErrorMessage | undefined;
  readonly #bundler: PageBundler;
  /** Of the public files that have changed together with the app, for the next pages. */
  readonly #publicPaths: string[] = [];
  #watcher: ProjectWatcher | undefined;

  private constructor(options: SimulatorOptions) {
    this.#options = options;
    this.#projectRoot = path.resolve(options.projectRoot ?? ".");
    this.#board = options.board;
    this.#bundler = new PageBundler(this.#projectRoot);
    if (options.onMessage !== undefined) {
      this.#listeners.add(options.onMessage);
    }
  }

  /**
   * Resolves once the app is loaded, or has failed to load with an `app_error`. Rejects when there
   * is no board to simulate.
   */
  static async start(options: SimulatorOptions = {}): Promise<Simulator> {
    const sim = new Simulator(options);
    try {
      await sim.#launch();
    } catch (error) {
      await sim.stop();
      throw error;
    }
    sim.#hasStarted = true;
    return sim;
  }

  /** Board and entry module of the last valid config; `undefined` if loading it never ends. */
  get project(): SimProject | undefined {
    return this.#project;
  }

  /** The latest error of the running app. */
  get appError(): AppErrorMessage | undefined {
    return this.#appError;
  }

  /** The latest error of the app and that of its pages, as long as they last. */
  get errors(): readonly AppErrorMessage[] {
    return [this.#appError, this.#webError].filter((error) => error !== undefined);
  }

  /** Streams every later message; `snapshot` has the state so far. */
  subscribe(listener: SimulatorListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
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

  /**
   * URL of the HTTP server of the app, without a slash at the end. Waits until the server is up.
   * Rejects if the app fails before that, if the simulator is stopped, or after 4 s.
   */
  async serverUrl(): Promise<string> {
    let deadline: Timer | undefined;
    const overdue = new Promise<never>((_, reject) => {
      const isStepped = this.#options.clock === "stepped";
      const error = new Error(isStepped ? `${NO_SERVER}. ${STEPPED_HINT}` : NO_SERVER);
      deadline = setTimeout(() => reject(error), SERVER_DEADLINE_S * 1000);
    });
    try {
      return await Promise.race([this.#findServer(), overdue]);
    } finally {
      clearTimeout(deadline);
    }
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

  /** Final: later reloads do nothing. Can be called again. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#watcher?.close();
    await this.#launch();
    this.#rejectRequests(STOPPED);
    this.#listeners.clear();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop();
  }

  async #findServer(): Promise<string> {
    while (true) {
      await this.#launching;
      if (this.#stopped) {
        throw new Error(STOPPED);
      }
      if (this.#serverFailure !== undefined) {
        throw new Error(`the app has no HTTP server: ${this.#serverFailure}`);
      }
      if (this.#serverUrl !== undefined) {
        return this.#serverUrl;
      }
      await new Promise<void>((resolve) => void this.#serverWaits.add(resolve));
    }
  }

  #wakeServerWaits(): void {
    for (const wake of this.#serverWaits) {
      wake();
    }
    this.#serverWaits.clear();
  }

  #keepRoute({ method, url, status, body }: SimCommand<"wifiMockHttp">): void {
    this.#wifiRoutes.set(`${method} ${url}`, { method, url, reply: { status, body } });
  }

  /** Replaces the worker, or only closes it after `stop`. A launch that still runs starts over. */
  async #launch(): Promise<void> {
    this.#isStale = true;
    this.#finishBoot()?.settle();
    this.#launching ??= this.#launchLatest();
    this.#wakeServerWaits();
    await this.#launching;
  }

  async #launchLatest(): Promise<void> {
    let failure: Error | undefined;
    try {
      while (this.#isStale) {
        this.#isStale = false;
        await this.#closeWorker();
        failure = this.#isStale || this.#stopped ? undefined : await this.#startWorker();
      }
    } finally {
      this.#launching = undefined;
    }
    if (failure !== undefined) {
      throw failure;
    }
  }

  /** Resolves once the app is loaded, or to the reason why there is no board. */
  async #startWorker(): Promise<Error | undefined> {
    this.#appError = undefined;
    this.#webError = undefined;
    this.#serverUrl = undefined;
    this.#serverFailure = undefined;
    this.#worker = this.#spawn();
    this.#postStart();
    for (const requestId of this.#requests.keys()) {
      this.#post({ type: "snapshot", requestId });
    }
    return new Promise((settle) => {
      this.#boot = { settle, deadline: this.#startDeadline() };
    });
  }

  #startDeadline(): Timer {
    return setTimeout(() => this.#onOverdue(), BOOT_DEADLINE_MS);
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
    this.#exited = new Promise((resolve) => {
      worker.addEventListener("close", ({ code }) => {
        resolve();
        whileCurrent(() => this.#onExit(`the app exited with code ${code}`));
      });
    });
    return worker;
  }

  async #closeWorker(): Promise<void> {
    if (this.#worker !== undefined) {
      await this.#shutDown();
    }
    const worker = this.#worker;
    this.#worker = undefined;
    worker?.terminate();
    await this.#exited;
  }

  /** Lets the worker close its connections, unless the app blocks it. */
  async #shutDown(): Promise<void> {
    await new Promise<void>((resolve) => {
      const deadline = setTimeout(resolve, SHUT_DOWN_DEADLINE_MS);
      this.#onShutDown = () => {
        clearTimeout(deadline);
        resolve();
      };
      this.#post({ type: "shutDown" });
    });
    this.#onShutDown = undefined;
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

  /** Between two workers there is nobody to tell, but the next one answers open requests. */
  #post(message: WorkerRequest): void {
    if (this.#worker === undefined && this.#launching === undefined) {
      throw new Error("the simulation is not running");
    }
    this.#worker?.postMessage(message, []);
  }

  #postStart(): void {
    const { entry, clock = "realtime", autoDevices = true, liveReload = false } = this.#options;
    this.#post({
      type: "start",
      saved: this.#saved,
      projectRoot: this.#projectRoot,
      clock,
      autoDevices,
      liveReload,
      wifiRoutes: [...this.#wifiRoutes.values()],
      http: this.#httpPorts(),
      ...(entry !== undefined && { entry }),
      ...this.#boards(),
    });
  }

  #boards(): Pick<StartRequest, "board" | "fallbackBoard"> {
    const board = this.#board;
    const fallbackBoard = this.#project && (board ?? this.#project.boardId);
    return {
      ...(board !== undefined && { board }),
      ...(fallbackBoard !== undefined && { fallbackBoard }),
    };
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
        this.#finishBoot()?.settle(new Error(message.message));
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

  #onEvent(message: JsonSimEvent | AssetsChangedMessage | ShutDownMessage | SavedMessage): void {
    if (message.type === "saved") {
      this.#saved.set(message.boardId, message.values);
      return;
    }
    if (message.type === "shut_down") {
      this.#onShutDown?.();
      return;
    }
    if (message.type === "assets_changed") {
      this.#webError = undefined;
    }
    if (message.type === "http_server") {
      this.#onServer(message);
    }
    this.#emit(message);
  }

  #onServer({ port, url }: HttpServerEvent): void {
    this.#serverUrl = url ?? undefined;
    if (url !== null) {
      this.#httpPort = port;
      this.#wakeServerWaits();
    }
  }

  #answer({ requestId, snapshot }: SnapshotResponse): void {
    this.#requests.get(requestId)?.resolve(snapshot);
    this.#requests.delete(requestId);
  }

  #configure(project: SimProject): void {
    const previous = this.#project && { ...this.#project, boardId: project.boardId };
    this.#project = project;
    if (this.#options.watch === true && !this.#stopped && !Bun.deepEquals(project, previous)) {
      this.#watcher?.close();
      this.#watcher = new ProjectWatcher({
        projectRoot: this.#projectRoot,
        project,
        onPages: (publicPaths) => void this.#updatePages(publicPaths),
        onChange: (publicPaths) => {
          this.#publicPaths.push(...publicPaths);
          void this.reload();
        },
        onError: ({ message }) => this.#onError({ type: "app_error", source: "command", message }),
      });
    }
    if (hasWifi(project.boardId)) {
      void this.#sendFirstPages(project);
    }
  }

  /** The app cannot finish loading before that, however long it takes. */
  async #sendFirstPages({ webDir }: SimProject): Promise<void> {
    const [worker, boot] = [this.#worker, this.#boot];
    clearTimeout(boot?.deadline);
    sendPages(worker, await this.#bundler.update(webDir, this.#publicPaths.splice(0)));
    if (boot !== undefined && boot === this.#boot) {
      boot.deadline = this.#startDeadline();
    }
  }

  async #updatePages(publicPaths: readonly string[]): Promise<void> {
    if (this.#project === undefined || !hasWifi(this.#project.boardId)) {
      return;
    }
    const worker = this.#worker;
    const update = await this.#bundler.update(this.#project.webDir, publicPaths);
    if (update.paths.length > 0 || update.pages.error !== undefined) {
      sendPages(worker, update);
    }
  }

  #onBooted(snapshot: SimSnapshot): void {
    /* A worker that is being replaced may still finish loading its app. */
    if (this.#onShutDown !== undefined) {
      return;
    }
    const boot = this.#finishBoot();
    if (this.#appError?.message === BOOT_OVERDUE) {
      this.#appError = undefined;
    }
    if (this.#hasStarted) {
      this.#emit({ type: "reloaded", boardId: snapshot.board.id });
    }
    for (const error of this.errors) {
      this.#emit(error);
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
    this.#serverUrl = undefined;
    this.#onShutDown?.();
    this.#finishBoot()?.settle();
    this.#onError({ type: "app_error", source: "app", message });
    this.#rejectRequests(message);
  }

  /** `#onBooted` reports errors of an app that is still being loaded, after `reloaded`. */
  #onError(error: AppErrorMessage): void {
    if (error.source === "app") {
      this.#appError = error;
      if (this.#serverUrl === undefined) {
        this.#serverFailure ??= error.message;
        this.#wakeServerWaits();
      }
    } else if (error.source === "web") {
      this.#webError = error;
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

  #emit(message: SimulatorMessage): void {
    for (const listener of this.#listeners) {
      listener(message);
    }
  }
}
