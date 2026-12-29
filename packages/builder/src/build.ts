import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import path from "node:path";

import { applicationFlashBytes, getBoard } from "#boards";

import { defaultSearch } from "./cache.ts";
import { parseElf32 } from "./elf.ts";
import { requireRadios } from "./flags.ts";
import { inspectFirmware } from "./map.ts";
import { planAvr } from "./plan-avr.ts";
import { planEsp32 } from "./plan-esp32.ts";
import { planHost } from "./plan-host.ts";
import { planRp2 } from "./plan-rp2.ts";
import { forEachParallel, run } from "./process.ts";
import { resolveRuntimeDir } from "./runtime.ts";
import type {
  BuildEventListener,
  BuildOptions,
  BuildPlan,
  BuildResult,
  FirmwareSize,
  PlanContext,
} from "./types.ts";

const HASH_DIGITS = 12;
const NO_SIZE: FirmwareSize = { flashBytes: 0, sramBytes: 0, sections: [] };

interface Job {
  readonly measuring: boolean;
  readonly options: BuildOptions;
  readonly plan: BuildPlan;
  readonly cacheDir: string;
  readonly outDir: string;
  readonly emit: BuildEventListener;
}

async function planFor(options: BuildOptions, context: PlanContext): Promise<BuildPlan> {
  if (options.target === "host") {
    return planHost(context, options.halSources);
  }
  const { hal } = getBoard(options.board);
  switch (hal) {
    case "avr": {
      return planAvr(context);
    }
    case "rp2": {
      return planRp2(context);
    }
    case "esp32": {
      return planEsp32(context);
    }
    default: {
      return hal satisfies never;
    }
  }
}

/* ---- HAL archive ---- */

async function contentHash({ hashedFiles, hashedText }: BuildPlan): Promise<string> {
  const contents = await Promise.all(hashedFiles.map(async (file) => Bun.file(file).bytes()));
  const hash = createHash("sha256").update(JSON.stringify(hashedText));
  for (const [index, content] of contents.entries()) {
    hash.update(`\0${path.basename(hashedFiles[index] ?? "")}\0${content.byteLength}\0`);
    hash.update(content);
  }
  return hash.digest("hex").slice(0, HASH_DIGITS);
}

/** Different directories contain files of the same name, so objects are numbered. */
async function compileHal({ plan, emit }: Job, workDir: string): Promise<string[]> {
  const groups = await plan.halSources(workDir);
  const units = groups
    .flatMap(({ files, flags }) => files.map((file) => ({ file, flags })))
    .map((unit, index) => ({
      ...unit,
      object: path.join(workDir, `${index}-${path.basename(unit.file)}.o`),
    }));
  await forEachParallel(units, async ({ file, flags, object }) => {
    emit({ type: "compile_start", file });
    await run([plan.compiler, ...flags, "-c", file, "-o", object]);
  });
  return units.map(({ object }) => object);
}

/** Renaming the finished archive into place keeps concurrent builds from seeing half of it. */
async function buildHalArchive(job: Job, archive: string): Promise<void> {
  const directory = path.dirname(archive);
  await mkdir(directory, { recursive: true });
  const workDir = await mkdtemp(path.join(directory, "build-"));
  try {
    const objects = await compileHal(job, workDir);
    const finished = path.join(workDir, "hal.a");
    await run([job.plan.archiver, "rcs", finished, ...objects]);
    await rename(finished, archive);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function ensureHalArchive(job: Job): Promise<{ archive: string; hit: boolean }> {
  const { board } = job.options;
  const hash = await contentHash(job.plan);
  const archive = path.join(job.cacheDir, "hal", `libpanio_hal_${board}_${hash}.a`);
  const hit = await Bun.file(archive).exists();
  job.emit({ type: hit ? "hal_cache_hit" : "hal_cache_miss", board, archive });
  if (!hit) {
    await buildHalArchive(job, archive);
  }
  return { archive, hit };
}

/* ---- Application ---- */

async function compileApp({ options, plan, outDir, emit, measuring }: Job): Promise<string> {
  const { appSource, includeDirs = [] } = options;
  const object = path.join(outDir, `${path.basename(appSource, path.extname(appSource))}.o`);
  const includes = [path.dirname(path.resolve(appSource)), ...includeDirs].map(
    (path) => `-I${path}`,
  );
  emit({ type: "compile_start", file: appSource });
  const args = [plan.compiler, ...plan.appFlags, ...includes, "-c", appSource];
  const builds = [run([...args, "-o", object])];
  if (measuring) {
    builds.push(run([...args, "-gdwarf-4", "-o", `${object}.debug`]));
  }
  await Promise.all(builds);
  return object;
}

async function link(job: Job, appObject: string, archive: string): Promise<string> {
  const { options, outDir, plan, emit } = job;
  const output = path.join(
    outDir,
    options.target === "host" ? options.board : `${options.board}.elf`,
  );
  emit({ type: "link_start", output });
  const linkArguments = await plan.linkArguments({ appObject, archive, output, outDir });
  if (job.measuring) {
    const args = linkArguments.filter((arg) => arg !== "-Wl,--strip-debug");
    const debug = args.map((arg) => (arg === appObject || arg === output ? `${arg}.debug` : arg));
    await Promise.all([
      run([plan.compiler, ...args, "-Xlinker", `-Map=${output}.map`]),
      run([plan.compiler, ...debug]),
    ]);
  } else {
    await run([plan.compiler, ...linkArguments]);
  }
  return output;
}

interface Artifact {
  readonly path: string;
  readonly size: FirmwareSize;
}

async function produceArtifact(job: Job, elfPath: string): Promise<Artifact> {
  const { plan, options, outDir, emit } = job;
  if (plan.convert === null) {
    return { path: elfPath, size: NO_SIZE };
  }
  const elf = parseElf32(await Bun.file(elfPath).bytes(), getBoard(options.board).arch);
  const { flashBytes, sramBytes, sections } = elf;
  const size = { flashBytes, sramBytes, sections };
  emit({ type: "size_report", board: options.board, ...size });
  const artifact = path.join(outDir, `${options.board}.${plan.artifactFormat}`);
  await Bun.write(artifact, await plan.convert(elf));
  return { path: artifact, size };
}

async function prepare(options: BuildOptions, measuring: boolean): Promise<Job> {
  const { board, features = {}, search = defaultSearch() } = options;
  requireRadios(getBoard(board), features);
  const runtimeDir = options.runtimeDir ?? (await resolveRuntimeDir(search.cacheDir));
  const outDir = path.resolve(options.outDir);
  await mkdir(outDir, { recursive: true });
  return {
    options,
    measuring,
    plan: await planFor(options, { board, features, runtimeDir, search }),
    cacheDir: search.cacheDir,
    outDir,
    emit: (event) => options.onEvent?.(event),
  };
}

/** Compiles `app.c` and links it with the board's cached HAL archive, building that if needed. */
export async function buildFirmware(options: BuildOptions): Promise<BuildResult> {
  const start = performance.now();
  return makeFirmware(await prepare(options, false), start);
}

export async function buildForSize(options: BuildOptions) {
  const job = await prepare(options, true);
  const { elfPath, flashLimitBytes } = await makeFirmware(job, performance.now());
  const board = getBoard(options.board);
  return inspectFirmware(elfPath, job.plan.compiler, board, options.features, flashLimitBytes);
}

async function makeFirmware(job: Job, startedAt: number): Promise<BuildResult> {
  const { options } = job;
  const [appObject, { archive, hit }] = await Promise.all([compileApp(job), ensureHalArchive(job)]);
  const elfPath = await link(job, appObject, archive);
  const { path: artifactPath, size } = await produceArtifact(job, elfPath);
  const { artifactFormat } = job.plan;
  const { size: bytes } = Bun.file(artifactPath);
  job.emit({ type: "artifact_ready", path: artifactPath, format: artifactFormat, bytes });
  return {
    ...size,
    ...(options.features?.persist && {
      flashLimitBytes: applicationFlashBytes(getBoard(options.board), true),
    }),
    elfPath,
    artifactPath,
    artifactFormat,
    halArchive: archive,
    halCacheHit: hit,
    durationMs: performance.now() - startedAt,
  };
}
