import { type BoardId, getBoard } from "#boards";

import { isEvent } from "./protocol.ts";
import { type FlasherProcess, spawnFlasher } from "./transport.ts";
import type {
  DetectedPort,
  EventOf,
  FlashCompleteEvent,
  FlashOptions,
  FlashProgressListener,
  FlasherClientOptions,
  FlasherEventListener,
  FlasherEventType,
  FlasherRequest,
  FlasherResult,
  MonitorCommand,
  MonitorOptions,
  MonitorSession,
  ResetOptions,
  SerialEventListener,
} from "./types.ts";

const DEFAULT_MONITOR_BAUD = 115_200;

/** Drives one `panio-flasher --ndjson` child. Commands run one at a time, in call order. */
export class FlasherClient {
  readonly #process: FlasherResult<FlasherProcess>;
  #active: FlasherRequest | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: FlasherClientOptions = {}) {
    this.#process = spawnFlasher(options);
  }

  async version(): Promise<FlasherResult<string>> {
    const result = await this.#request({ cmd: "version" }, "version");
    return result.ok ? { ok: true, value: result.value.version } : result;
  }

  async detect(board?: BoardId): Promise<FlasherResult<readonly DetectedPort[]>> {
    const result = await this.#request({ cmd: "detect", board: board ?? null }, "ports");
    return result.ok ? { ok: true, value: result.value.ports } : result;
  }

  async flash(
    options: FlashOptions,
    onProgress?: FlashProgressListener,
  ): Promise<FlasherResult<FlashCompleteEvent>> {
    const { board, artifact, port, baud, verify = true, protocol } = options;
    const { flashProtocol, flashBaud, flashBytes } = getBoard(board);
    const request: FlasherRequest = {
      cmd: "flash",
      board,
      protocol: protocol ?? flashProtocol,
      artifact,
      port: port ?? null,
      baud: baud ?? flashBaud ?? null,
      flashBytes,
      verify,
    };
    return this.#request(request, "flash_complete", (event) => {
      if (isEvent(event, "progress")) {
        onProgress?.(event);
      }
    });
  }

  async reset(options: ResetOptions): Promise<FlasherResult<string>> {
    const protocol =
      "protocol" in options ? options.protocol : getBoard(options.board).flashProtocol;
    const { port } = options;
    const result = await this.#request({ cmd: "reset", protocol, port }, "reset_complete");
    return result.ok ? { ok: true, value: result.value.port } : result;
  }

  monitor(options: MonitorOptions, onEvent: SerialEventListener): MonitorSession {
    const { port, baud = DEFAULT_MONITOR_BAUD, reconnect = true } = options;
    const request: MonitorCommand = { cmd: "monitor", port, baud, reconnect };
    let stopped = false;
    const done = this.#enqueue<FlasherResult<void>>(async () =>
      stopped ? { ok: true, value: undefined } : this.#run(request, serialEvents(onEvent)),
    );
    const stop = async (): Promise<void> => {
      stopped = true;
      await this.#stopIfActive(request);
      await done;
    };
    return { stop, done };
  }

  /** Commands that have not started yet fail with `PROCESS_EXITED`. */
  async close(): Promise<void> {
    if (this.#process.ok) {
      await this.#process.value.close();
    }
  }

  async #request<T extends FlasherEventType>(
    request: FlasherRequest,
    resultType: T,
    onEvent?: FlasherEventListener,
  ): Promise<FlasherResult<EventOf<T>>> {
    const results: EventOf<T>[] = [];
    const listener: FlasherEventListener = (event) => {
      if (isEvent(event, resultType)) {
        results.push(event);
      }
      onEvent?.(event);
    };
    const outcome = await this.#enqueue(async () => this.#run(request, listener));
    if (!outcome.ok) {
      return outcome;
    }
    const [value] = results;
    if (value === undefined) {
      const message = `"${request.cmd}" finished without a "${resultType}" event`;
      return { ok: false, code: "PROTOCOL_ERROR", message };
    }
    return { ok: true, value };
  }

  async #run(request: FlasherRequest, onEvent: FlasherEventListener): Promise<FlasherResult<void>> {
    if (!this.#process.ok) {
      return this.#process;
    }
    this.#active = request;
    try {
      return await this.#process.value.run(request, onEvent);
    } finally {
      this.#active = undefined;
    }
  }

  /** The binary applies `stop` to whichever monitor is running, so only the active one sends it. */
  async #stopIfActive(request: MonitorCommand): Promise<void> {
    if (this.#process.ok && this.#active === request) {
      await this.#process.value.send({ cmd: "stop" });
    }
  }

  async #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const turn = runAfter(this.#queue, task);
    this.#queue = Promise.allSettled([turn]);
    return turn;
  }
}

async function runAfter<T>(previous: Promise<unknown>, task: () => Promise<T>): Promise<T> {
  await previous;
  return task();
}

function serialEvents(onEvent: SerialEventListener): FlasherEventListener {
  return (event) => {
    if (isEvent(event, "serial_state") || isEvent(event, "serial_data")) {
      onEvent(event);
    }
  };
}
