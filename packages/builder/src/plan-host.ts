import path from "node:path";

import { getBoard } from "#boards";

import { COMMON_FLAGS, boardFlags, normalizeFeatures } from "./flags.ts";
import { executorFiles, httpFiles, runtimeIncludes } from "./runtime.ts";
import type { BuildPlan, PlanContext } from "./types.ts";

const GC_SECTIONS = process.platform === "darwin" ? "-Wl,-dead_strip" : "-Wl,--gc-sections";

/** The headers next to the sources that have one. */
async function headersOf(sources: readonly string[]): Promise<readonly string[]> {
  const headers = sources.map((file) => file.replace(/\.c$/u, ".h"));
  const present = await Promise.all(headers.map(async (file) => Bun.file(file).exists()));
  return headers.filter((_, index) => present[index]);
}

/** Builds with this machine's compiler: same executor configuration, other HAL. */
export async function planHost(
  { board, features: requested = {}, runtimeDir }: PlanContext,
  halSources: readonly string[],
): Promise<BuildPlan> {
  const features = normalizeFeatures(requested);
  const executor = await executorFiles(runtimeDir);
  const inputs = [...executor.inputs, ...(await httpFiles(runtimeDir, features))];
  const sources = [...inputs.filter((file) => file.endsWith(".c")), ...halSources];
  const headers = await headersOf(halSources);
  const halIncludes = new Set(halSources.map((file) => `-I${path.dirname(file)}`));
  const flags = [
    ...COMMON_FLAGS,
    ...boardFlags(getBoard(board), features).defines,
    ...runtimeIncludes(runtimeDir, features),
    ...halIncludes,
  ];
  return {
    compiler: "cc",
    archiver: "ar",
    appFlags: flags,
    hashedFiles: [...inputs, ...halSources, ...headers],
    hashedText: [process.platform, process.arch, ...flags],
    halSources: async () => [{ files: sources, flags }],
    linkArguments: async ({ appObject, archive, output }) => [
      GC_SECTIONS,
      appObject,
      archive,
      "-pthread",
      "-lm",
      "-o",
      output,
    ],
    artifactFormat: "executable",
    convert: null,
  };
}
