import { publicDirectory } from "#web";

import { AutoDevices } from "./auto-devices.ts";
import { EMPTY_SITE } from "./http-server.ts";
import { LiveReload } from "./live-reload.ts";
import { hasWifi, loadHttpSite, resolveProject } from "./project.ts";
import { resolvePackagesDir } from "./sim-packages.ts";
import { type SimController, createSimBoard } from "./sim.ts";
import type { HttpSite, SimBoard, SimProject, SitePages } from "./types.ts";
import {
  type HostMessage,
  type PagesMessage,
  type SimCommand,
  type StartRequest,
  type WorkerCommandType,
  type WorkerMessage,
  type WorkerRequest,
  errorMessage,
  toJsonEvent,
} from "./worker-protocol.ts";

interface Simulated {
  readonly sim: SimController;
  readonly autoDevices: AutoDevices;
  /** Absent when the config is invalid. */
  readonly project: SimProject | undefined;
}

type LaunchPlan = Pick<SimProject, "boardId"> & Pick<Simulated, "project">;

type CommandHandler<Type extends WorkerCommandType> = (
  simulated: Simulated,
  command: SimCommand<Type>,
) => void | Promise<void>;

const HANDLERS: { readonly [Type in WorkerCommandType]: CommandHandler<Type> } = {
  setPin: ({ sim }, { pin, high }) => sim.setPin(pin, high),
  releasePin: ({ sim }, { pin }) => sim.releasePin(pin),
  pulsePin: ({ sim }, { pin, high, durationMs }) => sim.pulsePin(pin, high, durationMs),
  setAdc: ({ sim }, { pin, value }) => sim.setAdc(pin, value),
  setBme280: ({ autoDevices }, { deviceId, reading }) => autoDevices.setBme280(deviceId, reading),
  setMpu6050: ({ sim }, { deviceId, reading }) => sim.setMpu6050(deviceId, reading),
  setDs3231: ({ sim }, { deviceId, time, timeLost }) => sim.setDs3231(deviceId, time, timeLost),
  setIna219: ({ sim }, { deviceId, reading }) => sim.setIna219(deviceId, reading),
  setIna226: ({ sim }, { deviceId, reading }) => sim.setIna226(deviceId, reading),
  setIna3221: ({ sim }, { deviceId, channel, reading }) =>
    sim.setIna3221(deviceId, channel, reading),
  setMt6701: ({ sim }, { deviceId, degrees }) => sim.setMt6701(deviceId, degrees),
  setAs5600: ({ sim }, { deviceId, degrees, magnet }) => sim.setAs5600(deviceId, degrees, magnet),
  setAds1115: ({ sim }, { deviceId, channel, volts }) => sim.setAds1115(deviceId, channel, volts),
  injectUartRx: ({ sim }, { busId = 0, text = "", bytes = new TextEncoder().encode(text) }) =>
    sim.injectUartRx(busId, Uint8Array.from(bytes)),
  pause: ({ sim }) => sim.pause(),
  resume: ({ sim }) => sim.resume(),
  step: async ({ sim }, { ms }) => {
    await sim.advance(ms);
    sim.reportClock();
  },
  setSpeed: ({ sim }, { speed }) => sim.setSpeed(speed),
  wifiDrop: ({ sim }) => sim.dropWifi(),
  wifiStopAp: async ({ sim }) => sim.stopWifiAp(),
  wifiSetRssi: ({ sim }, { rssi }) => sim.configureWifi({ rssi }),
  wifiMockHttp: ({ sim }, { method, url, status, body }) =>
    sim.setWifiRoute(method, url, { status, body }),
  bleConnect: ({ sim }) => sim.bleConnect(),
  bleDisconnect: ({ sim }) => sim.bleDisconnect(),
  bleWrite: ({ sim }, { charId, value }) => sim.bleWrite(charId, value),
};

/** An entry module takes longer only if it waits at its top level, maybe for its HTTP server. */
const ENTRY_PATIENCE_MS = 50;

/** Set by the first message; the later ones wait for it. */
let simulated: Promise<Simulated> | undefined;
/** Resolves to `false` on failure. Set before the app can start its HTTP server. */
let entryLoaded: Promise<boolean> | undefined;
let appSite: Promise<HttpSite> | undefined;
let pages: SitePages = { files: [], version: 0 };
let onPages: (() => void) | undefined;
const firstPages = new Promise<void>((resolve) => {
  onPages = resolve;
});
/** Set once the site is loaded, which reports the first pages itself. */
let isSiteLoaded = false;
let liveReload: LiveReload | undefined;

function post(message: WorkerMessage): void {
  globalThis.postMessage(message, []);
}

/** Only `Bun.inspect` prints where a syntax error is. */
function reportAppError(error: unknown): void {
  const message = error instanceof Error ? Bun.inspect(error) : String(error);
  post({ type: "app_error", source: "app", message });
}

function provideModule(name: string, exports: Record<string, unknown>): void {
  Bun.plugin({
    name,
    setup: (build) => {
      build.module(name, () => ({ exports, loader: "object" }));
    },
  });
}

function resolvePackage(name: string, directory: string, fallbackDir: string): string {
  try {
    return Bun.resolveSync(name, directory);
  } catch {
    return Bun.resolveSync(name, fallbackDir);
  }
}

/** Projects without `node_modules` use the packages of the simulator. */
function providePackages(packagesDir: string): void {
  Bun.plugin({
    name: "panio-packages",
    setup: (build) => {
      build.onResolve({ filter: /^@0xp\/panio\/(?!board$)/ }, ({ path, resolveDir }) => ({
        path: resolvePackage(path, resolveDir, packagesDir),
      }));
    },
  });
}

/** Names the pin that an app misses after a switch to another board, and where it asks for it. */
function requirePins({ id, pins }: SimBoard): SimBoard["pins"] {
  const get = (target: SimBoard["pins"], name: string | symbol): unknown => {
    if (typeof name === "string" && !Object.hasOwn(target, name)) {
      const error = new RangeError(`${id} has no pin ${name}`);
      Error.captureStackTrace(error, get);
      throw error;
    }
    return Reflect.get(target, name);
  };
  return new Proxy(pins, { get });
}

async function planLaunch(request: StartRequest): Promise<LaunchPlan> {
  try {
    const project = await resolveProject(request.projectRoot, request);
    post({ type: "configured", project });
    return { boardId: project.boardId, project };
  } catch (error) {
    if (request.fallbackBoard === undefined) {
      throw error;
    }
    reportAppError(errorMessage(error));
    return { boardId: request.fallbackBoard, project: undefined };
  }
}

async function simulate(request: StartRequest): Promise<Simulated> {
  provideModule("@0xp/panio", { defineConfig: (config: unknown) => config });
  providePackages(await resolvePackagesDir());
  const { boardId, project } = await planLaunch(request);
  const autoDevices = new AutoDevices();
  const { onUnmatchedI2c, onUnmatchedSpi } = autoDevices;
  const { board, sim } = createSimBoard(boardId, {
    clock: request.clock,
    wifi: { routes: request.wifiRoutes },
    http: {
      ...request.http,
      onError: reportAppError,
      ...(project && { site: async () => getAppSite(project) }),
    },
    ...(request.autoDevices && { onUnmatchedI2c, onUnmatchedSpi }),
  });
  sim.subscribe((event) => post(toJsonEvent(event)));
  bindSettings(board, request);
  provideModule("@0xp/panio/board", { board: { ...board, pins: requirePins(board) } });
  return { sim, autoDevices, project };
}

function bindSettings(board: SimBoard, request: StartRequest): void {
  const { id: boardId } = board;
  const store = board.hal.persist;
  if (store) {
    let values = request.saved.get(boardId) ?? store.values;
    Object.defineProperty(store, "values", {
      get: () => values,
      set: (saved: typeof values) => {
        values = saved;
        post({ type: "saved", boardId, values });
      },
    });
  }
}

async function loadEntry({ entry }: SimProject): Promise<boolean> {
  try {
    await import(entry);
    return true;
  } catch (error) {
    reportAppError(error);
    return false;
  }
}

function reportPages(paths: readonly string[]): void {
  if (pages.error !== undefined) {
    post({ type: "app_error", source: "web", message: pages.error });
  } else if (paths.length > 0) {
    post({ type: "assets_changed", paths });
  }
}

function receivePages(message: PagesMessage): void {
  ({ pages } = message);
  liveReload?.announce(pages.version);
  onPages?.();
  if (isSiteLoaded) {
    reportPages(message.paths);
  }
}

async function loadSite({ api, webDir }: SimProject): Promise<HttpSite> {
  try {
    const site = await loadHttpSite(api, reportAppError);
    await firstPages;
    reportPages([]);
    isSiteLoaded = true;
    const publicDir = publicDirectory(webDir);
    return { ...site, publicDir, pages: () => pages, ...(liveReload && { liveReload }) };
  } catch (error) {
    reportAppError(error);
    return EMPTY_SITE;
  }
}

/** Route files come after the entry module, which they may import, unless it waits for them. */
async function getAppSite(project: SimProject): Promise<HttpSite> {
  const isLoaded = await Promise.race([entryLoaded, Bun.sleep(ENTRY_PATIENCE_MS)]);
  if (isLoaded === false) {
    return EMPTY_SITE;
  }
  appSite ??= loadSite(project);
  return appSite;
}

async function loadApp(project: SimProject): Promise<void> {
  entryLoaded = loadEntry(project);
  await entryLoaded;
  if (hasWifi(project.boardId)) {
    await getAppSite(project);
  }
}

async function start(request: StartRequest): Promise<void> {
  liveReload = request.liveReload ? new LiveReload() : undefined;
  simulated = simulate(request);
  try {
    const { sim, project } = await simulated;
    if (project !== undefined) {
      await loadApp(project);
    }
    /* Runs the tasks that the app has spawned until they wait for time to pass. */
    await sim.advance(0);
    post({ type: "booted", snapshot: sim.snapshot() });
  } catch (error) {
    post({ type: "start_failed", message: errorMessage(error) });
  }
}

async function execute<Type extends WorkerCommandType>(
  target: Simulated,
  command: SimCommand<Type>,
): Promise<void> {
  try {
    await HANDLERS[command.type](target, command);
  } catch (error) {
    post({ type: "app_error", source: "command", message: errorMessage(error) });
  }
}

async function receive(message: HostMessage): Promise<void> {
  if (message.type === "start") {
    await start(message);
    return;
  }
  const target = await simulated;
  if (target === undefined) {
    return;
  }
  if (message.type === "snapshot") {
    post({ ...message, type: "snapshot_response", snapshot: target.sim.snapshot() });
  } else {
    await execute(target, message);
  }
}

async function shutDown(): Promise<void> {
  try {
    const target = await simulated;
    await target?.sim.dispose();
  } catch {
    /* Nothing runs after a failed start, which `start` has reported. */
  } finally {
    post({ type: "shut_down" });
  }
}

const inbox: HostMessage[] = [];
let draining = false;

async function drain(): Promise<void> {
  if (draining) {
    return;
  }
  draining = true;
  while (inbox.length > 0) {
    const next = inbox.shift();
    if (next !== undefined) {
      await receive(next);
    }
  }
  draining = false;
}

process.on("unhandledRejection", reportAppError);
/* An "error" listener on `globalThis` would report the error too, but the worker would still exit. */
process.on("uncaughtException", reportAppError);
globalThis.addEventListener("message", ({ data }: MessageEvent<WorkerRequest>) => {
  if (data.type === "shutDown") {
    void shutDown();
  } else if (data.type === "pages") {
    receivePages(data);
  } else {
    inbox.push(data);
    void drain();
  }
});
