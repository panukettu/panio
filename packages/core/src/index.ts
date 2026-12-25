export { build } from "./build.ts";
export { check } from "./check.ts";
export { ConfigError, loadConfig } from "./config.ts";
export { defineConfig } from "./define-config.ts";
export { dev } from "./dev.ts";
export { doctor } from "./doctor.ts";
export { flash } from "./flash.ts";
export { initProject } from "./init.ts";
export { monitor } from "./monitor.ts";
export type {
  BuildOptions,
  BuildTarget,
  CheckOptions,
  ConfigErrorCode,
  CoreBuildFailure,
  CoreBuildResult,
  CoreBuildSuccess,
  CoreCheckResult,
  CoreDevHandle,
  CoreDoctorReport,
  CoreError,
  CoreErrorCode,
  CoreFailure,
  CoreFlashResult,
  CoreFlashSuccess,
  CoreMonitorHandle,
  CoreMonitorResult,
  DevOptions,
  DevStage,
  DoctorOptions,
  EventSink,
  FlashOptions,
  HostBuildOptions,
  InitFile,
  InitOptions,
  InitResult,
  McuBuildOptions,
  MonitorOptions,
  PanioConfig,
  PanioEvent,
  ProjectOptions,
  ResolvedPanioConfig,
  SerialConfig,
} from "./types.ts";

/* `@panio/cli` and the desktop app may import this package only. */
export {
  BOARD_IDS,
  getBoard as describeBoard,
  getPinById,
  getPinByName,
  isBoardId,
  isDualCore,
  listBoards as listProjectBoards,
} from "@panio/boards";
export type {
  BoardFilter,
  BoardId,
  BoardManifest,
  BoardPhase,
  FlashProtocol,
  HalFamily,
  McuArch,
  SdkId,
  ToolchainId,
} from "@panio/boards";
export type { BusKind, BusPinMapping, PinCapability, PinDefinition } from "@panio/hal";
export type {
  Diagnostic,
  DiagnosticCode,
  MemoryBreakdownItem,
  MemoryCategory,
  MemoryReport,
  Severity,
} from "@panio/compiler";
export type {
  ArtifactFormat,
  BoardReadiness,
  BuildEvent,
  BuildResult,
  FirmwareSize,
  LocatedPackage,
  PackageId,
  PackageStatus,
  SearchPaths,
  SectionSize,
} from "@panio/builder";
export type {
  DetectedPort,
  FlashCompleteEvent,
  FlashProgressEvent,
  FlashStage,
  FlasherClientOptions,
  FlasherErrorCode,
  FlasherResult,
  PortKind,
  SerialDataEvent,
  SerialStateEvent,
} from "@panio/flasher";
