import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import type { BinaryName, BinaryRequest, Host, Invocation } from "./types.ts";

interface BinarySpec {
  readonly setting: string;
  /** Entry module in the `@0xp/panio` package. */
  readonly entry: string;
  readonly script: string;
}

const BINARIES: Readonly<Record<BinaryName, BinarySpec>> = {
  panio: {
    setting: "panio.binaryPath",
    entry: "packages/cli/src/index.ts",
    script: "panio",
  },
  "panio-sim": {
    setting: "panio.simBinaryPath",
    entry: "packages/hal-sim/src/cli.ts",
    script: "sim",
  },
};

/** macOS starts GUI apps without the `PATH` of the shell. */
const USER_FOLDERS = [".bun/bin", ".local/bin", ".panio/bin"];

export class BinaryNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BinaryNotFoundError";
  }
}

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function isFile(file: string): boolean {
  return statSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

export function currentHost(): Host {
  const { PATH = "" } = process.env;
  return { platform: process.platform, home: homedir(), path: PATH, isFile, readText };
}

function pathsOf({ platform }: Host): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

function executable({ platform }: Host, name: string): string {
  return platform === "win32" ? `${name}.exe` : name;
}

function searchFolders(host: Host): readonly string[] {
  const { delimiter, join } = pathsOf(host);
  const folders = host.path.split(delimiter).filter((folder) => folder !== "");
  return host.platform === "win32"
    ? folders
    : [...folders, ...USER_FOLDERS.map((folder) => join(host.home, folder))];
}

function findOnPath(host: Host, name: string): string | undefined {
  const { join } = pathsOf(host);
  return searchFolders(host)
    .map((folder) => join(folder, executable(host, name)))
    .find(host.isFile);
}

/** Undefined while the file is being edited, for example. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function hasScript({ readText: read }: Host, file: string, script: string): boolean {
  const manifest = parseJson(read(file) ?? "{}");
  const scripts =
    typeof manifest === "object" && manifest !== null && "scripts" in manifest
      ? manifest.scripts
      : undefined;
  return typeof scripts === "object" && scripts !== null && script in scripts;
}

function inDirectory(host: Host, name: BinaryName, directory: string): Invocation | undefined {
  const { join } = pathsOf(host);
  const { entry, script } = BINARIES[name];
  const bun = findOnPath(host, "bun");
  const source = join(directory, "node_modules/@0xp/panio", entry);
  if (bun !== undefined && host.isFile(source)) {
    return { command: bun, args: [source] };
  }
  const binary = [
    join(directory, "node_modules/.bin", executable(host, name)),
    join(directory, "dist", executable(host, name)),
  ].find(host.isFile);
  if (binary !== undefined) {
    return { command: binary, args: [] };
  }
  return bun !== undefined && hasScript(host, join(directory, "package.json"), script)
    ? { command: bun, args: ["run", "--cwd", directory, script] }
    : undefined;
}

function configured(host: Host, { name, setting }: BinaryRequest): Invocation {
  if (!host.isFile(setting)) {
    const message = `${BINARIES[name].setting} is "${setting}", which does not exist`;
    throw new BinaryNotFoundError(message);
  }
  return { command: setting, args: [] };
}

/** Throws `BinaryNotFoundError`. */
export function resolveBinary(request: BinaryRequest, host: Host): Invocation {
  const { name, setting, directories } = request;
  if (setting !== "") {
    return configured(host, request);
  }
  for (const directory of directories) {
    const invocation = inDirectory(host, name, directory);
    if (invocation !== undefined) {
      return invocation;
    }
  }
  const command = findOnPath(host, name);
  if (command === undefined) {
    const message = `${name} was not found in the workspace or on PATH; run \`bun add @0xp/panio\` or set ${BINARIES[name].setting}`;
    throw new BinaryNotFoundError(message);
  }
  return { command, args: [] };
}

/** `panio` itself looks for `bun` and toolchains on `PATH`. */
export function childEnvironment(host: Host): NodeJS.ProcessEnv {
  return host.platform === "win32"
    ? process.env
    : { ...process.env, PATH: searchFolders(host).join(pathsOf(host).delimiter) };
}
