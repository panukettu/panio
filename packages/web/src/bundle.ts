import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { inlineProblems } from "./inline-scripts.ts";
import { buildFresh } from "./resolver.ts";
import type { WebBundle, WebFile, WebOptions, WebProblem } from "./types.ts";

/** Holds files that are served as they are, below the folder of the pages. */
export const PUBLIC_DIRECTORY = "public";

/** Bun would hash the path of the project into other names, so that no two computers agree. */
const NAMING = "[dir]/[name].[ext]";

const EMPTY: WebBundle = { files: [], problems: [] };
const PRIVATE = /(?:^|\/)(?:node_modules|\.[^/]+)\//u;

export function publicDirectory(directory: string): string {
  return `${directory}/${PUBLIC_DIRECTORY}`;
}

async function savedPages(cwd: string): Promise<readonly string[]> {
  const names = await Array.fromAsync(new Bun.Glob("**/*.html").scan({ cwd }));
  return names.map((name) => name.replaceAll(path.sep, "/"));
}

/** The pages, relative to their folder. Everything else is only served if one of them uses it. */
async function findPages({
  projectRoot,
  directory,
  virtualFiles = {},
}: WebOptions): Promise<readonly string[]> {
  const cwd = path.join(projectRoot, directory);
  /* Bun cannot bundle in a folder that is not saved yet either. */
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    return [];
  }
  const prefix = `${directory}/`;
  const unsaved = Object.keys(virtualFiles)
    .filter((file) => file.startsWith(prefix) && file.endsWith(".html"))
    .map((file) => file.slice(prefix.length));
  const pages = new Set([...(await savedPages(cwd)), ...unsaved]);
  return [...pages]
    .filter((name) => !name.startsWith(`${PUBLIC_DIRECTORY}/`) && !PRIVATE.test(name))
    .toSorted();
}

function problemOf(projectRoot: string, { message, position }: Bun.BuildOutput["logs"][number]) {
  const file = position?.file ? path.relative(projectRoot, position.file) : "";
  const problem: WebProblem = {
    file: file.replaceAll(path.sep, "/"),
    line: Math.max(1, position?.line ?? 1),
    col: Math.max(1, position?.column ?? 1),
    message,
  };
  return problem;
}

async function webFile(output: Bun.BuildArtifact): Promise<WebFile> {
  return {
    name: path.posix.normalize(output.path.replaceAll(path.sep, "/")),
    contentType: output.type,
    bytes: new Uint8Array(await output.arrayBuffer()),
  };
}

function isEmpty({ name, bytes }: WebFile): boolean {
  return name.endsWith(".js") && bytes.length === 0;
}

/** Bun adds an empty script to each page that has none of its own. */
function withoutEmptyScripts(files: readonly WebFile[]): readonly WebFile[] {
  const tags = files
    .filter(isEmpty)
    .map(({ name }) => `<script type="module" crossorigin src="/${name}"></script>`);
  return files
    .filter((file) => !isEmpty(file))
    .map((file) => (file.name.endsWith(".html") ? withoutTags(file, tags) : file));
}

function withoutTags(file: WebFile, tags: readonly string[]): WebFile {
  let page = new TextDecoder().decode(file.bytes);
  for (const tag of tags) {
    page = page.replace(tag, "");
  }
  return { ...file, bytes: new TextEncoder().encode(page) };
}

function overlay({ projectRoot, virtualFiles = {} }: WebOptions): Record<string, string> {
  return Object.fromEntries(
    Object.entries(virtualFiles).map(([file, text]) => [path.join(projectRoot, file), text]),
  );
}

async function build(options: WebOptions, pages: readonly string[]): Promise<Bun.BuildOutput> {
  const { projectRoot, directory } = options;
  const root = path.join(projectRoot, directory);
  return buildFresh(projectRoot, {
    entrypoints: pages.map((page) => path.join(root, page)),
    root,
    files: overlay(options),
    target: "browser",
    minify: true,
    publicPath: "/",
    external: ["/*"],
    naming: { entry: NAMING, chunk: NAMING, asset: NAMING },
    define: {
      "process.env.NODE_ENV": '"production"',
      /* Bun would put in the folders of this computer. */
      __dirname: '"/"',
      __filename: '"/index.js"',
    },
    throw: false,
  });
}

async function checkPage(
  { projectRoot, directory, virtualFiles }: WebOptions,
  name: string,
): Promise<readonly WebProblem[]> {
  const file = `${directory}/${name}`;
  const text = virtualFiles?.[file] ?? (await Bun.file(path.join(projectRoot, file)).text());
  const publicRoot = path.join(projectRoot, publicDirectory(directory));
  return inlineProblems({ name, file, text, publicRoot });
}

/** Bundles the pages of a project. Links that start with a slash are for the server to answer. */
export async function bundleWeb(given: WebOptions): Promise<WebBundle> {
  const { projectRoot } = given;
  const options = {
    ...given,
    projectRoot: existsSync(projectRoot) ? realpathSync(projectRoot) : projectRoot,
  };
  const pages = await findPages(options);
  if (pages.length === 0) {
    return EMPTY;
  }
  const [{ logs, outputs }, checks] = await Promise.all([
    build(options, pages),
    Promise.all(pages.map(async (page) => checkPage(options, page))),
  ]);
  const errors = logs.filter(({ level }) => level === "error");
  const problems = [...errors.map((log) => problemOf(options.projectRoot, log)), ...checks.flat()];
  return problems.length > 0
    ? { files: [], problems }
    : { files: withoutEmptyScripts(await Promise.all(outputs.map(webFile))), problems };
}
