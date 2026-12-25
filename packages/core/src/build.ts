import { rm } from "node:fs/promises";
import path from "node:path";

import {
  type BuildOptions as BuilderOptions,
  type BuildResult,
  CommandError,
  MissingPackageError,
  buildFirmware,
  defaultSearch,
} from "@panio/builder";
import { type CompileOutput, type Diagnostic, compileProject } from "@panio/compiler";

import { discardEvent, emitFailure } from "./events.ts";
import {
  compilerOptions,
  emitAnalysis,
  fingerprint,
  openProject,
  writeBoardDts,
} from "./project.ts";
import type {
  BuildManifest,
  BuildOptions,
  CoreBuildResult,
  CoreFailure,
  CoreResult,
  EventSink,
  Project,
} from "./types.ts";

const MANIFEST = "manifest.json";

interface BuildJob {
  readonly project: Project;
  readonly options: BuildOptions;
  /** Fingerprint from before the sources were compiled. */
  readonly sources: string;
  readonly onEvent: EventSink;
}

/** One directory per board, so that multi-board builds do not overwrite each other. */
function outputDir({ root, board }: Project): string {
  return path.join(root, "build", board.id);
}

function builderOptions(
  project: Project,
  options: BuildOptions,
  onEvent: EventSink,
): BuilderOptions {
  const { id } = project.board;
  const outDir = outputDir(project);
  const common = {
    board: id,
    appSource: path.join(outDir, "app.c"),
    outDir,
    search: options.search ?? defaultSearch(),
    onEvent: (event) => onEvent({ type: "build_event", board: id, event }),
  } satisfies BuilderOptions;
  return options.target === "host"
    ? { ...common, target: "host", halSources: options.hostHalSources }
    : common;
}

/** Undefined for errors that are not about the toolchain. */
function toolchainFailure(error: unknown): CoreFailure | undefined {
  if (error instanceof MissingPackageError) {
    return { ok: false, code: "TOOLCHAIN_MISSING", message: error.message };
  }
  return error instanceof CommandError
    ? { ok: false, code: "TOOLCHAIN_FAILED", message: error.message }
    : undefined;
}

async function runToolchain(options: BuilderOptions): Promise<CoreResult<BuildResult>> {
  try {
    return { ok: true, value: await buildFirmware(options) };
  } catch (error) {
    const failure = toolchainFailure(error);
    if (failure === undefined) {
      throw error;
    }
    return failure;
  }
}

/** The manifest is absent while the files next to it are being replaced. */
async function writeSources(outDir: string, { source, header }: CompileOutput): Promise<void> {
  await rm(path.join(outDir, MANIFEST), { force: true });
  await Bun.write(path.join(outDir, "app.c"), source);
  await Bun.write(path.join(outDir, "panio_gen.h"), header);
}

async function writeManifest(outDir: string, manifest: BuildManifest): Promise<void> {
  await Bun.write(path.join(outDir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
}

function compileFailure(diagnostics: readonly Diagnostic[]): CoreFailure {
  const { length } = diagnostics.filter(({ severity }) => severity === "error");
  const message = `${length} ${length === 1 ? "error" : "errors"} in the project`;
  return { ok: false, code: "COMPILE_FAILED", message };
}

async function makeFirmware(
  { project, options, sources, onEvent }: BuildJob,
  output: CompileOutput,
): Promise<CoreResult<BuildResult>> {
  const outDir = outputDir(project);
  await writeSources(outDir, output);
  const firmware = await runToolchain(builderOptions(project, options, onEvent));
  if (!firmware.ok) {
    emitFailure(firmware, onEvent);
    return firmware;
  }
  const { value: result } = firmware;
  const { target = "mcu" } = options;
  const artifact = path.basename(result.artifactPath);
  await writeManifest(outDir, { fingerprint: sources, target, artifact });
  onEvent({ type: "build_complete", board: project.board.id, result });
  return firmware;
}

/** Compiles a project to firmware in `build/<board>/`. GCC only runs on an error-free program. */
export async function build(
  options: BuildOptions,
  onEvent: EventSink = discardEvent,
): Promise<CoreBuildResult> {
  const project = await openProject(options);
  const sources = await fingerprint(project.root);
  await writeBoardDts(project.root, project.board, onEvent);
  const { output, ...result } = await compileProject(compilerOptions(project));
  emitAnalysis(project, result, onEvent);
  const analysis = { ...result, board: project.board.id };
  const firmware =
    output === undefined
      ? compileFailure(result.diagnostics)
      : await makeFirmware({ project, options, sources, onEvent }, output);
  return firmware.ok
    ? { ok: true, ...analysis, firmware: firmware.value }
    : { ...firmware, ...analysis };
}

/** Path of the board's artifact, unless there is none or the project changed since. */
export async function findFreshArtifact(project: Project): Promise<string | undefined> {
  const outDir = outputDir(project);
  const file = Bun.file(path.join(outDir, MANIFEST));
  if (!(await file.exists())) {
    return undefined;
  }
  const manifest: BuildManifest = await file.json();
  const artifact = path.join(outDir, manifest.artifact);
  const isFresh =
    manifest.target === "mcu" &&
    manifest.fingerprint === (await fingerprint(project.root)) &&
    (await Bun.file(artifact).exists());
  return isFresh ? artifact : undefined;
}
