#!/usr/bin/env bun
/** Compiles the standalone binaries: `bun scripts/build-aot.ts [cli|sim|all] [--explain[=<mode>]]`. */
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

interface Target {
  readonly entry: string;
  readonly outfile: string;
  readonly assets: (stagingDir: string) => Promise<readonly string[]>;
}

const ROOT = path.join(import.meta.dir, "..");
const EXE = process.platform === "win32" ? ".exe" : "";
const FLASHER = path.join(ROOT, "native/flasher/target/release", `panio-flasher${EXE}`);
const USAGE = "usage: bun scripts/build-aot.ts [cli|sim|all] [--explain[=<mode>]]";
/** What projects import, apart from the modules that the simulator provides itself. */
const SIM_PACKAGES = ["hal", "std"];
const AOT_FLAGS = ["--compile", "--aot", "--trim", "--aot-allow-code-from-disk"];

const CLI: Target = {
  entry: "packages/cli/src/index.ts",
  outfile: `dist/panio${EXE}`,
  assets: cliAssets,
};
const SIM: Target = {
  entry: "packages/hal-sim/src/cli.ts",
  outfile: `dist/panio-sim${EXE}`,
  assets: simAssets,
};

function tsrsPlatformPackage(): string {
  if (process.platform !== "linux") {
    return `@tsrs/${process.platform}-${process.arch}/package.json`;
  }
  const libc =
    existsSync("/usr/bin/ldd") && readFileSync("/usr/bin/ldd", "utf8").includes("musl")
      ? "musl"
      : "gnu";
  return `@tsrs/linux-${process.arch}-${libc}/package.json`;
}

/** The platform package is a dependency of `tsrs`, so it resolves from there only. */
function tsrsLib(): string {
  const tsrs = Bun.resolveSync("tsrs/package.json", ROOT);
  return path.dirname(Bun.resolveSync(tsrsPlatformPackage(), path.dirname(tsrs)));
}

/**
 * Bun names an asset inside the repository by its whole path, and one outside by its basename.
 * The packages look for `lib/*` and `panio-flasher`, whatever the layout of `node_modules`.
 */
async function cliAssets(stagingDir: string): Promise<readonly string[]> {
  const lib = path.join(stagingDir, "lib");
  await cp(tsrsLib(), lib, { recursive: true });
  if (!(await Bun.file(FLASHER).exists())) {
    console.log("panio-flasher is not built, so dist/panio looks for it beside itself");
    return ["runtime", lib];
  }
  const flasher = path.join(stagingDir, path.basename(FLASHER));
  await cp(FLASHER, flasher);
  return ["runtime", lib, flasher];
}

/** `packages/hal-sim` extracts these for projects without `node_modules`. */
async function simAssets(stagingDir: string): Promise<readonly string[]> {
  const root = path.join(stagingDir, "sim-pkgs");
  const target = path.join(root, "node_modules/@0xp/panio");
  await cp(path.join(ROOT, "package.json"), path.join(target, "package.json"));
  for (const name of SIM_PACKAGES) {
    const source = path.join("packages", name, "src");
    await cp(path.join(ROOT, source), path.join(target, source), { recursive: true });
  }
  return [root];
}

async function compile(target: Target, explain: readonly string[]): Promise<void> {
  const stagingDir = await mkdtemp(path.join(tmpdir(), "panio-aot-"));
  try {
    const assets = (await target.assets(stagingDir)).map((asset) => `--asset=${asset}`);
    const args = [...AOT_FLAGS, ...explain, ...assets, target.entry, "--outfile", target.outfile];
    const startedAt = performance.now();
    const build = Bun.spawn([process.execPath, "build", ...args], {
      cwd: ROOT,
      stdio: ["ignore", "inherit", "inherit"],
    });
    if ((await build.exited) !== 0) {
      throw new Error(`bun build ${args.join(" ")} exited with ${build.exitCode}`);
    }
    const seconds = ((performance.now() - startedAt) / 1000).toFixed(2);
    const megabytes = (Bun.file(path.join(ROOT, target.outfile)).size / 1e6).toFixed(1);
    console.log(`${target.outfile}  ${megabytes} MB  ${seconds} s`);
  } finally {
    await rm(stagingDir, { recursive: true });
  }
}

function selectTargets(name: string): readonly Target[] {
  switch (name) {
    case "cli":
      return [CLI];
    case "sim":
      return [SIM];
    case "all":
      return [CLI, SIM];
    default:
      throw new Error(USAGE);
  }
}

const args = process.argv.slice(2);
const explain = args.filter((arg) => /^--explain(=|$)/.test(arg));
const [name = "all", ...rest] = args.filter((arg) => !explain.includes(arg));
if (rest.length > 0) {
  throw new Error(USAGE);
}
for (const target of selectTargets(name)) {
  await compile(target, explain);
}
