import { type FSWatcher, existsSync, statSync, watch } from "node:fs";
import path from "node:path";

import { publicDirectory } from "#web";

import type { SimProject } from "./types.ts";

const DEBOUNCE_MS = 150;
const SOURCE_FILE = /\.(?:ts|json)$/u;
/** Dependencies, and generated files such as `.panio/board.d.ts`. */
const IGNORED_DIRECTORY = /(?:^|[/\\])(?:node_modules|\.[^/\\]+)[/\\]/u;
/** Of the routes and pages, which may be in directories like `.well-known`. */
const IGNORED_SITE_FILE = /(?:^|[/\\])(?:(?:node_modules|\.git)[/\\]|(?:\.DS_Store|Thumbs\.db)$)/u;
/** Decide what the pages can import. `bun add` writes them once it is done. */
const PACKAGE_FILE = /^(?:package\.json|tsconfig\.json|bun\.lock)$/u;
const DELETED = -1;

/** What a change calls for. A restart of the app also bundles the pages again. */
type Effect = "restart" | "pages";
type Classify = (name: string) => Effect | undefined;

export interface WatchOptions {
  readonly projectRoot: string;
  readonly project: SimProject;
  /**
   * Called once per burst of changes that need a restart, with the URL paths of the public files
   * among them.
   */
  readonly onChange: (publicPaths: readonly string[]) => void;
  /** Like `onChange`, for changes that can concern the pages only. */
  readonly onPages: (publicPaths: readonly string[]) => void;
  readonly onError: (error: Error) => void;
}

function sourceDirectories(projectRoot: string, entry: string): readonly string[] {
  const src = path.join(projectRoot, "src");
  const isInSrc = entry.startsWith(src + path.sep);
  const directories = isInSrc ? [src] : [src, path.dirname(entry)];
  return directories.filter((directory) => existsSync(directory));
}

function isIn(directory: string, file: string): boolean {
  return file.startsWith(directory + path.sep);
}

function classifyRootFile(name: string): Effect | undefined {
  if (name.startsWith("panio.config.") && SOURCE_FILE.test(name)) {
    return "restart";
  }
  return PACKAGE_FILE.test(name) ? "pages" : undefined;
}

/** Watches the sources of a project, its pages and its config. */
export class ProjectWatcher {
  readonly #options: WatchOptions;
  readonly #publicDir: string;
  readonly #watchers: FSWatcher[] = [];
  readonly #startedAtMs = Date.now();
  /** Modification times as of the last event of each file. */
  readonly #modifiedAtMs = new Map<string, number>();
  readonly #touched = new Map<string, Effect>();
  #timer: Timer | undefined;
  #closed = false;

  constructor(options: WatchOptions) {
    this.#options = options;
    const { projectRoot, project } = options;
    this.#publicDir = path.normalize(publicDirectory(project.webDir));
    try {
      this.#watch(projectRoot, false, classifyRootFile);
      for (const directory of sourceDirectories(projectRoot, project.entry)) {
        this.#watch(directory, true, (name) => this.#classify(path.join(directory, name), name));
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** The system may still deliver events afterwards. */
  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
    for (const watcher of this.#watchers) {
      watcher.close();
    }
  }

  /** Pages may import any file, but the app only sources. */
  #classify(file: string, name: string): Effect | undefined {
    const { webDir, api } = this.#options.project;
    const isPage = isIn(webDir, file);
    const isSite = isPage || isIn(api.routesDir, file);
    if ((isSite ? IGNORED_SITE_FILE : IGNORED_DIRECTORY).test(name)) {
      return undefined;
    }
    return !isPage && SOURCE_FILE.test(name) ? "restart" : "pages";
  }

  #watch(directory: string, recursive: boolean, classify: Classify): void {
    const watcher = watch(directory, { recursive }, (_, name) => {
      const effect = this.#closed || name === null ? undefined : classify(name);
      if (name !== null && effect !== undefined) {
        this.#touched.set(path.join(directory, name), effect);
        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => this.#settle(), DEBOUNCE_MS);
      }
    });
    watcher.on("error", this.#options.onError);
    this.#watchers.push(watcher);
  }

  #settle(): void {
    const changed = [...this.#touched].filter(([file]) => this.#hasChanged(file));
    this.#touched.clear();
    const { onChange, onPages } = this.#options;
    const publicPaths = changed
      .filter(([file]) => isIn(this.#publicDir, file))
      .map(([file]) => file.slice(this.#publicDir.length).replaceAll("\\", "/"));
    if (changed.some(([, effect]) => effect === "restart")) {
      onChange(publicPaths);
    } else if (changed.length > 0) {
      onPages(publicPaths);
    }
  }

  /** The system may also report changes from before the start, or of attributes alone. */
  #hasChanged(file: string): boolean {
    const stats = statSync(file, { throwIfNoEntry: false });
    if (stats?.isDirectory()) {
      return false;
    }
    const modifiedAtMs = stats?.mtimeMs ?? DELETED;
    const previous = this.#modifiedAtMs.get(file);
    this.#modifiedAtMs.set(file, modifiedAtMs);
    if (previous !== undefined || stats === undefined) {
      return modifiedAtMs !== previous;
    }
    return Math.max(modifiedAtMs, stats.ctimeMs) > this.#startedAtMs;
  }
}
