import {
  Bytes,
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

export class Uart implements HalDevice {
  readonly #bus: UartBusRef;
  readonly #config: UartConfig;
  readonly #rx: Bytes<number>;
  readonly #tx: Bytes<number>;
  readonly #line: Bytes<number>;
  #discarding = false;
  #uart: UartHal | undefined;
  #offset = 0;
  #length = 0;

  constructor(bus: UartBusRef, options: UartOptions) {
    const { tx, rx, baud = 9600, rxBufferSize = 64, txBufferSize = 32 } = options;
    this.#bus = bus;
    this.#config = { tx, rx, baud };
    this.#rx = new Bytes(Math.max(1, rxBufferSize));
    this.#line = new Bytes(rxBufferSize + 1);
    this.#tx = new Bytes(txBufferSize);
  }

  attachHal({ uart }: Hal): void {
    this.#uart = uart;
    this.#discarding = false;
    this.#offset = 0;
    this.#length = 0;
    uart.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#uart = undefined;
  }

  async write(text: string): Promise<Result<void, UartError | "buffer_overflow">> {
    const encoded = encodeUtf8(text, this.#tx);
    return encoded.ok ? this.#write(encoded.value) : encoded;
  }

  async writeByte(value: u8): Promise<Result<void, UartError>> {
    return this.#write(Uint8Array.of(value));
  }

  async #write(bytes: Uint8Array): Promise<Result<void, UartError>> {
    if (this.#uart === undefined) {
      return err("framing");
    }
    await this.#uart.write(this.#bus, bytes);
    return ok(undefined);
  }

  async readByte(): Promise<Result<u8, UartError>> {
    while (this.#discarding) {
      const byte = await this.#nextByte();
      if (!byte.ok) {
        return byte;
      }
      this.#discarding = byte.value !== LF;
    }
    return this.#nextByte();
  }

  async #nextByte(): Promise<Result<u8, UartError>> {
    if (this.#uart === undefined) {
      return err("framing");
    }
    if (this.#offset === this.#length) {
      const result = await this.#uart.read(this.#bus, this.#rx.raw());
      if (!result.ok) {
        return result;
      }
      this.#length = result.value;
      this.#offset = 0;
    }
    const byte = this.#rx.get(this.#offset);
    this.#offset += 1;
    return ok(byte);
  }

  async readLine(): Promise<Result<string, UartError | "buffer_overflow">> {
    let length = 0;
    let byte = await this.readByte();
    while (byte.ok && byte.value !== LF) {
      const limit = byte.value === CR ? this.#line.length : this.#line.length - 1;
      if (length >= limit) {
        this.#discarding = true;
        return err("buffer_overflow");
      }
      this.#line.set(length, byte.value);
      length += 1;
      byte = await this.readByte();
    }
    return byte.ok ? ok(decodeLine(this.#line, length)) : byte;
  }
}

function scalar(code: number): boolean {
  return code <= 0x10_ff_ff && (code < 0xd8_00 || code > 0xdf_ff);
}

function width(code: number): number {
  return 1 + Number(code > 0x7f) + Number(code > 0x7_ff) + Number(code > 0xff_ff);
}

const PREFIX = [0, 0, 0xc0, 0xe0, 0xf0];
const REPLACEMENT = 0xff_fd;

function encodeUtf8(text: string, into: Bytes<number>): Result<Uint8Array, "buffer_overflow"> {
  let offset = 0;
  for (const char of text) {
    const raw = char.codePointAt(0) ?? REPLACEMENT;
    const code = scalar(raw) ? raw : REPLACEMENT;
    const count = width(code);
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

function sequenceLength(first: u8): number {
  if (first < 0x80) {
    return 1;
  }
  if (first < 0xc2 || first > 0xf4) {
    return -1;
  }
  return 2 + Number(first >= 0xe0) + Number(first >= 0xf0);
}

function decodePoint(bytes: Bytes<number>, offset: number, end: number): number {
  const first = bytes.get(offset);
  const count = sequenceLength(first);
  if (count === 1) {
    return first;
  }
  if (count === -1 || offset + count > end) {
    return -1;
  }
  let code = first & (0x7f >> count);
  for (let i = offset + 1; i < offset + count; i += 1) {
    if ((bytes.get(i) & 0xc0) !== 0x80) {
      return -1;
    }
    code = (code << 6) | (bytes.get(i) & 0x3f);
  }
  return scalar(code) && width(code) === count ? code : -1;
}

function decodeLine(line: Bytes<number>, length: number): string {
  const end = length > 0 && line.get(length - 1) === CR ? length - 1 : length;
  let text = "";
  let offset = 0;
  while (offset < end) {
    const code = decodePoint(line, offset, end);
    text += String.fromCodePoint(code === -1 ? REPLACEMENT : code);
    offset += width(code);
  }
  return text;
}
