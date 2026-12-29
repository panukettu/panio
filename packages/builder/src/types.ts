import type { BoardId, SdkId, ToolchainId } from "#boards";

export type PackageId = ToolchainId | SdkId;
export type ArtifactFormat = "uf2" | "bin" | "hex" | "executable";

/* ---- Pinned downloads ---- */

export interface Download {
  readonly url: string;
  readonly sha256: string;
  /** Directory inside the package that receives the archive's single top-level directory. */
  readonly into: string;
}

export interface PackageSpec {
  readonly id: PackageId;
  readonly version: string;
  readonly kind: "toolchains" | "sdks";
  /** Files, relative to the package root, that prove a complete installation. */
  readonly markers: readonly string[];
  /** Glob patterns, relative to a search root, of installations made by other tools. */
  readonly fallbacks: readonly string[];
  /** Downloads per `${process.platform}-${process.arch}`, or one list for every host. */
  readonly downloads: Readonly<Partial<Record<string, readonly Download[]>>>;
}

export interface ToolchainSpec extends PackageSpec {
  readonly id: ToolchainId;
  /** Prefix of every tool in `bin/`, e.g. `avr-` for `avr-gcc`. */
  readonly toolPrefix: string;
}

/* ---- Cache lookup ---- */

export type PackageOrigin = "cache" | "path" | "fallback";

export interface LocatedPackage {
  readonly root: string;
  readonly origin: PackageOrigin;
}

/** Where toolchains and SDKs may be found. */
export interface SearchPaths {
  readonly cacheDir: string;
  /** `PATH` syntax. */
  readonly path: string;
  /** Roots that `PackageSpec.fallbacks` are resolved against. */
  readonly fallbackRoots: readonly string[];
  readonly picoSdkPath?: string;
}

export interface PackageStatus {
  readonly id: PackageId;
  readonly version: string;
  readonly installed: LocatedPackage | null;
  readonly downloadUrls: readonly string[];
}

export interface BoardReadiness {
  readonly board: BoardId;
  readonly ready: boolean;
  readonly missing: readonly PackageId[];
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly cacheDir: string;
  readonly toolchains: readonly PackageStatus[];
  readonly sdks: readonly PackageStatus[];
  readonly boards: readonly BoardReadiness[];
}

export interface DoctorOptions {
  readonly boards?: readonly BoardId[];
  readonly search?: SearchPaths;
}

/* ---- Events ---- */

export type BuildEvent =
  | { readonly type: "install_start"; readonly id: PackageId; readonly url: string }
  | {
      readonly type: "download_progress";
      readonly id: PackageId;
      readonly receivedBytes: number;
      /** Null when the server does not announce a length. */
      readonly totalBytes: number | null;
    }
  | { readonly type: "extract_start"; readonly id: PackageId }
  | { readonly type: "install_complete"; readonly id: PackageId; readonly root: string }
  | { readonly type: "hal_cache_hit"; readonly board: BoardId; readonly archive: string }
  | { readonly type: "hal_cache_miss"; readonly board: BoardId; readonly archive: string }
  | { readonly type: "compile_start"; readonly file: string }
  | { readonly type: "link_start"; readonly output: string }
  | ({ readonly type: "size_report"; readonly board: BoardId } & FirmwareSize)
  | {
      readonly type: "artifact_ready";
      readonly path: string;
      readonly format: ArtifactFormat;
      readonly bytes: number;
    };

export type BuildEventListener = (event: BuildEvent) => void;

export interface InstallOptions {
  readonly search?: SearchPaths;
  readonly onEvent?: BuildEventListener;
}

/* ---- Build ---- */

export interface BoardFlags {
  /** `-D` flags shared by the application, the executor and the HAL. */
  readonly defines: readonly string[];
  readonly cpu: readonly string[];
  readonly link: readonly string[];
}

/** Optional modules to compile and link. What is left out costs neither flash nor SRAM. */
export interface BuildFeatures {
  readonly persist?: boolean;
  readonly wifi?: boolean;
  readonly ble?: boolean;
  readonly udp?: boolean;
  /** HTTP server; needs `wifi`. */
  readonly http?: boolean;
  /** WebSocket upgrades; needs `http`. */
  readonly ws?: boolean;
  readonly stepper?: boolean;
  readonly psram?: boolean;
  readonly camera?: boolean;
  readonly sd?: boolean;
  readonly pulse?: boolean;
  readonly bleCentral?: boolean;
  readonly audio?: boolean;
  readonly jpeg?: boolean;
}

interface BaseBuildOptions {
  readonly board: BoardId;
  readonly features?: BuildFeatures;
  /** The generated `app.c`, which defines `int main(void)`. */
  readonly appSource: string;
  readonly outDir: string;
  readonly includeDirs?: readonly string[];
  /** Directory holding `include/`, `rt/` and `hal-*`; defaults to the bundled runtime. */
  readonly runtimeDir?: string;
  readonly search?: SearchPaths;
  readonly onEvent?: BuildEventListener;
}

export interface McuBuildOptions extends BaseBuildOptions {
  readonly target?: "mcu";
}

/** Builds a native executable against a HAL implementation for this machine. */
export interface HostBuildOptions extends BaseBuildOptions {
  readonly target: "host";
  readonly halSources: readonly string[];
}

export type BuildOptions = McuBuildOptions | HostBuildOptions;

/** An initialised variable section counts towards both memories. */
export interface SectionSize {
  readonly name: string;
  readonly address: number;
  readonly bytes: number;
  readonly inFlash: boolean;
  readonly inSram: boolean;
}

export interface FirmwareSize {
  /** Bytes stored in flash: code, constants and initial values of variables. */
  readonly flashBytes: number;
  /** Bytes of statically allocated SRAM. */
  readonly sramBytes: number;
  readonly sections: readonly SectionSize[];
}

/** Sizes are zero for host builds, whose executables are not firmware images. */
export interface BuildResult extends FirmwareSize {
  readonly flashLimitBytes?: number;
  readonly elfPath: string;
  readonly artifactPath: string;
  readonly artifactFormat: ArtifactFormat;
  readonly halArchive: string;
  readonly halCacheHit: boolean;
  readonly durationMs: number;
}

export interface SourceGroup {
  readonly files: readonly string[];
  readonly flags: readonly string[];
}

export interface LinkInput {
  readonly appObject: string;
  readonly archive: string;
  readonly output: string;
  readonly outDir: string;
}

/** Everything that differs between toolchains. */
export interface BuildPlan {
  readonly compiler: string;
  readonly archiver: string;
  readonly appFlags: readonly string[];
  /** Files and strings that decide the content of the HAL archive. */
  readonly hashedFiles: readonly string[];
  readonly hashedText: readonly string[];
  /** Called on a cache miss only. `workDir` is an empty scratch directory. */
  readonly halSources: (workDir: string) => Promise<readonly SourceGroup[]>;
  readonly linkerFiles?: Readonly<Record<string, string>>;
  readonly linkArguments: (input: LinkInput) => Promise<readonly string[]>;
  readonly artifactFormat: ArtifactFormat;
  /** Null when the linked executable is the artifact. */
  readonly convert: ((elf: Elf32) => Promise<Uint8Array>) | null;
}

export interface PlanContext {
  readonly board: BoardId;
  readonly features?: BuildFeatures;
  readonly runtimeDir: string;
  readonly search: SearchPaths;
}

/** An entry of `Bun.embeddedFiles`. */
export interface NamedBlob extends Blob {
  readonly name: string;
}

/* ---- Binary formats ---- */

export type Bytes = Uint8Array<ArrayBuffer>;

export interface LoadedSection extends MemoryChunk {
  readonly name: string;
}

export interface Elf32 extends FirmwareSize {
  readonly machine: number;
  readonly entry: number;
  /** `PT_LOAD` segments with file content at their load address (`p_paddr`), in file order. */
  readonly segments: readonly MemoryChunk[];
  /** Sections with file content at their run-time address, in file order. */
  readonly loaded: readonly LoadedSection[];
}

export interface MemoryChunk {
  readonly address: number;
  readonly data: Bytes;
}

export type Uf2Family = "rp2040" | "rp2350-arm-s";

export type Esp32BoardId =
  | "esp32"
  | "m5stickc-plus2"
  | "esp32-c3"
  | "esp32-c3-supermini"
  | "esp32-c3-oled"
  | "esp32-c5"
  | "esp32-c6"
  | "esp32-c6-supermini"
  | "esp32-s3"
  | "esp32-s3-n16r8"
  | "esp32-s3-supermini"
  | "xiao-esp32-s3";

export interface EspImageOptions {
  readonly board: Esp32BoardId;
  readonly flashBytes: number;
}

export interface MergedImageInput {
  readonly board: Esp32BoardId;
  readonly bootloader: Bytes;
  readonly partitionTable: Bytes;
  readonly application: Bytes;
}
