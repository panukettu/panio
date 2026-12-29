import type { BoardId, BoardManifest } from "#boards";
import type { BuildEvent, BuildFeatures, BuildResult, DoctorReport, SearchPaths } from "#builder";
import type { CheckResult, Diagnostic, MemoryReport } from "#compiler";
import type {
  DetectedPort,
  FlashCompleteEvent,
  FlashProgressEvent,
  FlasherClientOptions,
  FlasherErrorCode,
  FlasherResult,
  FlasherSuccess,
  SerialDataEvent,
  SerialStateEvent,
} from "#flasher";

import type { ResolvedPanioConfig } from "./define-config.ts";
import type { TemplateId } from "./templates.ts";

export type {
  ApiConfig,
  MemoryConfig,
  PanioConfig,
  ResolvedApiConfig,
  ResolvedPanioConfig,
  SerialConfig,
} from "./define-config.ts";
export type { TemplateId, TemplateInfo } from "./templates.ts";

/* ---- Failures ---- */

export type ConfigErrorCode = "CONFIG_NOT_FOUND" | "CONFIG_INVALID";

export type CoreErrorCode =
  | FlasherErrorCode
  | ConfigErrorCode
  | "COMPILE_FAILED"
  | "INSTALL_FAILED"
  | "PORT_AMBIGUOUS"
  | "TOOLCHAIN_FAILED"
  | "TOOLCHAIN_MISSING";

export interface CoreError {
  readonly code: CoreErrorCode;
  readonly message: string;
  /** The ports to choose from when `code` is `PORT_AMBIGUOUS`. */
  readonly candidates?: readonly DetectedPort[];
}

export interface CoreFailure extends CoreError {
  readonly ok: false;
}

export type CoreResult<T> = FlasherSuccess<T> | CoreFailure;

/* ---- Events ---- */

export type DevStage = "watching" | "rebuilding" | "flashing" | "monitoring" | "error";

export interface InitFile {
  readonly path: string;
  /** False when the file existed and was left alone. */
  readonly created: boolean;
}

export type PanioEvent =
  | ({ readonly type: "init_file" } & InitFile)
  | { readonly type: "init_install"; readonly command: readonly string[] }
  | { readonly type: "board_dts_written"; readonly path: string; readonly board: BoardId }
  | { readonly type: "diagnostics"; readonly diagnostics: readonly Diagnostic[] }
  | { readonly type: "memory_report"; readonly board: BoardId; readonly report: MemoryReport }
  | { readonly type: "build_event"; readonly board: BoardId; readonly event: BuildEvent }
  | { readonly type: "build_complete"; readonly board: BoardId; readonly result: BuildResult }
  | { readonly type: "size"; readonly board: BoardId; readonly report: SizeReport }
  | {
      readonly type: "flash_progress";
      readonly board: BoardId;
      readonly event: FlashProgressEvent;
    }
  | {
      readonly type: "flash_complete";
      readonly board: BoardId;
      readonly event: FlashCompleteEvent;
    }
  | { readonly type: "serial_state"; readonly event: SerialStateEvent }
  | { readonly type: "serial_data"; readonly event: SerialDataEvent }
  | { readonly type: "doctor_report"; readonly report: CoreDoctorReport }
  | {
      readonly type: "dev_cycle";
      /** Counts from 1; events that arrive between cycles carry the last one. */
      readonly cycle: number;
      readonly stage: DevStage;
      readonly message?: string;
    }
  | ({ readonly type: "error" } & CoreError);

export type EventSink = (event: PanioEvent) => void;

/* ---- Project ---- */

export interface ProjectOptions {
  readonly projectRoot: string;
  /** Default: `board` of the config. */
  readonly board?: BoardId;
}

export interface Project {
  /** Absolute. */
  readonly root: string;
  readonly config: ResolvedPanioConfig;
  readonly board: BoardManifest;
}

/** `build/<board>/manifest.json`: what the artifact next to it was built from. */
export interface BuildManifest {
  readonly fingerprint: string;
  readonly buildFingerprint: string;
  readonly target: BuildTarget;
  readonly features: BuildFeatures;
  /** File name in the directory of the manifest. */
  readonly artifact: string;
}

/* ---- Operations ---- */

export interface PackageInstallRequest {
  readonly projectRoot: string;
  readonly command: readonly string[];
}

export type PackageInstaller = (request: PackageInstallRequest) => Promise<void>;

export interface InitOptions {
  readonly projectRoot: string;
  /** Package name written to a new `package.json`. Default: directory name. */
  readonly name?: string;
  /** Default: `"pico"`. An existing config keeps its own board. */
  readonly board?: BoardId;
  /** Additional boards written to `targets` in a new `panio.config.ts`. */
  readonly targets?: readonly BoardId[];
  /** Starter code written to a new entry file. Default: `"blinker"`. */
  readonly template?: TemplateId;
  /**
   * Called for each command. Default: runs `bun add` for what `package.json` does not name, or
   * `bun install`, unless everything is installed.
   */
  readonly installPackages?: PackageInstaller | false;
}

export interface InitResult {
  readonly board: BoardId;
  readonly files: readonly InitFile[];
}

export interface CheckOptions extends ProjectOptions {
  /** Unsaved source texts by path from the project root, read instead of the files on disk. */
  readonly virtualFiles?: Readonly<Record<string, string>>;
}

export interface CoreCheckResult extends CheckResult {
  readonly ok: boolean;
  readonly board: BoardId;
}

export type BuildTarget = "mcu" | "host";

interface BaseBuildOptions extends ProjectOptions {
  /** Default: the Panio cache, then `PATH`, then known installations. */
  readonly search?: SearchPaths;
}

export interface McuBuildOptions extends BaseBuildOptions {
  readonly target?: "mcu";
}

/** Links a native executable against a HAL for this machine. */
export interface HostBuildOptions extends BaseBuildOptions {
  readonly target: "host";
  readonly hostHalSources: readonly string[];
}

export type BuildOptions = McuBuildOptions | HostBuildOptions;

export interface CoreBuildSuccess extends CheckResult {
  readonly ok: true;
  readonly board: BoardId;
  readonly firmware: BuildResult;
}

export interface CoreBuildFailure extends CheckResult, CoreFailure {
  readonly board: BoardId;
}

export type CoreBuildResult = CoreBuildSuccess | CoreBuildFailure;

interface SizeBytes {
  readonly flashBytes: number;
  readonly sramBytes: number;
}

export interface SizeGroup extends SizeBytes {
  readonly name: string;
  readonly flashPct: number;
  readonly sramPct: number;
}

export interface SizeItem extends SizeBytes {
  readonly group: string;
  readonly name: string;
  readonly source?: Pick<Diagnostic, "file" | "line" | "col">;
}

export interface SizeReport extends SizeBytes {
  readonly flashLimit: number;
  readonly sramLimit: number;
  readonly groups: readonly SizeGroup[];
  readonly items: readonly SizeItem[];
}

export type CoreSizeResult =
  | { readonly ok: true; readonly board: BoardId; readonly report: SizeReport }
  | CoreFailure;

export interface FlashOptions extends BaseBuildOptions {
  /** Default: the only connected candidate. */
  readonly port?: string;
  /** Builds even when the artifact is up to date. */
  readonly forceBuild?: boolean;
  readonly flasherOptions?: FlasherClientOptions;
}

export interface Firmware {
  readonly board: BoardId;
  readonly artifactPath: string;
}

export interface CoreFlashSuccess extends Firmware {
  readonly ok: true;
  /** False when the existing artifact was up to date. */
  readonly rebuilt: boolean;
  readonly completed: FlashCompleteEvent;
}

export type CoreFlashResult = CoreFlashSuccess | CoreFailure;

export interface MonitorOptions extends ProjectOptions {
  /** Default: the only connected serial port of the board. */
  readonly port?: string;
  /** Default: `serial.baud` of the config. */
  readonly baud?: number;
  readonly signal?: AbortSignal;
  readonly flasherOptions?: FlasherClientOptions;
}

export type CoreMonitorResult = FlasherResult<void> | CoreFailure;

export interface CoreMonitorHandle {
  /** Resolves once the port is released. */
  readonly stop: () => Promise<void>;
  readonly done: Promise<CoreMonitorResult>;
}

export interface DevOptions extends BaseBuildOptions {
  /** Where the first flash goes; later ones use the serial port that is being monitored. */
  readonly port?: string;
  readonly signal?: AbortSignal;
  readonly flasherOptions?: FlasherClientOptions;
}

export interface CoreDevHandle {
  /** Resolves once a running build or flash has finished and the port is released. */
  readonly stop: () => Promise<void>;
  /** Settles when the session has ended; rejects only on unexpected errors. */
  readonly done: Promise<void>;
}

export interface DoctorOptions {
  readonly projectRoot: string;
  /** Default: every board of the config, which is not read otherwise. */
  readonly boards?: readonly BoardId[];
  /** Downloads what is missing, then reports the new state. */
  readonly install?: boolean;
  readonly search?: SearchPaths;
  readonly flasherOptions?: FlasherClientOptions;
}

export interface CoreDoctorReport extends DoctorReport {
  /** Path of the `panio-flasher` binary. `ok` requires it too. */
  readonly flasher: FlasherResult<string>;
}
