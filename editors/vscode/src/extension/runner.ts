import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";

import type { Decoder, Flight, ProcessExit, ProcessRequest } from "./types.ts";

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
    request.onRecord(record);
  }
}

/** Runs a program that prints one JSON object per line. Aborting the signal ends it. */
export async function runProcess<T>(request: ProcessRequest<T>): Promise<ProcessExit> {
  const { command, args, cwd, env, input = "", signal } = request;
  const child = spawn(command, args, { cwd, env, signal, stdio: "pipe" });
  /* A program that ends without reading its input fails by its exit code. */
  child.stdin.on("error", () => undefined);
  child.stdin.end(input);
  try {
    const [exit, stderr] = await Promise.all([
      once(child, "close"),
      text(child.stderr),
      forward(child.stdout, request),
    ]);
    const [code]: unknown[] = exit;
    return { code: typeof code === "number" ? code : null, stderr };
  } finally {
    child.kill();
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

  abortAll(): void {
    for (const controller of this.#controllers.values()) {
      controller.abort();
    }
  }
}
