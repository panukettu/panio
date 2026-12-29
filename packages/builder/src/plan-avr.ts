import path from "node:path";

import { getBoard } from "#boards";

import { requirePackage } from "./cache.ts";
import { COMMON_FLAGS, boardFlags } from "./flags.ts";
import { elfToIntelHex } from "./hex.ts";
import { TOOLCHAINS } from "./registry.ts";
import { halFiles, runtimeIncludes } from "./runtime.ts";
import type { BuildPlan, PlanContext } from "./types.ts";

export async function planAvr(context: PlanContext): Promise<BuildPlan> {
  const { features, runtimeDir } = context;
  const root = await requirePackage("avr-gcc", context.search);
  const { toolPrefix, version } = TOOLCHAINS["avr-gcc"];
  const { cpu, defines, link } = boardFlags(getBoard(context.board), features);
  const flags = [
    ...COMMON_FLAGS,
    ...cpu,
    "-mcall-prologues",
    "-mrelax",
    ...defines,
    ...runtimeIncludes(runtimeDir, features),
  ];
  const { sources, inputs } = await halFiles(runtimeDir, "avr", features);
  return {
    compiler: path.join(root, "bin", `${toolPrefix}gcc`),
    archiver: path.join(root, "bin", `${toolPrefix}gcc-ar`),
    appFlags: flags,
    hashedFiles: inputs,
    hashedText: [version, root, ...flags],
    halSources: async () => [{ files: sources, flags }],
    linkArguments: async ({ appObject, archive, output }) => [
      ...cpu,
      "-Wl,--relax",
      ...link,
      appObject,
      archive,
      "-lm",
      "-o",
      output,
    ],
    artifactFormat: "hex",
    convert: async (elf) => new TextEncoder().encode(elfToIntelHex(elf)),
  };
}
