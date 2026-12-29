import { type ClockHal, type Hal, type SavedState, ms, sec } from "@0xp/panio/hal";

import type { ChangeListener, PersistOptions, ProgramSession } from "./types.ts";

const DEFAULT_DEBOUNCE = sec(2);
const DEFAULT_LIMIT = sec(600);

type SaveOptions = Required<PersistOptions<string>>;

interface Setting {
  readonly group: object;
  readonly key: string;
  readonly path: string;
}

function fields(group: object, key: string, path: string): Setting[] {
  const part: unknown = Reflect.get(group, key);
  if (typeof part === "object" && part !== null) {
    const copy = { ...part };
    Reflect.set(group, key, copy);
    return Object.keys(copy).flatMap((name) => fields(copy, name, `${path}.${name}`));
  }
  return [{ group, key, path }];
}

function snapshot(settings: readonly Setting[]): SavedState {
  return new Map(settings.map(({ group, key, path }) => [path, Reflect.get(group, key)]));
}

function restore(settings: readonly Setting[], saved: SavedState): void {
  for (const { group, key, path } of settings) {
    const value = saved.get(path);
    if (value !== undefined && typeof value === typeof Reflect.get(group, key)) {
      Reflect.set(group, key, value);
    }
  }
}

function writer(store: NonNullable<Hal["persist"]>, settings: readonly Setting[]): () => void {
  restore(settings, store.values);
  let previous = snapshot(settings);
  return () => {
    const values = snapshot(settings);
    for (const [path, value] of values) {
      if (!Object.is(previous.get(path), value)) {
        store.values = values;
        previous = values;
        return;
      }
    }
  };
}

function isKeyList(
  settings: readonly string[] | PersistOptions<string>,
): settings is readonly string[] {
  return Array.isArray(settings);
}

export function persistOptions(
  settings: readonly string[] | PersistOptions<string> = [],
): SaveOptions {
  const {
    keys,
    debounce = DEFAULT_DEBOUNCE,
    limit,
  }: PersistOptions<string> = isKeyList(settings) ? { keys: settings } : settings;
  if (limit !== undefined && limit.us < debounce.us) {
    throw new RangeError("the `limit` of `persist` is shorter than its `debounce`");
  }
  const longest = debounce.us > DEFAULT_LIMIT.us ? debounce : DEFAULT_LIMIT;
  return { keys, debounce, limit: limit ?? longest };
}

/** When the first and the last unsaved change were. */
class SaveTimer {
  readonly #clock: ClockHal;
  readonly #debounceMs: number;
  readonly #limitMs: number;
  #firstMs = 0;
  #lastMs = 0;
  isPending = false;

  constructor(clock: ClockHal, { debounce, limit }: SaveOptions) {
    this.#clock = clock;
    this.#debounceMs = Math.ceil(debounce.us / 1000);
    this.#limitMs = Math.ceil(limit.us / 1000);
  }

  /** Gives whether this is the first change since the last save. */
  touch(): boolean {
    const isFirst = !this.isPending;
    this.#lastMs = this.#clock.nowMs();
    if (isFirst) {
      this.#firstMs = this.#lastMs;
      this.isPending = true;
    }
    return isFirst;
  }

  async wait(): Promise<void> {
    for (let left = this.#left(); this.isPending && left > 0; left = this.#left()) {
      await this.#clock.sleep(ms(left));
      await this.#clock.settled();
    }
  }

  #left(): number {
    const now = this.#clock.nowMs();
    const quiet = (now - this.#lastMs) >>> 0;
    const waited = (now - this.#firstMs) >>> 0;
    return Math.min(this.#debounceMs - quiet, this.#limitMs - waited);
  }
}

export function persist(
  session: ProgramSession,
  state: object,
  options: SaveOptions,
): ChangeListener | undefined {
  const { persist: store, clock } = session.hal;
  if (!store) {
    return undefined;
  }
  delete store.flush;
  const { keys } = options;
  if (!keys.length) {
    return undefined;
  }
  const write = writer(
    store,
    keys.flatMap((key) => fields(state, key, key)),
  );
  const timer = new SaveTimer(clock, options);
  const flush = (): void => {
    if (timer.isPending && session.running && store.flush === flush) {
      write();
    }
    timer.isPending = false;
  };
  store.flush = flush;
  return async (key) => {
    if (typeof key === "string" && keys.includes(key) && timer.touch()) {
      await timer.wait();
      flush();
    }
  };
}
