import type { OutputChannel } from "vscode";

import type { BoardId, BoardManifest } from "#boards";

import type { ReadText } from "../shared/types.ts";
import type { Checks } from "./checks.ts";
import type { PanioCli } from "./cli.ts";
import type { Projects } from "./projects.ts";
import type { Terminals } from "./terminals.ts";

/* ---- Binary ---- */

export type BinaryName = "panio" | "panio-sim";

/** The machine the extension runs on. */
export interface Host {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  /** `PATH` syntax. */
  readonly path: string;
  readonly isFile: (file: string) => boolean;
  readonly readText: ReadText;
}

export interface BinaryRequest {
  readonly name: BinaryName;
  /** Path from the settings; empty when it is not set. */
  readonly setting: string;
  /** The project and the folders around it, nearest first. */
  readonly directories: readonly string[];
}

/** A program with the arguments that come before its own. */
export interface Invocation {
  readonly command: string;
  readonly args: readonly string[];
}

/* ---- Protocol ---- */

export type Fields = Readonly<Record<string, unknown>>;
export type Severity = "error" | "warning";

export interface Diagnostic {
  /** Relative to the project; empty for problems with the project as a whole. */
  readonly file: string;
  /** 1-based, like `col`. */
  readonly line: number;
  readonly col: number;
  readonly code: string;
  readonly severity: Severity;
  readonly message: string;
}

export interface DetectedPort {
  readonly port: string;
  readonly kind: string;
  readonly manufacturer: string | null;
  readonly product: string | null;
}

export interface PackageStatus {
  readonly id: string;
  readonly version: string;
  /** Undefined when it is missing. */
  readonly location: string | undefined;
}

export interface BoardReadiness {
  readonly board: string;
  readonly missing: readonly string[];
}

export interface DoctorReport {
  readonly packages: readonly PackageStatus[];
  readonly boards: readonly BoardReadiness[];
  /** Undefined when `panio-flasher` is missing. */
  readonly flasherPath: string | undefined;
}

export interface ErrorEvent {
  readonly type: "error";
  readonly code: string;
  readonly message: string;
  readonly candidates: readonly DetectedPort[];
}

/** The events of `panio --json` and `panio-flasher --ndjson` that the extension uses. */
export type PanioEvent =
  | { readonly type: "init_file"; readonly path: string }
  | { readonly type: "diagnostics"; readonly diagnostics: readonly Diagnostic[] }
  | { readonly type: "memory_report"; readonly report: { readonly sramPct: number } }
  | { readonly type: "build_event"; readonly step: string; readonly subject: string }
  | { readonly type: "build_complete"; readonly flashBytes: number; readonly sramBytes: number }
  | { readonly type: "flash_progress"; readonly stage: string; readonly percent: number }
  | { readonly type: "flash_complete"; readonly port: string }
  | { readonly type: "doctor_report"; readonly report: DoctorReport }
  | { readonly type: "ports"; readonly ports: readonly DetectedPort[] }
  | ErrorEvent;

export type EventType = PanioEvent["type"];
export type EventOf<T extends EventType> = Extract<PanioEvent, { readonly type: T }>;
export type EventDecoders = { readonly [T in EventType]: (fields: Fields) => EventOf<T> };

/** Undefined for records the extension has no use for. */
export type Decoder<T> = (line: string) => T | undefined;

export type BoardSummary = Pick<BoardManifest, "id" | "name" | "mcu" | "sramBytes" | "flashBytes">;

/* ---- Processes ---- */

export interface Launch {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

export interface ProcessRequest<T> extends Launch {
  readonly decode: Decoder<T>;
  readonly onRecord: (record: T) => void;
  readonly signal?: AbortSignal | undefined;
  /** Written to its stdin. */
  readonly input?: string;
}

export interface ProcessExit {
  readonly code: number | null;
  readonly stderr: string;
}

export interface Flight {
  readonly signal: AbortSignal;
  /** False once a newer run has started. */
  readonly isCurrent: () => boolean;
}

/* ---- Problems ---- */

export interface ProjectFiles {
  readonly root: string;
  readonly configFile: string;
  readonly readText: ReadText;
}

/** A diagnostic in the coordinates of VS Code: 0-based, `end` exclusive. */
export interface Problem {
  readonly file: string;
  readonly line: number;
  readonly start: number;
  readonly end: number;
  readonly code: string;
  readonly severity: Severity;
  readonly message: string;
}

/** A diagnostic of another provider. */
export interface ShownDiagnostic {
  readonly code: number;
  readonly line: number;
  readonly start: number;
  readonly message: string;
}

/* ---- Projects ---- */

/** What the user chose instead of the board of the config and the only connected port. */
export interface Target {
  readonly board?: BoardId | undefined;
  readonly port?: string | undefined;
  /** `kind` of the detected port; undefined for one that was typed in. */
  readonly portKind?: string | undefined;
}

export interface CheckState {
  readonly status: "checking" | "done" | "failed";
  readonly errors: number;
  /** Undefined when errors kept the compiler from measuring it. */
  readonly sramPct: number | undefined;
  /** Why the check could not run. */
  readonly failure: string | undefined;
}

/* ---- Commands ---- */

export type EventSink = (event: PanioEvent) => void;

export interface Services {
  readonly projects: Projects;
  readonly cli: PanioCli;
  readonly checks: Checks;
  readonly terminals: Terminals;
  readonly output: OutputChannel;
}

export type Command = (services: Services) => Promise<void>;

/** A `panio` command that runs under a progress notification. */
export interface Operation {
  readonly title: string;
  readonly root: string;
  readonly args: readonly string[];
  /** Default: true. */
  readonly cancellable?: boolean;
}

export interface OperationResult {
  readonly isOk: boolean;
  readonly cancelled: boolean;
  readonly events: readonly PanioEvent[];
  /** Undefined when it succeeded, was cancelled, or its diagnostics explain the failure. */
  readonly failure: ErrorEvent | undefined;
}

export type TerminalKind = "monitor" | "dev" | "simulator";
