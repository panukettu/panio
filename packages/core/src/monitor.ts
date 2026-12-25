import type { BoardManifest } from "@panio/boards";
import {
  type DetectedPort,
  type FlasherResult,
  type MonitorSession,
  detectPorts,
  openMonitor,
} from "@panio/flasher";

import { discardEvent, emitFailure, forwardSerial, onAbort } from "./events.ts";
import { openProject } from "./project.ts";
import type {
  CoreMonitorHandle,
  CoreMonitorResult,
  CoreResult,
  EventSink,
  MonitorOptions,
} from "./types.ts";

/** Takes the only serial port among the detected ones. */
export function pickSerialPort(
  { name }: BoardManifest,
  detected: FlasherResult<readonly DetectedPort[]>,
): CoreResult<string> {
  if (!detected.ok) {
    return detected;
  }
  const candidates = detected.value.filter(({ kind }) => kind === "serial");
  const [first] = candidates;
  if (first === undefined) {
    return { ok: false, code: "PORT_NOT_FOUND", message: `no serial port of ${name} found` };
  }
  const ports = candidates.map(({ port }) => port).join(", ");
  return candidates.length === 1
    ? { ok: true, value: first.port }
    : { ok: false, code: "PORT_AMBIGUOUS", message: `${name} could be on ${ports}`, candidates };
}

async function resolvePort(
  { port, flasherOptions }: MonitorOptions,
  board: BoardManifest,
): Promise<CoreResult<string>> {
  return port === undefined
    ? pickSerialPort(board, await detectPorts(board.id, flasherOptions))
    : { ok: true, value: port };
}

async function followSession(
  session: MonitorSession,
  signal: AbortSignal | undefined,
  onEvent: EventSink,
): Promise<CoreMonitorResult> {
  const unsubscribe = onAbort(signal, () => void session.stop());
  try {
    const result = await session.done;
    if (!result.ok) {
      emitFailure(result, onEvent);
    }
    return result;
  } finally {
    unsubscribe();
  }
}

/** Streams a board's serial output until stopped, across resets and reconnects. */
export async function monitor(
  options: MonitorOptions,
  onEvent: EventSink = discardEvent,
): Promise<CoreMonitorHandle> {
  const { config, board } = await openProject(options);
  const port = await resolvePort(options, board);
  if (!port.ok) {
    emitFailure(port, onEvent);
    return { stop: async () => undefined, done: Promise.resolve(port) };
  }
  const { baud = config.serial.baud, signal, flasherOptions } = options;
  const session = openMonitor({ port: port.value, baud }, forwardSerial(onEvent), flasherOptions);
  return { stop: session.stop, done: followSession(session, signal, onEvent) };
}
