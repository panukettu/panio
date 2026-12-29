import { ms, type Hal, type SavedState } from "@0xp/panio/hal";

import type { ChangeListener, ProgramSession } from "./types.ts";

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

export function persist(
  session: ProgramSession,
  state: object,
  keys: readonly string[] = [],
): ChangeListener | undefined {
  const { persist: store, clock } = session.hal;
  if (!store) {
    return undefined;
  }
  delete store.flush;
  if (!keys.length) {
    return undefined;
  }
  const settings = keys.flatMap((key) => fields(state, key, key));
  const write = writer(store, settings);
  let pending = false;
  const flush = (): void => {
    if (pending && session.running && store.flush === flush) {
      write();
    }
    pending = false;
  };
  store.flush = flush;
  return async (key) => {
    if (!pending && typeof key === "string" && keys.includes(key)) {
      pending = true;
      await clock.sleep(ms(2000));
      await clock.settled();
      flush();
    }
  };
}
