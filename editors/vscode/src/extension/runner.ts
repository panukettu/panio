import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";

import type { Decoder, Flight, ProcessExit, ProcessRequest } from "./types.ts";

const KILL_AFTER_MS = 1000;

export async function* readLines(stream: Readable): AsyncGenerator<string, void> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    const lines = (pending + decode(decoder, chunk)).split("\n");
    pending = lines.pop() ?? "";
    yield* lines;
  }
  if (pending !== "") {
    yield pending;
  }
}

function decode(decoder: TextDecoder, chunk: unknown): string {
  return chunk instanceof Uint8Array ? decoder.decode(chunk, { stream: true }) : String(chunk);
}

export async function* readRecords<T>(
  stream: Readable,
  decodeLine: Decoder<T>,
): AsyncGenerator<T, void> {
  for await (const line of readLines(stream)) {
    const record = line === "" ? undefined : decodeLine(line);
    if (record !== undefined) {
      yield record;
    }
  }
}

async function forward<T>(stream: Readable, request: ProcessRequest<T>): Promise<void> {
  for await (const record of readRecords(stream, request.decode)) {
    if (request.signal?.aborted !== true) {
      request.onRecord(record);
    }
  }
}

/** Resolves once the process has closed. One that ignores SIGTERM is killed. */
async function end(child: ChildProcessWithoutNullStreams, closed: Promise<unknown>): Promise<void> {
  child.kill();
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
    /* Its own children can hold the pipes open. */
    child.stdout.destroy();
    child.stderr.destroy();
  }, KILL_AFTER_MS);
  await Promise.allSettled([closed]);
  clearTimeout(timer);
}

async function exchange<T>(
  child: ChildProcessWithoutNullStreams,
  closed: Promise<unknown[]>,
  request: ProcessRequest<T>,
): Promise<ProcessExit> {
  const { input = "" } = request;
  /* A program that ends without reading its input fails by its exit code. */
  child.stdin.on("error", () => undefined);
  child.stdin.end(input);
  const [[code], stderr] = await Promise.all([
    closed,
    text(child.stderr),
    forward(child.stdout, request),
  ]);
  return { code: typeof code === "number" ? code : null, stderr };
}

/** Runs a program that prints one JSON object per line. Rejects after the signal has ended it. */
export async function runProcess<T>(request: ProcessRequest<T>): Promise<ProcessExit> {
  const { command, args, cwd, env, signal } = request;
  const child = spawn(command, args, { cwd, env, stdio: "pipe" });
  const closed = once(child, "close");
  const onAbort = (): void => void end(child, closed);
  signal?.addEventListener("abort", onAbort);
  try {
    const exit = await exchange(child, closed, request);
    signal?.throwIfAborted();
    return exit;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await end(child, closed);
  }
}

/** Per key, only the latest run counts: starting one aborts the one before it. */
export class SingleFlight {
  readonly #controllers = new Map<string, AbortController>();
  readonly #generations = new Map<string, number>();

  start(key: string): Flight {
    this.#controllers.get(key)?.abort();
    const controller = new AbortController();
    const generation = (this.#generations.get(key) ?? 0) + 1;
    this.#controllers.set(key, controller);
    this.#generations.set(key, generation);
    return {
      signal: controller.signal,
      isCurrent: () => this.#generations.get(key) === generation && !controller.signal.aborted,
    };
  }

  abort(key: string): void {
    this.#controllers.get(key)?.abort();
  }

  abortAll(): void {
    for (const controller of this.#controllers.values()) {
      controller.abort();
    }
  }
}
