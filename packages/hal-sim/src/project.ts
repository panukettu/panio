import { existsSync, statSync } from "node:fs";
import path from "node:path";

import { createRouteTable } from "@0xp/panio/hal";

import { BOARD_IDS, type BoardId, getBoard, isBoardId } from "#boards";
import { publicDirectory } from "#web";

import { HTTP_METHODS } from "./http-server.ts";
import { IGNORED_FILES } from "./site-files.ts";
import type {
  HttpRouteHandlers,
  HttpSite,
  SimApi,
  SimProject,
  SimProjectOptions,
} from "./types.ts";
import { type Fields, errorMessage, isFields } from "./worker-protocol.ts";

const CONFIG_FILES = ["panio.config.ts", "panio.config.json"] as const;
const DEFAULT_ENTRY = "src/main.ts";
const DEFAULT_ROUTES_DIR = "src/api";
const DEFAULT_WEB_DIR = "src/web";
/** Where public files were before there was a folder for pages. */
const FORMER_PUBLIC_DIR = "src/public";
const DEFAULT_PREFIX = "/api";
const URL_PREFIX = /^(?:\/[\w.~-]+)*$/u;
const DOT_SEGMENT = /\/\.{1,2}(?:\/|$)/u;

async function findConfig(projectRoot: string): Promise<string | undefined> {
  const files = CONFIG_FILES.map((name) => path.join(projectRoot, name));
  const present = await Promise.all(files.map(async (file) => Bun.file(file).exists()));
  return files.find((_, index) => present[index]);
}

async function importConfig(file: string): Promise<unknown> {
  if (file.endsWith(".json")) {
    return Bun.file(file).json();
  }
  const module: unknown = await import(file);
  return isFields(module) ? module["default"] : undefined;
}

async function readConfig(file: string): Promise<Fields> {
  try {
    const config = await importConfig(file);
    if (!isFields(config)) {
      throw new TypeError("expected a default export with a config object");
    }
    return config;
  } catch (error) {
    throw new Error(`${file}: ${errorMessage(error)}`, { cause: error });
  }
}

function toBoardId(value: unknown): BoardId {
  if (typeof value !== "string" || !isBoardId(value)) {
    const known = BOARD_IDS.join(", ");
    throw new TypeError(`"board" is ${JSON.stringify(value)}, expected one of ${known}`);
  }
  return value;
}

/** Without it, there is no HTTP server that could serve a site. */
export function hasWifi(boardId: BoardId): boolean {
  return getBoard(boardId).wireless.includes("wifi");
}

function isSourcePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("src/") &&
    !value.includes("\\") &&
    !DOT_SEGMENT.test(value)
  );
}

function toEntry(value: unknown = DEFAULT_ENTRY): string {
  if (!isSourcePath(value) || !/[^/]\.ts$/u.test(value)) {
    throw new TypeError(`"entry" is ${JSON.stringify(value)}, expected a .ts file under src/`);
  }
  return value;
}

/** Relative to the project, without a slash at the end. */
function toSourceDirectory(value: unknown, field: string): string {
  const directory = isSourcePath(value) ? path.posix.join(value, ".") : "";
  if (!directory.startsWith("src/")) {
    throw new TypeError(`"${field}" is ${JSON.stringify(value)}, expected a directory under src/`);
  }
  return directory;
}

function toPrefix(value: unknown): string {
  if (typeof value !== "string" || !URL_PREFIX.test(value) || DOT_SEGMENT.test(value)) {
    const expected = `"" or a path like "/api" without a trailing slash`;
    throw new TypeError(`"api.prefix" is ${JSON.stringify(value)}, expected ${expected}`);
  }
  return value;
}

type SourceField = readonly [name: string, place: string];

/** Ignores case, like the file systems of macOS and Windows. */
function requireApart([name, place]: SourceField, web: string): void {
  const [first, second] = [`${place}/`.toLowerCase(), `${web}/`.toLowerCase()];
  if (first.startsWith(second) || second.startsWith(first)) {
    throw new TypeError(`"${name}" and "web" overlap: ${place} and ${web}`);
  }
}

function toWeb({ web = DEFAULT_WEB_DIR, api }: Fields): string {
  const directory = toSourceDirectory(web, "web");
  if (isFields(api) && api["static"] !== undefined) {
    throw new TypeError(
      `"api.static" was removed, move its files to ${publicDirectory(directory)}`,
    );
  }
  return directory;
}

/** Takes what `loadConfig` of `@0xp/panio` takes. */
function toApi(root: string, web: string, value: unknown = {}): SimApi {
  if (!isFields(value)) {
    throw new TypeError(`"api" must be an object`);
  }
  const { path: routePath = DEFAULT_ROUTES_DIR, prefix = DEFAULT_PREFIX } = value;
  const routes = toSourceDirectory(routePath, "api.path");
  requireApart(["api.path", routes], web);
  return { routesDir: path.join(root, routes), prefix: toPrefix(prefix) };
}

async function holdsFiles(directory: string): Promise<boolean> {
  if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    return false;
  }
  const files = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: directory, dot: true }));
  return files.some((file) => !IGNORED_FILES.includes(path.basename(file)));
}

function toRelative(root: string, file: string): string {
  return path.relative(root, file).replaceAll(path.sep, "/");
}

async function requireMoved(root: string, { webDir, api }: SimProject): Promise<void> {
  const former = path.join(root, FORMER_PUBLIC_DIR);
  const isUsed = [webDir, api.routesDir].some((directory) =>
    `${directory}${path.sep}`.startsWith(former + path.sep),
  );
  if (!isUsed && (await holdsFiles(former))) {
    const target = publicDirectory(toRelative(root, webDir));
    throw new Error(`${FORMER_PUBLIC_DIR} is not served, move its files to ${target}`);
  }
}

type ProjectChoice = Pick<SimProjectOptions, "board" | "entry">;

function toProject(root: string, config: Fields, { board, entry }: ProjectChoice): SimProject {
  const web = toWeb(config);
  const main = path.resolve(root, entry ?? toEntry(config["entry"]));
  requireApart(["entry", toRelative(root, main)], web);
  return {
    boardId: board ?? toBoardId(config["board"]),
    entry: main,
    api: toApi(root, web, config["api"]),
    webDir: path.join(root, web),
  };
}

/**
 * Options win over the config, which may be missing if they name the board. Imports the config, so
 * it needs `@0xp/panio` and must run in the worker, whose modules are dropped on a reload.
 */
export async function resolveProject(
  projectRoot: string,
  choice: ProjectChoice,
): Promise<SimProject> {
  const root = path.resolve(projectRoot);
  if (!existsSync(root)) {
    throw new Error(`${root} does not exist`);
  }
  const file = await findConfig(root);
  if (file === undefined && choice.board === undefined) {
    throw new Error(`no ${CONFIG_FILES.join(" or ")} in ${root}`);
  }
  const project = toProject(root, file === undefined ? {} : await readConfig(file), choice);
  await requireMoved(root, project);
  return project;
}

/** `createRouteTable` knows which files are ignored: those that it neither serves nor rejects. */
async function listRouteFiles(directory: string, prefix: string): Promise<readonly string[]> {
  if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    return [];
  }
  const glob = new Bun.Glob("**/*.ts");
  const files = await Array.fromAsync(glob.scan({ cwd: directory, dot: true }));
  const { routes, issues } = createRouteTable(files, prefix);
  return [...routes, ...issues].map(({ file }) => file);
}

function filesWithHandlers(handlers: ReadonlyMap<string, HttpRouteHandlers>): readonly string[] {
  return [...handlers].flatMap(([file, exported]) =>
    Object.keys(exported).length > 0 ? [file] : [],
  );
}

function isFunction(value: unknown): value is () => unknown {
  return typeof value === "function";
}

async function importHandlers(file: string): Promise<HttpRouteHandlers> {
  const module: unknown = await import(file);
  const names = [...HTTP_METHODS, "WS"];
  const exported = Object.entries(isFields(module) ? module : {});
  return Object.fromEntries(
    exported.filter(([name, value]) => names.includes(name) && isFunction(value)),
  );
}

/**
 * Imports the route files of a project, except for those that `createRouteTable` ignores. Files
 * without a handler are helpers. Files that cannot be served are left out and reported together,
 * because a loading app has room for one error.
 */
export async function loadHttpSite(
  { routesDir, prefix }: SimApi,
  onError: (problems: string) => void,
): Promise<Pick<HttpSite, "routes" | "handlers">> {
  const handlers = new Map<string, HttpRouteHandlers>();
  const problems: string[] = [];
  for (const file of await listRouteFiles(routesDir, prefix)) {
    try {
      handlers.set(file, await importHandlers(path.join(routesDir, file)));
    } catch (error) {
      problems.push(Bun.inspect(error));
    }
  }
  const { routes, issues } = createRouteTable(filesWithHandlers(handlers), prefix);
  problems.push(...issues.map(({ file, message }) => `${path.join(routesDir, file)}: ${message}`));
  if (problems.length > 0) {
    onError(problems.join("\n"));
  }
  return { routes, handlers };
}
