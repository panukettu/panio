import path from "node:path";

import { getBoard } from "#boards";

import { COMMON_FLAGS, boardFlags } from "./flags.ts";
import { executorFiles, runtimeIncludes } from "./runtime.ts";
import type { BuildPlan, PlanContext } from "./types.ts";

/** Builds with this machine's compiler: same executor configuration, other HAL. */
export async function planHost(
  { board, features, runtimeDir }: PlanContext,
  halSources: readonly string[],
): Promise<BuildPlan> {
  const executor = await executorFiles(runtimeDir);
  const halIncludes = new Set(halSources.map((file) => `-I${path.dirname(file)}`));
  const flags = [
    ...COMMON_FLAGS,
    ...boardFlags(getBoard(board), features).defines,
    ...runtimeIncludes(runtimeDir),
    ...halIncludes,
  ];
  const gcSections = process.platform === "darwin" ? "-Wl,-dead_strip" : "-Wl,--gc-sections";
  const headers = halSources.map((file) => file.replace(/\.c$/u, ".h"));
  const present = await Promise.all(headers.map(async (file) => Bun.file(file).exists()));
  return {
    compiler: "cc",
    archiver: "ar",
    appFlags: flags,
    hashedFiles: [...executor.inputs, ...halSources, ...headers.filter((_, i) => present[i])],
    hashedText: [process.platform, process.arch, ...flags],
    halSources: async () => [{ files: [...executor.sources, ...halSources], flags }],
    linkArguments: async ({ appObject, archive, output }) => [
      gcSections,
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
