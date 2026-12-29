import {
  Bytes,
  Channel,
  type Hal,
  type Pin,
  type Result,
  type UartBusRef,
  type UartConfig,
  type UartError,
  type UartHal,
  type u8,
  err,
  ok,
} from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";
import { decodeUtf8Bounded, isScalar, utf8Width } from "./utf8.ts";

export type { UartError } from "@0xp/panio/hal";

export interface UartOptions {
  readonly tx: Pin<number, "uart_tx">;
  readonly rx: Pin<number, "uart_rx">;
  readonly baud?: number;
  readonly rxBufferSize?: number;
  readonly txBufferSize?: number;
}

const LF = 10;
const CR = 13;

class UartSession {
  readonly uart: UartHal;
  readonly reads = new Channel<void, 1>(1);
  readonly writes = new Channel<void, 1>(1);
  readonly rx: Bytes<number>;
  readonly tx: Bytes<number>;
  readonly line: Bytes<number>;
  offset = 0;
  length = 0;
  discarding = false;
  cancelRead: (() => void) | undefined;

  constructor(uart: UartHal, rxSize: number, txSize: number) {
    this.uart = uart;
    this.rx = new Bytes(Math.max(1, rxSize));
    this.line = new Bytes(rxSize + 1);
    this.tx = new Bytes(txSize);
  }
}

export class Uart implements HalDevice {
  readonly #bus: UartBusRef;
  readonly #config: UartConfig;
  readonly #rxSize: number;
  readonly #txSize: number;
  #session: UartSession | undefined;

  constructor(bus: UartBusRef, options: UartOptions) {
    const { tx, rx, baud = 9600, rxBufferSize = 64, txBufferSize = 32 } = options;
    this.#bus = bus;
    this.#config = { tx, rx, baud };
    this.#rxSize = rxBufferSize;
    this.#txSize = txBufferSize;
  }

  attachHal({ uart }: Hal): void {
    this.detachHal();
    uart.configure(this.#bus, this.#config);
    this.#session = new UartSession(uart, this.#rxSize, this.#txSize);
  }

  detachHal(): void {
    this.#session?.cancelRead?.();
    this.#session = undefined;
  }

  async write(text: string): Promise<Result<void, UartError | "buffer_overflow">> {
    return this.#run("writes", async ({ uart, tx }) => {
      const encoded = encodeUtf8(text, tx);
      if (!encoded.ok) {
        return encoded;
      }
      await uart.write(this.#bus, encoded.value);
      return ok(undefined);
    });
  }

  async writeByte(value: u8): Promise<Result<void, UartError>> {
    return this.#run("writes", async ({ uart }) => {
      await uart.write(this.#bus, Uint8Array.of(value));
      return ok(undefined);
    });
  }

  async readByte(): Promise<Result<u8, UartError>> {
    return this.#run("reads", async (session) => this.#readByte(session));
  }

  async readLine(): Promise<Result<string, UartError | "buffer_overflow">> {
    return this.#run("reads", async (session) => this.#readLine(session));
  }

  async #run<T, E>(
    direction: "reads" | "writes",
    transfer: (session: UartSession) => Promise<Result<T, E>>,
  ): Promise<Result<T, E | "framing">> {
    const session = this.#session;
    if (session === undefined) {
      return err("framing");
    }
    const queue = session[direction];
    await queue.send(undefined);
    try {
      if (this.#session !== session) {
        return err("framing");
      }
      const result = await transfer(session);
      return this.#session === session ? result : err("framing");
    } finally {
      queue.tryRecv();
    }
  }

  async #fill(session: UartSession): Promise<Result<number, UartError>> {
    if (this.#session !== session) {
      return err("framing");
    }
    const detached = new Promise<Result<never, UartError>>((resolve) => {
      session.cancelRead = () => resolve(err("framing"));
    });
    try {
      return await Promise.race([session.uart.read(this.#bus, session.rx.raw()), detached]);
    } finally {
      session.cancelRead = undefined;
    }
  }

  async #nextByte(session: UartSession): Promise<Result<u8, UartError>> {
    while (session.offset === session.length) {
      const result = await this.#fill(session);
      if (!result.ok) {
        return result;
      }
      session.length = result.value;
      session.offset = 0;
    }
    if (this.#session !== session) {
      return err("framing");
    }
    const byte = session.rx.get(session.offset);
    session.offset += 1;
    return ok(byte);
  }

  async #readByte(session: UartSession): Promise<Result<u8, UartError>> {
    while (session.discarding) {
      const byte = await this.#nextByte(session);
      if (!byte.ok) {
        return byte;
      }
      session.discarding = byte.value !== LF;
    }
    return this.#nextByte(session);
  }

  async #readLine(session: UartSession): Promise<Result<string, UartError | "buffer_overflow">> {
    const { line } = session;
    let length = 0;
    let byte = await this.#readByte(session);
    while (byte.ok && byte.value !== LF) {
      const limit = byte.value === CR ? line.length : line.length - 1;
      if (length >= limit) {
        session.discarding = true;
        return err("buffer_overflow");
      }
      line.set(length, byte.value);
      length += 1;
      byte = await this.#readByte(session);
    }
    return byte.ok ? decodeLine(line, length, this.#rxSize) : byte;
  }
}

function decodeLine(
  line: Bytes<number>,
  length: number,
  maxBytes: number,
): Result<string, "buffer_overflow"> {
  const end = length > 0 && line.get(length - 1) === CR ? length - 1 : length;
  return decodeUtf8Bounded(line.raw(), end, maxBytes);
}

const PREFIX = [0, 0, 0xc0, 0xe0, 0xf0];
const REPLACEMENT = 0xff_fd;

function encodeUtf8(text: string, into: Bytes<number>): Result<Uint8Array, "buffer_overflow"> {
  let offset = 0;
  for (const char of text) {
    const raw = char.codePointAt(0) ?? REPLACEMENT;
    const code = isScalar(raw) ? raw : REPLACEMENT;
    const count = utf8Width(code);
    if (offset + count > into.length) {
      return err("buffer_overflow");
    }
    into.set(offset, (PREFIX[count] ?? 0) | (code >> (6 * (count - 1))));
    for (let i = 1; i < count; i += 1) {
      into.set(offset + i, 0x80 | ((code >> (6 * (count - i - 1))) & 0x3f));
    }
    offset += count;
  }
  return ok(into.raw().subarray(0, offset));
}
