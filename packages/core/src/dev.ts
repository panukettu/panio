import type { BoardId, BoardManifest } from "@panio/boards";
import { FlasherClient, type MonitorSession } from "@panio/flasher";

import { build } from "./build.ts";
import { ConfigError } from "./config.ts";
import { discardEvent, emitFailure, forwardSerial, onAbort } from "./events.ts";
import { flashFirmware } from "./flash.ts";
import { pickSerialPort } from "./monitor.ts";
import { fingerprint, openProject } from "./project.ts";
import { SourceWatcher } from "./source-watcher.ts";
import type {
  CoreDevHandle,
  CoreResult,
  DevOptions,
  DevStage,
  EventSink,
  Firmware,
} from "./types.ts";

/** Time for a board that left its bootloader to come up as a serial port. */
const ENUMERATION_TIMEOUT_MS = 10_000;
const ENUMERATION_POLL_MS = 250;
const SERIAL_PATH = /^(?:\/dev\/|COM\d+$)/u;

interface DevFirmware extends Firmware {
  readonly manifest: BoardManifest;
  readonly baud: number;
}

interface ActiveMonitor {
  readonly board: BoardId;
  readonly port: string;
  readonly session: MonitorSession;
  readonly ended: Promise<void>;
}

class DevSession {
  readonly #options: DevOptions;
  readonly #onEvent: EventSink;
  readonly #sources: SourceWatcher;
  readonly #client: FlasherClient;
  #stopping = false;
  #cycle = 0;
  /** Fingerprint of the sources that run on the board. */
  #running: string | undefined;
  #monitor: ActiveMonitor | undefined;

  constructor(options: DevOptions, onEvent: EventSink) {
    this.#options = options;
    this.#onEvent = onEvent;
    this.#sources = new SourceWatcher(options.projectRoot);
    this.#client = new FlasherClient(options.flasherOptions);
  }

  requestStop(): void {
    this.#stopping = true;
    this.#sources.close();
  }

  /** One cycle at a time; changes during a cycle lead to one more. */
  async run(): Promise<void> {
    const unsubscribe = onAbort(this.#options.signal, () => this.requestStop());
    try {
      while (!this.#stopping) {
        await this.#update();
        await this.#sources.next();
      }
    } finally {
      unsubscribe();
      this.#sources.close();
      await this.#stopMonitor();
      await this.#client.close();
    }
  }

  #report(stage: DevStage, message?: string): void {
    if (!this.#stopping) {
      const details = message === undefined ? {} : { message };
      this.#onEvent({ type: "dev_cycle", cycle: this.#cycle, stage, ...details });
    }
  }

  async #update(): Promise<void> {
    const sources = await fingerprint(this.#options.projectRoot);
    if (sources === this.#running) {
      return;
    }
    this.#cycle += 1;
    this.#running = undefined;
    const outcome = await this.#runCycle();
    if (outcome.ok) {
      this.#running = sources;
    } else {
      this.#report("error", outcome.message);
    }
    this.#report("watching");
  }

  /** A failed build leaves the old firmware and its monitor running. */
  async #runCycle(): Promise<CoreResult<unknown>> {
    this.#report("rebuilding");
    const built = await this.#rebuild();
    if (!built.ok || this.#stopping) {
      return built;
    }
    const port = await this.#replaceFirmware(built.value);
    if (port.ok && !this.#stopping) {
      this.#startMonitor(built.value, port.value);
    }
    return port;
  }

  async #rebuild(): Promise<CoreResult<DevFirmware>> {
    const { projectRoot, search } = this.#options;
    try {
      const { board: manifest, config } = await openProject(this.#options);
      const options = { projectRoot, board: manifest.id, ...(search && { search }) };
      const result = await build(options, this.#onEvent);
      if (!result.ok) {
        return result;
      }
      const { board, firmware } = result;
      const { baud } = config.serial;
      return { ok: true, value: { board, artifactPath: firmware.artifactPath, manifest, baud } };
    } catch (error) {
      return this.#configFailure(error);
    }
  }

  #configFailure(error: unknown): CoreResult<never> {
    if (!(error instanceof ConfigError)) {
      throw error;
    }
    const { code, message } = error;
    const failure = { ok: false, code, message } as const;
    emitFailure(failure, this.#onEvent);
    return failure;
  }

  /** Returns the serial port of the board after flashing. */
  async #replaceFirmware(firmware: DevFirmware): Promise<CoreResult<string>> {
    const previous = await this.#stopMonitor();
    const port = previous?.board === firmware.board ? previous.port : this.#options.port;
    this.#report("flashing");
    const flashed = await flashFirmware(this.#client, firmware, port, this.#onEvent);
    if (!flashed.ok) {
      return flashed;
    }
    const { port: flashedPort } = flashed.value;
    return SERIAL_PATH.test(flashedPort)
      ? { ok: true, value: flashedPort }
      : this.#awaitSerialPort(firmware.manifest);
  }

  /** The firmware of a board that was flashed as a USB drive has its own serial port. */
  async #awaitSerialPort(board: BoardManifest): Promise<CoreResult<string>> {
    const deadline = performance.now() + ENUMERATION_TIMEOUT_MS;
    const isWaiting = (): boolean => !this.#stopping && performance.now() < deadline;
    let port = pickSerialPort(board, await this.#client.detect(board.id));
    while (!port.ok && port.code === "PORT_NOT_FOUND" && isWaiting()) {
      await Bun.sleep(ENUMERATION_POLL_MS);
      port = pickSerialPort(board, await this.#client.detect(board.id));
    }
    if (!port.ok && !this.#stopping) {
      emitFailure(port, this.#onEvent);
    }
    return port;
  }

  #startMonitor({ board, baud }: DevFirmware, port: string): void {
    this.#report("monitoring");
    const session = this.#client.monitor({ port, baud }, forwardSerial(this.#onEvent));
    this.#monitor = { board, port, session, ended: this.#followMonitor(session) };
  }

  async #followMonitor({ done }: MonitorSession): Promise<void> {
    const result = await done;
    if (!result.ok) {
      this.#running = undefined;
      emitFailure(result, this.#onEvent);
      this.#report("error", result.message);
    }
  }

  async #stopMonitor(): Promise<ActiveMonitor | undefined> {
    const monitor = this.#monitor;
    this.#monitor = undefined;
    await monitor?.session.stop();
    await monitor?.ended;
    return monitor;
  }
}

/** Builds, flashes and monitors, then again after every change until stopped. */
export async function dev(
  options: DevOptions,
  onEvent: EventSink = discardEvent,
): Promise<CoreDevHandle> {
  await openProject(options);
  const session = new DevSession(options, onEvent);
  const done = session.run();
  const stop = async (): Promise<void> => {
    session.requestStop();
    await done;
  };
  return { stop, done };
}
