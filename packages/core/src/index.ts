export { build } from "./build.ts";
export { check } from "./check.ts";
export { ConfigError, loadConfig } from "./config.ts";
export { defineConfig } from "./define-config.ts";
export { dev } from "./dev.ts";
export { doctor } from "./doctor.ts";
export { flash } from "./flash.ts";
export { initProject } from "./init.ts";
export { monitor } from "./monitor.ts";
export { listPorts } from "./ports.ts";
export { size } from "./size.ts";
export {
  DEFAULT_TEMPLATE,
  TEMPLATES,
  TEMPLATE_IDS,
  isTemplateId,
  supportsTemplate,
} from "./templates.ts";
export type {
  ApiConfig,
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
  CoreSizeResult,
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
  MemoryConfig,
  MonitorOptions,
  PackageInstallRequest,
  PackageInstaller,
  PanioConfig,
  PanioEvent,
  ProjectOptions,
  ResolvedApiConfig,
  ResolvedPanioConfig,
  SerialConfig,
  SizeGroup,
  SizeItem,
  SizeReport,
  TemplateId,
  TemplateInfo,
} from "./types.ts";

/* `#cli` and the desktop app may import this package only. */
export {
  BOARD_IDS,
  getBoard as describeBoard,
  getPinById,
  getPinByName,
  isBoardId,
  isDualCore,
  listBoards as listProjectBoards,
} from "#boards";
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
} from "#boards";
export type { BusKind, BusPinMapping, PinCapability, PinDefinition } from "@0xp/panio/hal";
export type {
  ChannelReport,
  DeviceReport,
  Diagnostic,
  DiagnosticCode,
  HttpReport,
  MemoryBreakdownItem,
  ArrayReport,
  ArrayStorage,
  MemoryCategory,
  MemoryReport,
  ProgramReport,
  Severity,
} from "#compiler";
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
} from "#builder";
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
} from "#flasher";
