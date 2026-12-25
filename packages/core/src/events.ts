import type { SerialEventListener } from "@panio/flasher";

import type { CoreFailure, EventSink } from "./types.ts";

export const discardEvent: EventSink = () => undefined;

export function emitFailure(failure: CoreFailure, onEvent: EventSink): void {
  const { ok: _, ...error } = failure;
  onEvent({ type: "error", ...error });
}

export function forwardSerial(onEvent: EventSink): SerialEventListener {
  return (event) => {
    onEvent(
      event.type === "serial_state"
        ? { type: "serial_state", event }
        : { type: "serial_data", event },
    );
  };
}

/** Calls `listener` at once when the signal is already aborted. Returns the unsubscriber. */
export function onAbort(signal: AbortSignal | undefined, listener: () => void): () => void {
  if (signal?.aborted) {
    listener();
  }
  signal?.addEventListener("abort", listener, { once: true });
  return () => signal?.removeEventListener("abort", listener);
}
