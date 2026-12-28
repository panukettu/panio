import { mkdir } from "node:fs/promises";
import path from "node:path";

import { type BoardId, type BoardManifest, getBoard } from "#boards";

import { ConfigError, findConfig, loadConfig } from "./config.ts";
import { discardEvent } from "./events.ts";
import { writeBoardDts } from "./project.ts";
import {
  DEFAULT_LAYOUT,
  DEFAULT_TEMPLATE,
  type TemplateFile,
  type TemplateLayout,
  supportsTemplate,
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
const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "peerDependencies"] as const;
const TSCONFIG = `{
  "extends": "@0xp/panio/tsconfig.base.json"
}
`;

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

function packageJsonSource(name: string): string {
  return `${JSON.stringify(
    {
      name: sanitizePackageName(name),
      private: true,
      type: "module",
      scripts: PACKAGE_SCRIPTS,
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

function hasPanioDependency(manifest: unknown): boolean {
  if (!isRecord(manifest)) {
    return false;
  }
  if (manifest["name"] === PACKAGE_NAME) {
    return true;
  }
  return DEPENDENCY_SECTIONS.some((section) => {
    const entries = manifest[section];
    return isRecord(entries) && Object.hasOwn(entries, PACKAGE_NAME);
  });
}

async function installCommand(root: string): Promise<readonly string[]> {
  try {
    const manifest: unknown = await Bun.file(path.join(root, "package.json")).json();
    return hasPanioDependency(manifest) ? ["bun", "install"] : ["bun", "add", PACKAGE_NAME];
  } catch {
    return ["bun", "add", PACKAGE_NAME];
  }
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

async function isInstalled(root: string): Promise<boolean> {
  return Bun.file(path.join(root, "node_modules", PACKAGE_NAME, "package.json")).exists();
}

async function ensureInstalled(
  root: string,
  installer: PackageInstaller | false | undefined,
  onEvent: EventSink,
): Promise<void> {
  if (installer === false) {
    return;
  }
  if (installer === undefined && (await isInstalled(root))) {
    return;
  }
  const command = await installCommand(root);
  onEvent({ type: "init_install", command });
  await (installer ?? runBunInstall)({ projectRoot: root, command });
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
  const { entry, api, board: configured } = await loadConfig(root);
  return { configFile, entry, api, board: getBoard(configured) };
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
  { name = path.basename(root), installPackages }: InitOptions,
  onEvent: EventSink,
): Promise<InitFile> {
  await mkdir(root, { recursive: true });
  const file = await scaffold(path.join(root, "package.json"), packageJsonSource(name), onEvent);
  await ensureInstalled(root, installPackages, onEvent);
  return file;
}

function projectFiles(
  { configFile, board, ...layout }: ProjectPlan,
  { targets = [], template = DEFAULT_TEMPLATE }: InitOptions,
): readonly TemplateFile[] {
  return [
    { path: path.basename(configFile), content: configSource(board, targets) },
    { path: "tsconfig.json", content: TSCONFIG },
    { path: layout.entry, content: templateSource(template, board, layout) },
    { path: DEFAULT_TEST, content: templateTestSource(template, board, layout) },
    ...templateFiles(template, board, layout),
  ];
}

/** Creates the files a project needs, installs `@0xp/panio`, and keeps existing files. */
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
