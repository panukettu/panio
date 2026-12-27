import type { BoardId, FlashProtocol } from "#boards";

export const PROTOCOL_ERROR_CODES = [
  "PORT_NOT_FOUND",
  "OPEN_FAILED",
  "SYNC_FAILED",
  "FLASH_FAILED",
  "PROTOCOL_ERROR",
  "INVALID_ARTIFACT",
  "IO_ERROR",
] as const;
export const FLASH_STAGES = ["reset", "connect", "erase", "write", "verify"] as const;
export const PORT_KINDS = ["serial", "uf2_volume"] as const;

/** Codes sent by the native binary. */
export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number];
export type FlasherErrorCode = ProtocolErrorCode | "BINARY_NOT_FOUND" | "PROCESS_EXITED";
export type FlashStage = (typeof FLASH_STAGES)[number];
export type PortKind = (typeof PORT_KINDS)[number];

export interface DetectCommand {
  readonly cmd: "detect";
  readonly board?: BoardId | null;
}

export interface FlashCommand {
  readonly cmd: "flash";
  readonly board: BoardId;
  readonly protocol: FlashProtocol;
  readonly artifact: string;
  readonly port?: string | null;
  readonly baud?: number | null;
  readonly flashBytes?: number | null;
  readonly verify?: boolean;
}

export interface MonitorCommand {
  readonly cmd: "monitor";
  readonly port: string;
  readonly baud?: number | null;
  readonly reconnect?: boolean;
}

export interface ResetCommand {
  readonly cmd: "reset";
  readonly protocol: FlashProtocol;
  readonly port: string;
}

export interface VersionCommand {
  readonly cmd: "version";
}

export interface StopCommand {
  readonly cmd: "stop";
}

/** Every command that is answered with a `done` event. */
export type FlasherRequest =
  | DetectCommand
  | FlashCommand
  | MonitorCommand
  | ResetCommand
  | VersionCommand;
export type FlasherCommand = FlasherRequest | StopCommand;

export interface DetectedPort {
  /** Device path, COM name, or UF2 volume path. */
  readonly port: string;
  readonly kind: PortKind;
  readonly vid: number | null;
  readonly pid: number | null;
  readonly manufacturer: string | null;
  readonly product: string | null;
  readonly serialNumber: string | null;
  /** Board hints recognized by the local board registry, in detection order. */
  readonly boardHints: readonly BoardId[];
}

export interface PortsEvent {
  readonly type: "ports";
  readonly ports: readonly DetectedPort[];
}

export interface FlashProgressEvent {
  readonly type: "progress";
  readonly stage: FlashStage;
  /** Integer 0..100, per stage. */
  readonly percent: number;
  readonly message: string;
}

export interface FlashCompleteEvent {
  readonly type: "flash_complete";
  readonly bytes: number;
  readonly durationMs: number;
  readonly port: string;
}

export interface SerialStateEvent {
  readonly type: "serial_state";
  readonly connected: boolean;
  readonly port: string;
}

export interface SerialDataEvent {
  readonly type: "serial_data";
  readonly timestampMs: number;
  readonly line: string;
}

export interface ResetCompleteEvent {
  readonly type: "reset_complete";
  readonly port: string;
}

export interface VersionEvent {
  readonly type: "version";
  readonly version: string;
}

export interface ErrorEvent {
  readonly type: "error";
  readonly code: ProtocolErrorCode;
  readonly message: string;
}

export interface DoneEvent {
  readonly type: "done";
  readonly ok: boolean;
}

export type FlasherEvent =
  | PortsEvent
  | FlashProgressEvent
  | FlashCompleteEvent
  | SerialStateEvent
  | SerialDataEvent
  | ResetCompleteEvent
  | VersionEvent
  | ErrorEvent
  | DoneEvent;
export type FlasherEventType = FlasherEvent["type"];
export type EventOf<T extends FlasherEventType> = Extract<FlasherEvent, { readonly type: T }>;
export type FlasherEventListener = (event: FlasherEvent) => void;

export type EventFields = Readonly<Record<string, unknown>>;
export type FieldReader<T> = (fields: EventFields, name: string) => T;
export type EventDecoders = {
  readonly [T in FlasherEventType]: (fields: EventFields) => EventOf<T>;
};

export interface FlasherSuccess<T> {
  readonly ok: true;
  readonly value: T;
}

export interface FlasherFailure {
  readonly ok: false;
  readonly code: FlasherErrorCode;
  readonly message: string;
}

export type FlasherResult<T> = FlasherSuccess<T> | FlasherFailure;

export interface FlashOptions {
  readonly board: BoardId;
  readonly artifact: string;
  /** Default: the only detected candidate. */
  readonly port?: string;
  /** Default: the board's `flashBaud`. */
  readonly baud?: number;
  /** Default: `true`. */
  readonly verify?: boolean;
  /** Default: the board's `flashProtocol`. */
  readonly protocol?: FlashProtocol;
}

export type FlashProgressListener = (event: FlashProgressEvent) => void;

export interface MonitorOptions {
  readonly port: string;
  /** Default: `115_200`. */
  readonly baud?: number;
  /** Default: `true`. */
  readonly reconnect?: boolean;
}

export type SerialEventListener = (event: SerialStateEvent | SerialDataEvent) => void;

export interface MonitorSession {
  /** Resolves once the port is released. */
  readonly stop: () => Promise<void>;
  readonly done: Promise<FlasherResult<void>>;
}

export interface ResetByBoard {
  readonly board: BoardId;
  readonly port: string;
}

export interface ResetByProtocol {
  readonly protocol: FlashProtocol;
  readonly port: string;
}

export type ResetOptions = ResetByBoard | ResetByProtocol;

export interface FlasherClientOptions {
  readonly binaryPath?: string;
  /** Inserted before `--ndjson`. */
  readonly args?: readonly string[];
  /** Merged over the current environment. */
  readonly env?: Readonly<Record<string, string>>;
}

/** An entry of `Bun.embeddedFiles`. */
export interface NamedBlob extends Blob {
  readonly name: string;
}

export type FlasherChild = Bun.Subprocess<"pipe", "pipe", "pipe">;
