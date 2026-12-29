import type { BleValue, HttpMethod, SavedState } from "@0xp/panio/hal";

import { type BoardId, isBoardId } from "#boards";

import type { PagesUpdate } from "./page-bundler.ts";
import type {
  BoardInfo,
  EnvironmentReading,
  JsonSimEvent,
  MagnetStatus,
  MotionReading,
  RtcTime,
  PowerReading,
  SimEvent,
  SimProject,
  SimProjectOptions,
  SimSnapshot,
  SimulatorOptions,
  VirtualHttpPorts,
  WifiRoute,
} from "./types.ts";

export type Fields = Readonly<Record<string, unknown>>;

/** What each `SimCommand` carries besides its `type`. Pins go by name or alias. */
interface CommandFields {
  readonly setPin: { readonly pin: string; readonly high: boolean };
  readonly releasePin: { readonly pin: string };
  readonly pulsePin: { readonly pin: string; readonly high: boolean; readonly durationMs: number };
  readonly setAdc: { readonly pin: string; readonly value: number };
  readonly setBme280: {
    readonly deviceId?: string;
    readonly reading: Partial<EnvironmentReading>;
  };
  readonly setMpu6050: { readonly deviceId: string; readonly reading: Partial<MotionReading> };
  readonly setDs3231: {
    readonly deviceId: string;
    readonly time: RtcTime;
    readonly timeLost?: boolean;
  };
  readonly setIna219: { readonly deviceId: string; readonly reading: PowerReading };
  readonly setIna226: { readonly deviceId: string; readonly reading: PowerReading };
  readonly setIna3221: {
    readonly deviceId: string;
    readonly channel: number;
    readonly reading: Partial<PowerReading>;
  };
  readonly setMt6701: { readonly deviceId: string; readonly degrees: number };
  readonly setAs5600: {
    readonly deviceId: string;
    readonly degrees: number;
    readonly magnet?: Partial<MagnetStatus>;
  };
  readonly setAds1115: {
    readonly deviceId: string;
    readonly channel: number;
    readonly volts: number;
  };
  /** `busId` defaults to 0. `bytes` comes before `text`, which is sent as UTF-8. */
  readonly injectUartRx: {
    readonly busId?: number;
    readonly text?: string;
    readonly bytes?: readonly number[];
  };
  readonly pause: object;
  readonly resume: object;
  readonly step: { readonly ms: number };
  readonly setSpeed: { readonly speed: number };
  readonly wifiDrop: object;
  readonly wifiStopAp: object;
  readonly wifiSetRssi: { readonly rssi: number };
  /** Answers requests whose URL starts with `url`, also after a reload. */
  readonly wifiMockHttp: {
    readonly method: HttpMethod;
    readonly url: string;
    readonly status: number;
    readonly body: string;
  };
  readonly bleConnect: object;
  readonly bleDisconnect: object;
  readonly bleWrite: { readonly charId: number; readonly value: BleValue };
  readonly reload: object;
  readonly switchBoard: { readonly boardId: BoardId };
}

type CommandType = keyof CommandFields;
type SimulatorCommandType = "reload" | "switchBoard";
export type WorkerCommandType = Exclude<CommandType, SimulatorCommandType>;

export type SimCommand<Type extends CommandType = CommandType> = {
  readonly [Key in Type]: { readonly type: Key } & CommandFields[Key];
}[Type];

export interface AppErrorMessage {
  readonly type: "app_error";
  /**
   * `app` errors last until the next reload, and `web` errors, of the pages, also until the next
   * `assets_changed`. `command` errors concern one rejected command.
   */
  readonly source: "app" | "web" | "command";
  readonly message: string;
}

interface SnapshotMessage {
  readonly type: "snapshot";
  readonly snapshot: SimSnapshot;
}

/** The app was restarted. A fresh `snapshot` follows. */
interface ReloadedMessage {
  readonly type: "reloaded";
  readonly boardId: BoardId;
}

/** Pages or public files have changed. The next requests get the new ones without a restart. */
export interface AssetsChangedMessage {
  readonly type: "assets_changed";
  /** URL paths. */
  readonly paths: readonly string[];
}

interface BoardsMessage {
  readonly type: "boards";
  readonly boards: readonly BoardInfo[];
}

/** What a `Simulator` reports to its observers. */
export type SimulatorMessage =
  | JsonSimEvent
  | AppErrorMessage
  | ReloadedMessage
  | SnapshotMessage
  | AssetsChangedMessage;
export type SimulatorListener = (message: SimulatorMessage) => void;

/** What WebSocket clients receive. */
export type ServerMessage = SimulatorMessage | BoardsMessage;

export interface StartRequest
  extends
    Required<Pick<SimulatorOptions, "projectRoot" | "clock" | "autoDevices" | "liveReload">>,
    Pick<SimProjectOptions, "board" | "entry"> {
  readonly type: "start";
  readonly saved: ReadonlyMap<BoardId, SavedState>;
  readonly wifiRoutes: readonly WifiRoute[];
  readonly http: VirtualHttpPorts;
  /** Simulated without the app when the config has become invalid. */
  readonly fallbackBoard?: BoardId;
}

interface SnapshotRequest {
  readonly type: "snapshot";
  readonly requestId: number;
}

/** Stops the simulation, answered with `shut_down` once the port of the HTTP server is free. */
interface ShutDownRequest {
  readonly type: "shutDown";
}

/** Sent after `configured` and after each change. */
export interface PagesMessage extends PagesUpdate {
  readonly type: "pages";
}

export type HostMessage = StartRequest | SnapshotRequest | SimCommand<WorkerCommandType>;
export type WorkerRequest = HostMessage | PagesMessage | ShutDownRequest;

/** The board exists and takes commands; the app is about to be imported. */
interface ConfiguredMessage {
  readonly type: "configured";
  readonly project: SimProject;
}

/** The app was imported, or failed to with an `app_error` before this. */
interface BootedMessage {
  readonly type: "booted";
  readonly snapshot: SimSnapshot;
}

/** There is no board to simulate. */
interface StartFailedMessage {
  readonly type: "start_failed";
  readonly message: string;
}

export interface SnapshotResponse {
  readonly type: "snapshot_response";
  readonly requestId: number;
  readonly snapshot: SimSnapshot;
}

export interface ShutDownMessage {
  readonly type: "shut_down";
}

export interface SavedMessage {
  readonly type: "saved";
  readonly boardId: BoardId;
  readonly values: SavedState;
}

export type WorkerMessage =
  | SavedMessage
  | ConfiguredMessage
  | BootedMessage
  | StartFailedMessage
  | SnapshotResponse
  | ShutDownMessage
  | AppErrorMessage
  | AssetsChangedMessage
  | JsonSimEvent;

export function toJsonEvent(event: SimEvent): JsonSimEvent {
  return "pixels" in event ? { ...event, pixels: [...event.pixels] } : event;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(fields: Fields, name: string): string {
  const value = fields[name];
  if (typeof value !== "string") {
    throw new TypeError(`"${name}" must be a string`);
  }
  return value;
}

function numberField(fields: Fields, name: string): number {
  const value = fields[name];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`"${name}" must be a finite number`);
  }
  return value;
}

function ina3221ChannelField(fields: Fields): number {
  const channel = numberField(fields, "channel");
  if (!Number.isInteger(channel) || channel < 1 || channel > 3) {
    throw new TypeError('"channel" must be 1, 2 or 3');
  }
  return channel;
}

function booleanField(fields: Fields, name: string): boolean {
  const value = fields[name];
  if (typeof value !== "boolean") {
    throw new TypeError(`"${name}" must be true or false`);
  }
  return value;
}

function isByte(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xff;
}

function bytesField(fields: Fields, name: string): readonly number[] {
  const value = fields[name];
  if (!Array.isArray(value) || !value.every(isByte)) {
    throw new TypeError(`"${name}" must be an array of bytes`);
  }
  return value;
}

function boardField(fields: Fields, name: string): BoardId {
  const value = stringField(fields, name);
  if (!isBoardId(value)) {
    throw new TypeError(`"${name}" is "${value}", which is no board`);
  }
  return value;
}

function methodField(fields: Fields, name: string): HttpMethod {
  const value = fields[name];
  if (value !== "GET" && value !== "POST") {
    throw new TypeError(`"${name}" must be "GET" or "POST"`);
  }
  return value;
}

function bleValueField(fields: Fields, name: string): BleValue {
  const value = fields[name];
  if (Array.isArray(value)) {
    return bytesField(fields, name);
  }
  if (typeof value !== "boolean" && typeof value !== "number" && typeof value !== "string") {
    throw new TypeError(`"${name}" must be a boolean, a number, a string or an array of bytes`);
  }
  return value;
}

function objectField(fields: Fields, name: string): Fields {
  const value = fields[name];
  if (!isFields(value)) {
    throw new TypeError(`"${name}" must be an object`);
  }
  return value;
}

function motionField(fields: Fields): Partial<MotionReading> {
  const reading = objectField(fields, "reading");
  const motion: Partial<Record<keyof MotionReading, number>> = {};
  const keys = ["accelX", "accelY", "accelZ", "gyroX", "gyroY", "gyroZ", "temperatureC"] as const;
  for (const key of keys) {
    if (reading[key] !== undefined) {
      motion[key] = numberField(reading, key);
    }
  }
  return motion;
}

function timeField(fields: Fields): RtcTime {
  const time = objectField(fields, "time");
  return {
    year: numberField(time, "year"),
    month: numberField(time, "month"),
    day: numberField(time, "day"),
    hours: numberField(time, "hours"),
    minutes: numberField(time, "minutes"),
    seconds: numberField(time, "seconds"),
  };
}

function powerField(fields: Fields): PowerReading {
  const reading = objectField(fields, "reading");
  return {
    busVolts: numberField(reading, "busVolts"),
    currentAmps: numberField(reading, "currentAmps"),
  };
}

function partialPowerField(fields: Fields): Partial<PowerReading> {
  const reading = objectField(fields, "reading");
  const power: Partial<Record<keyof PowerReading, number>> = {};
  for (const key of ["busVolts", "currentAmps"] as const) {
    if (reading[key] !== undefined) {
      power[key] = numberField(reading, key);
    }
  }
  return power;
}

function magnetField(fields: Fields): Partial<MagnetStatus> {
  const value = objectField(fields, "magnet");
  const magnet: Partial<Record<keyof MagnetStatus, boolean>> = {};
  for (const key of ["detected", "tooWeak", "tooStrong"] as const) {
    if (value[key] !== undefined) {
      magnet[key] = booleanField(value, key);
    }
  }
  return magnet;
}

function readingField(fields: Fields, name: string): Partial<EnvironmentReading> {
  const value = objectField(fields, name);
  return {
    ...(value["temperatureC"] !== undefined && {
      temperatureC: numberField(value, "temperatureC"),
    }),
    ...(value["pressurePa"] !== undefined && { pressurePa: numberField(value, "pressurePa") }),
    ...(value["humidityPct"] !== undefined && { humidityPct: numberField(value, "humidityPct") }),
  };
}

const PARSERS: { readonly [Type in CommandType]: (fields: Fields) => SimCommand<Type> } = {
  setPin: (fields) => ({
    type: "setPin",
    pin: stringField(fields, "pin"),
    high: booleanField(fields, "high"),
  }),
  releasePin: (fields) => ({ type: "releasePin", pin: stringField(fields, "pin") }),
  pulsePin: (fields) => ({
    type: "pulsePin",
    pin: stringField(fields, "pin"),
    high: booleanField(fields, "high"),
    durationMs: numberField(fields, "durationMs"),
  }),
  setAdc: (fields) => ({
    type: "setAdc",
    pin: stringField(fields, "pin"),
    value: numberField(fields, "value"),
  }),
  setBme280: (fields) => ({
    type: "setBme280",
    ...(fields["deviceId"] !== undefined && { deviceId: stringField(fields, "deviceId") }),
    reading: readingField(fields, "reading"),
  }),
  setMpu6050: (fields) => ({
    type: "setMpu6050",
    deviceId: stringField(fields, "deviceId"),
    reading: motionField(fields),
  }),
  setDs3231: (fields) => ({
    type: "setDs3231",
    deviceId: stringField(fields, "deviceId"),
    time: timeField(fields),
    ...(fields["timeLost"] !== undefined && { timeLost: booleanField(fields, "timeLost") }),
  }),
  setIna219: (fields) => ({
    type: "setIna219",
    deviceId: stringField(fields, "deviceId"),
    reading: powerField(fields),
  }),
  setIna226: (fields) => ({
    type: "setIna226",
    deviceId: stringField(fields, "deviceId"),
    reading: powerField(fields),
  }),
  setIna3221: (fields) => ({
    type: "setIna3221",
    deviceId: stringField(fields, "deviceId"),
    channel: ina3221ChannelField(fields),
    reading: partialPowerField(fields),
  }),
  setMt6701: (fields) => ({
    type: "setMt6701",
    deviceId: stringField(fields, "deviceId"),
    degrees: numberField(fields, "degrees"),
  }),
  setAs5600: (fields) => ({
    type: "setAs5600",
    deviceId: stringField(fields, "deviceId"),
    degrees: numberField(fields, "degrees"),
    ...(fields["magnet"] !== undefined && { magnet: magnetField(fields) }),
  }),
  setAds1115: (fields) => ({
    type: "setAds1115",
    deviceId: stringField(fields, "deviceId"),
    channel: numberField(fields, "channel"),
    volts: numberField(fields, "volts"),
  }),
  injectUartRx: (fields) => ({
    type: "injectUartRx",
    ...(fields["busId"] !== undefined && { busId: numberField(fields, "busId") }),
    ...(fields["bytes"] === undefined
      ? { text: stringField(fields, "text") }
      : { bytes: bytesField(fields, "bytes") }),
  }),
  pause: () => ({ type: "pause" }),
  resume: () => ({ type: "resume" }),
  step: (fields) => ({ type: "step", ms: numberField(fields, "ms") }),
  setSpeed: (fields) => ({ type: "setSpeed", speed: numberField(fields, "speed") }),
  wifiDrop: () => ({ type: "wifiDrop" }),
  wifiStopAp: () => ({ type: "wifiStopAp" }),
  wifiSetRssi: (fields) => ({ type: "wifiSetRssi", rssi: numberField(fields, "rssi") }),
  wifiMockHttp: (fields) => ({
    type: "wifiMockHttp",
    method: methodField(fields, "method"),
    url: stringField(fields, "url"),
    status: numberField(fields, "status"),
    body: stringField(fields, "body"),
  }),
  bleConnect: () => ({ type: "bleConnect" }),
  bleDisconnect: () => ({ type: "bleDisconnect" }),
  bleWrite: (fields) => ({
    type: "bleWrite",
    charId: numberField(fields, "charId"),
    value: bleValueField(fields, "value"),
  }),
  reload: () => ({ type: "reload" }),
  switchBoard: (fields) => ({ type: "switchBoard", boardId: boardField(fields, "boardId") }),
};

function isCommandType(value: unknown): value is CommandType {
  return typeof value === "string" && Object.hasOwn(PARSERS, value);
}

/** Throws unless `json` is a complete `SimCommand`. */
export function parseCommand(json: string): SimCommand {
  const value: unknown = JSON.parse(json);
  if (!isFields(value) || !isCommandType(value["type"])) {
    throw new TypeError(`expected a command, one of ${Object.keys(PARSERS).join(", ")}`);
  }
  return PARSERS[value["type"]](value);
}
