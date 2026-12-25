import type { EmitEvent, SimListener } from "./types.ts";

export class EventStream {
  readonly emit: EmitEvent;
  readonly #listeners = new Set<SimListener>();

  constructor(nowMs: () => number) {
    this.emit = (event) => {
      for (const listener of this.#listeners) {
        listener({ ...event, timestampMs: nowMs() });
      }
    };
  }

  subscribe(listener: SimListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  dispose(): void {
    this.#listeners.clear();
  }
}
