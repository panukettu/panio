import { type FSWatcher, watch } from "node:fs";
import path from "node:path";

import { ConfigError } from "./config.ts";

const DEBOUNCE_MS = 150;

type ChangeListener = (name: string | null) => void;

function watchError(cause: unknown): ConfigError {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new ConfigError("CONFIG_INVALID", `cannot watch the project: ${reason}`, { cause });
}

/** Watches `src/` and the config. The system may also report changes from before the start. */
export class SourceWatcher {
  readonly #watchers: FSWatcher[] = [];
  #timer: Timer | undefined;
  #changed = false;
  #failure: ConfigError | undefined;
  #wake: (() => void) | undefined;

  /** Throws `ConfigError` when there is no `src/`. */
  constructor(root: string) {
    try {
      this.#watch(path.join(root, "src"), true, () => this.#debounce());
      this.#watch(root, false, (name) => {
        if (name?.startsWith("panio.config.")) {
          this.#debounce();
        }
      });
    } catch (error) {
      this.close();
      throw watchError(error);
    }
  }

  /**
   * Resolves after the next burst of changes, at once if there was one since the last call.
   * Rejects with `ConfigError` once watching has failed.
   */
  async next(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#wake = resolve;
      if (this.#changed) {
        resolve();
      }
    });
    if (this.#failure !== undefined) {
      throw this.#failure;
    }
    this.#changed = false;
  }

  /** Also ends a pending `next`. */
  close(): void {
    clearTimeout(this.#timer);
    for (const watcher of this.#watchers) {
      watcher.close();
    }
    this.#notify();
  }

  #watch(directory: string, recursive: boolean, onChange: ChangeListener): void {
    const watcher = watch(directory, { recursive }, (_, name) => onChange(name));
    this.#watchers.push(watcher);
    watcher.on("error", (error) => {
      this.#failure = watchError(error);
      this.#notify();
    });
  }

  #debounce(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#notify(), DEBOUNCE_MS);
  }

  #notify(): void {
    this.#changed = true;
    this.#wake?.();
  }
}
