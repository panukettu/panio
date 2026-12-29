import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";

import {
  type BuildOptions as BuilderOptions,
  type BuildResult,
  CommandError,
  MissingPackageError,
  prepareFirmware,
  buildForSize,
  type LinkedFirmware,
  defaultSearch,
} from "#builder";
import { type CompileOutput, type Diagnostic, type SymbolLabels, compileProject } from "#compiler";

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
  CheckOptions,
  CoreBuildResult,
  CoreFailure,
  CoreResult,
  EventSink,
  McuBuildOptions,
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
  { project, options, onEvent }: Omit<BuildJob, "sources">,
  { features }: CompileOutput,
  outDir = outputDir(project),
): BuilderOptions {
  const { id } = project.board;
  const common = {
    board: id,
    features,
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

async function runToolchain<T>(build: Promise<T>, onEvent: EventSink): Promise<CoreResult<T>> {
  try {
    return { ok: true, value: await build };
  } catch (error) {
    const failure = toolchainFailure(error);
    if (failure === undefined) {
      throw error;
    }
    emitFailure(failure, onEvent);
    return failure;
  }
}

/** The manifest is absent while the files next to it are being replaced. */
async function writeSources(outDir: string, { source, header }: CompileOutput): Promise<void> {
  await rm(path.join(outDir, MANIFEST), { force: true });
  await Bun.write(path.join(outDir, "app.c"), source);
  await Bun.write(path.join(outDir, "panio_gen.h"), header);
}

function buildFingerprint({ source, header, features }: CompileOutput, signature: string): string {
  return createHash("sha256")
    .update(source)
    .update("\0")
    .update(header)
    .update("\0")
    .update(JSON.stringify(features))
    .update(signature)
    .digest("hex");
}

async function writeManifest(
  { project, options, sources }: BuildJob,
  output: CompileOutput,
  { artifactPath }: BuildResult,
  signature: string,
): Promise<void> {
  const { target = "mcu" } = options;
  const artifact = path.basename(artifactPath);
  const manifest: BuildManifest = {
    fingerprint: sources,
    buildFingerprint: buildFingerprint(output, signature),
    target,
    features: output.features,
    artifact,
  };
  const file = path.join(outputDir(project), MANIFEST);
  await Bun.write(file, `${JSON.stringify(manifest, null, 2)}\n`);
}

function compileFailure(diagnostics: readonly Diagnostic[]): CoreFailure {
  const { length } = diagnostics.filter(({ severity }) => severity === "error");
  const message = `${length} ${length === 1 ? "error" : "errors"} in the project`;
  return { ok: false, code: "COMPILE_FAILED", message };
}

async function makeFirmware(
  job: BuildJob,
  output: CompileOutput,
): Promise<CoreResult<BuildResult>> {
  const { project, onEvent } = job;
  await writeSources(outputDir(project), output);
  const plan = await runToolchain(prepareFirmware(builderOptions(job, output)), onEvent);
  if (!plan.ok) {
    return plan;
  }
  const firmware = await runToolchain(plan.value.build(), onEvent);
  if (!firmware.ok) {
    return firmware;
  }
  const { value: result } = firmware;
  await writeManifest(job, output, result, plan.value.signature);
  onEvent({ type: "build_complete", board: project.board.id, result });
  return firmware;
}

/** Compiles a project to firmware in `build/<board>/`. GCC only runs on an error-free program. */
export async function build(
  options: BuildOptions & Pick<CheckOptions, "virtualFiles">,
  onEvent: EventSink = discardEvent,
): Promise<CoreBuildResult> {
  const project = await openProject(options);
  const input = await compilerOptions(project, {
    includeBytes: true,
    virtualFiles: options.virtualFiles,
  });
  const sources = await fingerprint(project.root, input);
  await writeBoardDts(project.root, project.board, onEvent);
  const { output, labels: _, ...result } = await compileProject(input);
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

interface SizeBuild {
  readonly linked: LinkedFirmware;
  readonly labels: SymbolLabels;
}

export async function measureProject(
  project: Project,
  options: McuBuildOptions,
  onEvent: EventSink,
): Promise<CoreResult<SizeBuild>> {
  const dir = path.join(outputDir(project), "size");
  await writeBoardDts(project.root, project.board, onEvent);
  const result = await compileProject(await compilerOptions(project, { includeBytes: true }));
  onEvent({ type: "diagnostics", diagnostics: result.diagnostics });
  if (!result.output) {
    return compileFailure(result.diagnostics);
  }
  await writeSources(dir, result.output);
  const firmware = await runToolchain(
    buildForSize(builderOptions({ project, options, onEvent }, result.output, dir)),
    onEvent,
  );
  if (!firmware.ok) {
    return firmware;
  }
  return { ok: true, value: { linked: firmware.value, labels: result.labels } };
}

async function readManifest(outDir: string): Promise<BuildManifest | undefined> {
  const file = Bun.file(path.join(outDir, MANIFEST));
  if (!(await file.exists())) {
    return undefined;
  }
  const manifest: BuildManifest = await file.json();
  if (manifest.target !== "mcu" || !manifest.buildFingerprint) {
    return undefined;
  }
  const artifact = path.join(outDir, manifest.artifact);
  return (await Bun.file(artifact).exists()) ? manifest : undefined;
}

/** Only reuse artifacts whose project and current build inputs both match. */
export async function findFreshArtifact(
  project: Project,
  options: McuBuildOptions,
): Promise<string | undefined> {
  const outDir = outputDir(project);
  const manifest = await readManifest(outDir);
  if (!manifest) {
    return undefined;
  }
  const input = await compilerOptions(project, { includeBytes: true });
  if (manifest.fingerprint !== (await fingerprint(project.root, input))) {
    return undefined;
  }
  const { output } = await compileProject(input);
  if (!output) {
    return undefined;
  }
  const plan = await runToolchain(
    prepareFirmware(builderOptions({ project, options, onEvent: discardEvent }, output)),
    discardEvent,
  );
  return plan.ok && manifest.buildFingerprint === buildFingerprint(output, plan.value.signature)
    ? path.join(outDir, manifest.artifact)
    : undefined;
}
