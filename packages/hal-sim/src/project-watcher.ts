import { type FSWatcher, existsSync, statSync, watch } from "node:fs";
import path from "node:path";

const DEBOUNCE_MS = 150;
const SOURCE_FILE = /\.(?:ts|json)$/u;
/** Dependencies, and generated files such as `.panio/board.d.ts`. */
const IGNORED_DIRECTORY = /(?:^|[/\\])(?:node_modules|\.[^/\\]+)[/\\]/u;
const DELETED = -1;

type FileFilter = (name: string) => boolean;

export interface WatchOptions {
  readonly projectRoot: string;
  /** Absolute path of the entry module. */
  readonly entry: string;
  /** Called once per burst of changes. */
  readonly onChange: () => void;
  readonly onError: (error: Error) => void;
}

function sourceDirectories(projectRoot: string, entry: string): readonly string[] {
  const src = path.join(projectRoot, "src");
  const isInSrc = entry.startsWith(src + path.sep);
  const directories = isInSrc ? [src] : [src, path.dirname(entry)];
  return directories.filter((directory) => existsSync(directory));
}

function isSource(name: string): boolean {
  return SOURCE_FILE.test(name) && !IGNORED_DIRECTORY.test(name);
}

function isConfig(name: string): boolean {
  return name.startsWith("panio.config.") && SOURCE_FILE.test(name);
}

/** Watches the sources of a project and its config. */
export class ProjectWatcher {
  readonly #options: WatchOptions;
  readonly #watchers: FSWatcher[] = [];
  readonly #startedAtMs = Date.now();
  /** Modification times as of the last event of each file. */
  readonly #modifiedAtMs = new Map<string, number>();
  readonly #touched = new Set<string>();
  #timer: Timer | undefined;
  #closed = false;

  constructor(options: WatchOptions) {
    this.#options = options;
    const { projectRoot, entry } = options;
    try {
      this.#watch(projectRoot, false, isConfig);
      for (const directory of sourceDirectories(projectRoot, entry)) {
        this.#watch(directory, true, isSource);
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

  #watch(directory: string, recursive: boolean, isWatched: FileFilter): void {
    const watcher = watch(directory, { recursive }, (_, name) => {
      if (!this.#closed && name !== null && isWatched(name)) {
        this.#touched.add(path.join(directory, name));
        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => this.#settle(), DEBOUNCE_MS);
      }
    });
    watcher.on("error", this.#options.onError);
    this.#watchers.push(watcher);
  }

  #settle(): void {
    const changed = [...this.#touched].filter((file) => this.#hasChanged(file));
    this.#touched.clear();
    if (changed.length > 0) {
      this.#options.onChange();
    }
  }

  /** The system may also report changes from before the start, or of attributes alone. */
  #hasChanged(file: string): boolean {
    const stats = statSync(file, { throwIfNoEntry: false });
    const modifiedAtMs = stats?.mtimeMs ?? DELETED;
    const previous = this.#modifiedAtMs.get(file);
    this.#modifiedAtMs.set(file, modifiedAtMs);
    if (previous !== undefined || stats === undefined) {
      return modifiedAtMs !== previous;
    }
    return Math.max(modifiedAtMs, stats.ctimeMs) > this.#startedAtMs;
  }
}
