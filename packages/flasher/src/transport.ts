import { resolveFlasherBinary } from "./binary.ts";
import { encodeCommand, parseEvent } from "./protocol.ts";
import type {
  FlasherChild,
  FlasherClientOptions,
  FlasherCommand,
  FlasherEvent,
  FlasherEventListener,
  FlasherFailure,
  FlasherRequest,
  FlasherResult,
} from "./types.ts";

/** Its own process group keeps Ctrl-C in a terminal from killing a flash halfway. */
const DETACHED = process.platform !== "win32";

export function spawnFlasher(options: FlasherClientOptions): FlasherResult<FlasherProcess> {
  const binary = resolveFlasherBinary(options.binaryPath);
  if (!binary.ok) {
    return binary;
  }
  try {
    const child = Bun.spawn([binary.value, ...(options.args ?? []), "--ndjson"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...options.env },
      detached: DETACHED,
    });
    return { ok: true, value: new FlasherProcess(child) };
  } catch (error) {
    const message = `cannot run ${binary.value}: ${String(error)}`;
    return { ok: false, code: "BINARY_NOT_FOUND", message };
  }
}

/** One `--ndjson` session. Callers run one request at a time. */
export class FlasherProcess {
  readonly #child: FlasherChild;
  readonly #lines: AsyncGenerator<string, void>;
  readonly #stderr: Promise<string>;

  constructor(child: FlasherChild) {
    this.#child = child;
    this.#lines = readLines(child.stdout);
    this.#stderr = new Response(child.stderr).text();
  }

  async send(command: FlasherCommand): Promise<void> {
    await this.#child.stdin.write(encodeCommand(command));
    await this.#child.stdin.flush();
  }

  /** An abandoned exchange would leak its events into the next one, so it ends the session. */
  async run(request: FlasherRequest, onEvent: FlasherEventListener): Promise<FlasherResult<void>> {
    try {
      return await this.#exchange(request, onEvent);
    } catch (error) {
      await this.#kill();
      throw error;
    }
  }

  /** The child first finishes a running flash; a running monitor ends at once. */
  async close(): Promise<void> {
    await this.#child.stdin.end();
    await this.#child.exited;
  }

  async #exchange(
    request: FlasherRequest,
    onEvent: FlasherEventListener,
  ): Promise<FlasherResult<void>> {
    let failure: FlasherFailure = {
      ok: false,
      code: "PROTOCOL_ERROR",
      message: `"${request.cmd}" failed without an error event`,
    };
    await this.send(request);
    for (;;) {
      const event = await this.#nextEvent(request);
      if (!event.ok) {
        return event;
      }
      const { value } = event;
      if (value.type === "done") {
        return value.ok ? { ok: true, value: undefined } : failure;
      }
      if (value.type === "error") {
        failure = { ok: false, code: value.code, message: value.message };
      } else {
        onEvent(value);
      }
    }
  }

  async #nextEvent(request: FlasherRequest): Promise<FlasherResult<FlasherEvent>> {
    const line = await this.#lines.next();
    if (line.done) {
      return this.#exitFailure(request);
    }
    const event = parseEvent(line.value);
    if (!event.ok) {
      await this.#kill();
    }
    return event;
  }

  async #exitFailure(request: FlasherRequest): Promise<FlasherFailure> {
    const exitCode = await this.#child.exited;
    const stderr = await this.#stderr;
    const status = this.#child.signalCode ?? `code ${exitCode}`;
    const message = `flasher exited (${status}) before finishing "${request.cmd}" ${stderr}`;
    return { ok: false, code: "PROCESS_EXITED", message: message.trimEnd() };
  }

  async #kill(): Promise<void> {
    this.#child.kill("SIGKILL");
    await this.#lines.return();
    await this.#child.exited;
  }
}

/** Drops unterminated trailing text: every protocol line ends in `\n`. */
async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string, void> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
    pending = lines.pop() ?? "";
    yield* lines;
  }
}
