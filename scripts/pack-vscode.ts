#!/usr/bin/env bun
/** Builds and packages the VS Code extension into dist/vscode/panio-vscode-<version>.vsix. */
import { mkdir } from "node:fs/promises";
import path from "node:path";

import pkg from "../editors/vscode/package.json" with { type: "json" };

const ROOT = path.join(import.meta.dir, "..");
const EXTENSION = path.join(ROOT, "editors/vscode");
const OUT_DIR = path.join(ROOT, "dist/vscode");
const OUT_FILE = path.join(OUT_DIR, `${pkg.name}-${pkg.version}.vsix`);

async function run(command: readonly string[], cwd: string): Promise<void> {
  const child = Bun.spawn([...command], { cwd, stdio: ["ignore", "inherit", "inherit"] });
  if ((await child.exited) !== 0) {
    throw new Error(`${command.join(" ")} exited with ${child.exitCode}`);
  }
}

await run([process.execPath, "scripts/build-vscode.ts"], ROOT);
await mkdir(OUT_DIR, { recursive: true });
await run(["bunx", "@vscode/vsce", "package", "--out", OUT_FILE], EXTENSION);
console.log(path.relative(ROOT, OUT_FILE));
