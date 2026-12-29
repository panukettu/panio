import { lstat, mkdir } from "node:fs/promises";
import path from "node:path";

import { type BoardId, type BoardManifest, getBoard } from "#boards";

import { ConfigError, findConfig, loadConfig } from "./config.ts";
import { discardEvent } from "./events.ts";
import { writeBoardDts } from "./project.ts";
import {
  DEFAULT_LAYOUT,
  DEFAULT_TEMPLATE,
  type Dependencies,
  type TemplateFile,
  type TemplateLayout,
  supportsTemplate,
  templateDependencies,
  templateFiles,
  templateSource,
  templateTestSource,
} from "./templates.ts";
import type {
  EventSink,
  InitFile,
  InitOptions,
  InitResult,
  PackageInstallRequest,
  PackageInstaller,
} from "./types.ts";

const DEFAULT_BOARD: BoardId = "pico";
const PACKAGE_NAME = "@0xp/panio";
/** For the tests only: `tsconfig.json` keeps them out of the firmware. */
const DEV_DEPENDENCIES: Dependencies = { "@types/bun": "^1.5.0" };
const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

interface ProjectPlan extends TemplateLayout {
  readonly configFile: string;
  readonly board: BoardManifest;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizePackageName(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replaceAll(/\s+/gu, "-");
  return cleaned.length > 0 ? cleaned : "panio-app";
}

const DEFAULT_TEST = "test/main.test.ts";
const TEST_TSCONFIG = `{
  "extends": "../tsconfig.json",
  "compilerOptions": {
    "types": ["bun"]
  },
  "include": ["."]
}
`;
const PACKAGE_SCRIPTS = {
  dev: "panio dev",
  sim: "panio-sim",
  check: "panio check",
  build: "panio build",
  flash: "panio flash",
  monitor: "panio monitor",
  doctor: "panio doctor --install",
  test: "bun test",
} as const;

function packageJsonSource(name: string, dependencies: Dependencies): string {
  return `${JSON.stringify(
    {
      name: sanitizePackageName(name),
      private: true,
      type: "module",
      scripts: PACKAGE_SCRIPTS,
      ...(Object.keys(dependencies).length > 0 && { dependencies }),
      devDependencies: DEV_DEPENDENCIES,
    },
    null,
    2,
  )}\n`;
}

function configSource({ id }: BoardManifest, targets: readonly BoardId[]): string {
  const all = [...new Set([id, ...targets])];
  const targetLine =
    all.length > 1 ? `\n  targets: [${all.map((item) => `"${item}"`).join(", ")}],` : "";
  return `import { defineConfig } from "@0xp/panio";

export default defineConfig({
  board: "${id}",${targetLine}
});
`;
}

/** The base config leaves out the browser code only where it is by default. */
function tsconfigSource(web: string): string {
  const config = {
    extends: "@0xp/panio/tsconfig.base.json",
    ...(web !== DEFAULT_LAYOUT.web && { exclude: [web] }),
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** Leaves a file that is missing or broken to Bun. */
async function readManifest(root: string): Promise<unknown> {
  try {
    return await Bun.file(path.join(root, "package.json")).json();
  } catch {
    return undefined;
  }
}

function isDeclared(manifest: unknown, name: string): boolean {
  if (!isRecord(manifest)) {
    return false;
  }
  if (name === PACKAGE_NAME && manifest["name"] === name) {
    return true;
  }
  return DEPENDENCY_SECTIONS.some((section) => {
    const entries = manifest[section];
    return isRecord(entries) && Object.hasOwn(entries, name);
  });
}

function missingPackages(manifest: unknown, dependencies: Dependencies): readonly string[] {
  return Object.entries(dependencies)
    .filter(([name]) => !isDeclared(manifest, name))
    .map(([name, range]) => `${name}@${range}`);
}

type Command = PackageInstallRequest["command"];

/** `bun add` puts all packages of a call in the same section. */
function installCommands(
  manifest: unknown,
  dependencies: Dependencies,
  hasPanio: boolean,
): readonly Command[] {
  const missing = missingPackages(manifest, dependencies);
  const added = hasPanio ? missing : [PACKAGE_NAME, ...missing];
  const addedDev = missingPackages(manifest, DEV_DEPENDENCIES);
  const commands = [
    ...(added.length > 0 ? [["bun", "add", ...added]] : []),
    ...(addedDev.length > 0 ? [["bun", "add", "--dev", ...addedDev]] : []),
  ];
  return commands.length > 0 ? commands : [["bun", "install"]];
}

async function runBunInstall({ projectRoot, command }: PackageInstallRequest): Promise<void> {
  const child = Bun.spawn([...command], {
    cwd: projectRoot,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) {
    const detail = (stderr.trim() || stdout.trim() || `exit code ${exitCode}`).slice(0, 400);
    throw new Error(`${command.join(" ")} failed: ${detail}`);
  }
}

async function isInstalled(root: string, name: string): Promise<boolean> {
  return Bun.file(path.join(root, "node_modules", name, "package.json")).exists();
}

/** `bun link` does not change `package.json`. */
async function isLinked(root: string, name: string): Promise<boolean> {
  try {
    const stats = await lstat(path.join(root, "node_modules", name));
    return stats.isSymbolicLink();
  } catch {
    return false;
  }
}

/** `@0xp/panio` may also be linked. */
async function isReady(
  root: string,
  manifest: unknown,
  dependencies: Dependencies,
): Promise<boolean> {
  const names = Object.keys({ ...dependencies, ...DEV_DEPENDENCIES });
  const installed = await Promise.all(
    [PACKAGE_NAME, ...names].map(async (name) => isInstalled(root, name)),
  );
  return installed.every(Boolean) && names.every((name) => isDeclared(manifest, name));
}

async function ensureInstalled(
  root: string,
  installer: PackageInstaller | undefined,
  dependencies: Dependencies,
  onEvent: EventSink,
): Promise<void> {
  const manifest = await readManifest(root);
  if (installer === undefined && (await isReady(root, manifest, dependencies))) {
    return;
  }
  const hasPanio = isDeclared(manifest, PACKAGE_NAME) || (await isLinked(root, PACKAGE_NAME));
  for (const command of installCommands(manifest, dependencies, hasPanio)) {
    onEvent({ type: "init_install", command });
    await (installer ?? runBunInstall)({ projectRoot: root, command });
  }
}

async function scaffold(file: string, content: string, onEvent: EventSink): Promise<InitFile> {
  const created = !(await Bun.file(file).exists());
  if (created) {
    await Bun.write(file, content);
  }
  onEvent({ type: "init_file", path: file, created });
  return { path: file, created };
}

async function locateProject(root: string, board: BoardId): Promise<ProjectPlan> {
  const configFile = await findConfig(root);
  if (configFile === undefined) {
    const newConfig = path.join(root, "panio.config.ts");
    return { configFile: newConfig, ...DEFAULT_LAYOUT, board: getBoard(board) };
  }
  const { entry, web, api, board: configured } = await loadConfig(root);
  return { configFile, entry, web, api, board: getBoard(configured) };
}

async function planProject(
  root: string,
  { board = DEFAULT_BOARD, template = DEFAULT_TEMPLATE }: InitOptions,
): Promise<ProjectPlan> {
  const plan = await locateProject(root, board);
  if (!supportsTemplate(template, plan.board)) {
    const message = `template "${template}" needs a board with Wi-Fi, not "${plan.board.id}"`;
    throw new ConfigError("CONFIG_INVALID", message);
  }
  return plan;
}

async function planBeforeInstall(
  root: string,
  options: InitOptions,
): Promise<ProjectPlan | undefined> {
  try {
    return await planProject(root, options);
  } catch (error) {
    const cause = error instanceof ConfigError ? error.cause : undefined;
    if (
      !(cause instanceof ResolveMessage) ||
      cause.code !== "ERR_MODULE_NOT_FOUND" ||
      cause.specifier !== PACKAGE_NAME ||
      options.installPackages === false
    ) {
      throw error;
    }
    // Bun caches failed imports, including the config that will be retried after installation.
    Reflect.deleteProperty(import.meta.require.cache, cause.referrer);
    return undefined;
  }
}

async function preparePackage(
  root: string,
  { name = path.basename(root), template = DEFAULT_TEMPLATE, installPackages }: InitOptions,
  onEvent: EventSink,
): Promise<InitFile> {
  await mkdir(root, { recursive: true });
  const dependencies = templateDependencies(template);
  const content = packageJsonSource(name, dependencies);
  const file = await scaffold(path.join(root, "package.json"), content, onEvent);
  if (installPackages !== false) {
    await ensureInstalled(root, installPackages, dependencies, onEvent);
  }
  return file;
}

function projectFiles(
  { configFile, board, ...layout }: ProjectPlan,
  { targets = [], template = DEFAULT_TEMPLATE }: InitOptions,
): readonly TemplateFile[] {
  return [
    { path: path.basename(configFile), content: configSource(board, targets) },
    { path: "tsconfig.json", content: tsconfigSource(layout.web) },
    { path: layout.entry, content: templateSource(template, board, layout) },
    { path: DEFAULT_TEST, content: templateTestSource(template, board, layout) },
    { path: "test/tsconfig.json", content: TEST_TSCONFIG },
    ...templateFiles(template, board, layout),
  ];
}

/** Creates the files a project needs, installs its packages, and keeps existing files. */
export async function initProject(
  options: InitOptions,
  onEvent: EventSink = discardEvent,
): Promise<InitResult> {
  const root = path.resolve(options.projectRoot);
  const early = await planBeforeInstall(root, options);
  const files = [await preparePackage(root, options, onEvent)];
  const plan = early ?? (await planProject(root, options));
  for (const { path: name, content } of projectFiles(plan, options)) {
    files.push(await scaffold(path.join(root, name), content, onEvent));
  }
  await writeBoardDts(root, plan.board, onEvent);
  return { board: plan.board.id, files };
}
