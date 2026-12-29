import path from "node:path";

import { type WebBundle, type WebFile, type WebOptions, bundleWeb, publicDirectory } from "#web";

import { findPublicFile } from "./site-files.ts";
import type { SitePages } from "./types.ts";
import { errorMessage } from "./worker-protocol.ts";

/** The pages after a change, and the URL paths that it concerns. */
export interface PagesUpdate {
  readonly pages: SitePages;
  readonly paths: readonly string[];
}

const NO_PAGES: SitePages = { files: [], version: 0 };

function describeProblems(projectRoot: string, { problems }: WebBundle): string {
  return problems
    .map((problem) => ({ ...problem, file: path.join(projectRoot, problem.file) }))
    .map(({ file, line, col, message }) => `${file}:${line}:${col}: ${message}`)
    .join("\n");
}

/** Describes the public files that have the URL of a bundled one. */
async function findClashes(
  { projectRoot, directory }: WebOptions,
  files: readonly WebFile[],
): Promise<readonly string[]> {
  const publicDir = path.join(projectRoot, publicDirectory(directory));
  const clashes = await Promise.all(
    files.map(async ({ name }) => {
      const url = name.replace(/(?:^|\/)index\.html$/u, "");
      const file = await findPublicFile(publicDir, url);
      return file && `${file}:1:1: ${directory}/${name} is also served at /${url}`;
    }),
  );
  return clashes.filter((clash) => clash !== undefined);
}

async function bundle(options: WebOptions): Promise<Omit<SitePages, "version">> {
  try {
    const result = await bundleWeb(options);
    const clashes = await findClashes(options, result.files);
    const error = [describeProblems(options.projectRoot, result), ...clashes].join("\n").trim();
    return error === "" ? { files: result.files } : { files: [], error };
  } catch (error) {
    return { files: [], error: `${options.directory}: ${errorMessage(error)}` };
  }
}

function changedPaths(before: SitePages, { files, error }: Omit<SitePages, "version">) {
  const [old, latest] = [before.files, files].map(
    (list) => new Map(list.map(({ name, bytes }) => [name, Bun.hash(bytes)])),
  );
  const names = new Set([...before.files, ...files].map(({ name }) => name));
  const changed = [...names].filter((name) => old?.get(name) !== latest?.get(name));
  const hasRecovered = before.error !== undefined && error === undefined;
  return changed.length === 0 && hasRecovered ? ["/"] : changed.map((name) => `/${name}`);
}

/** Bundles the pages of a project again and again, one change after the other. */
export class PageBundler {
  readonly #projectRoot: string;
  #last: Promise<PagesUpdate> = Promise.resolve({ pages: NO_PAGES, paths: [] });

  constructor(projectRoot: string) {
    this.#projectRoot = projectRoot;
  }

  /** `publicPaths` are those of the public files that have changed. Never rejects. */
  async update(webDir: string, publicPaths: readonly string[]): Promise<PagesUpdate> {
    const directory = path.relative(this.#projectRoot, webDir).replaceAll(path.sep, "/");
    this.#last = this.#bundleAfter(this.#last, directory, publicPaths);
    return this.#last;
  }

  async #bundleAfter(
    last: Promise<PagesUpdate>,
    directory: string,
    publicPaths: readonly string[],
  ): Promise<PagesUpdate> {
    const { pages: before } = await last;
    const after = await bundle({ projectRoot: this.#projectRoot, directory });
    const paths = [...publicPaths, ...changedPaths(before, after)];
    const isSame = paths.length === 0 && before.error === after.error;
    return { pages: { ...after, version: isSame ? before.version : Date.now() }, paths };
  }
}
