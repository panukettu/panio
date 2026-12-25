import path from "node:path";

import { getBoard } from "@panio/boards";

import { requirePackage } from "./cache.ts";
import { COMMON_FLAGS, boardFlags } from "./flags.ts";
import { elfToIntelHex } from "./hex.ts";
import { TOOLCHAINS } from "./registry.ts";
import { halFiles, runtimeIncludes } from "./runtime.ts";
import type { BuildPlan, PlanContext } from "./types.ts";

export async function planAvr(context: PlanContext): Promise<BuildPlan> {
  const root = await requirePackage("avr-gcc", context.search);
  const { toolPrefix, version } = TOOLCHAINS["avr-gcc"];
  const { cpu, defines, link } = boardFlags(getBoard(context.board));
  const flags = [...COMMON_FLAGS, ...cpu, ...defines, ...runtimeIncludes(context.runtimeDir)];
  const { sources, inputs } = await halFiles(context.runtimeDir, "avr");
  return {
    compiler: path.join(root, "bin", `${toolPrefix}gcc`),
    archiver: path.join(root, "bin", `${toolPrefix}gcc-ar`),
    appFlags: flags,
    hashedFiles: inputs,
    hashedText: [version, root, ...flags],
    halSources: async () => [{ files: sources, flags }],
    linkArguments: async ({ appObject, archive, output }) => [
      ...cpu,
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
