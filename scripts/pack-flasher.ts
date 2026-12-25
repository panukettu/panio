#!/usr/bin/env bun
/** Stages an npm package of the flasher: `bun scripts/pack-flasher.ts <platform>-<arch> <binary>`. */
import { chmod, cp } from "node:fs/promises";
import path from "node:path";

import { version } from "../package.json";

const TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"];
const ROOT = path.join(import.meta.dir, "..");
const [target = "", binary] = process.argv.slice(2);
if (binary === undefined || !TARGETS.includes(target)) {
  throw new Error(`usage: bun scripts/pack-flasher.ts <${TARGETS.join("|")}> <binary>`);
}

const [os, cpu] = target.split("-");
const directory = path.join(ROOT, "dist/npm", `panio-flasher-${target}`);
const executable = path.join(directory, "bin", `panio-flasher${os === "win32" ? ".exe" : ""}`);
const manifest = {
  name: `@0xp/panio-flasher-${target}`,
  version,
  description: `Native flasher of panio for ${target}`,
  license: "MIT",
  os: [os],
  cpu: [cpu],
  files: ["bin"],
  publishConfig: { access: "public" },
};
await Bun.write(executable, Bun.file(binary));
await chmod(executable, 0o755);
await cp(path.join(ROOT, "LICENSE"), path.join(directory, "LICENSE"));
await Bun.write(path.join(directory, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(path.relative(ROOT, directory));
