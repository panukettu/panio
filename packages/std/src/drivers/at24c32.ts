import {
  type Hal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Result,
  type bool,
  type u16,
  type u8,
  err,
  hz,
  ms,
  ok,
} from "@0xp/panio/hal";

import { DeviceQueue, type DeviceSession } from "../bus.ts";
import type { HalDevice, I2cDeviceOptions } from "../types.ts";

const SIZE = 4096;
const PAGE = 32;
/** Later versions of the chip write a page in 5 ms, the first one took up to 20 ms. */
const WRITE_MS = 5;
const MAX_POLLS = 20;

export interface AT24C32Options extends I2cDeviceOptions {
  /** Most data bytes of a transfer; 32 by default. */
  readonly bufferSize?: number;
}

export type At24c32Error = I2cError | "invalid_address";

function requireBufferSize(bytes: number): number {
  if (!Number.isInteger(bytes) || bytes <= 0) {
    throw new RangeError(`bufferSize must be a positive integer, not ${bytes}`);
  }
  return bytes;
}

function isInside(address: number, length: number): bool {
  return Number.isInteger(address) && address >= 0 && address + length <= SIZE;
}

function addressBytes(address: u16): readonly u8[] {
  return [address >> 8, address & 0xff];
}

/** 4 KiB of EEPROM. */
export class AT24C32 implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #bufferSize: number;
  readonly #queue = new DeviceQueue<I2cError>("bus_error");

  constructor(bus: I2cBusRef, options: AT24C32Options) {
    const { sda, scl, address = 0x50, frequency = hz(100_000), bufferSize = 32 } = options;
    this.#bus = bus;
    this.#address = address;
    this.#config = { sda, scl, frequency };
    this.#bufferSize = requireBufferSize(bufferSize);
  }

  attachHal(hal: Hal): void {
    this.#queue.attach(hal);
    hal.i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#queue.detach();
  }

  /** Fills `into`. */
  async read(address: u16, into: u8[]): Promise<Result<void, At24c32Error>> {
    const received = new Uint8Array(into.length);
    const result = await this.#read(address, received);
    for (const [index, byte] of result.ok ? received.entries() : []) {
      into[index] = byte;
    }
    return result;
  }

  /** Resolves once the chip has stored all of `data`. After an error, a part may be stored. */
  async write(address: u16, data: readonly u8[]): Promise<Result<void, At24c32Error>> {
    const bytes = Uint8Array.from(data);
    if (!isInside(address, bytes.length)) {
      return err("invalid_address");
    }
    return this.#queue.run(async (session) => {
      let written: Result<void, I2cError> = ok(undefined);
      for (let done = 0; written.ok && done < bytes.length;) {
        const room = PAGE - ((address + done) % PAGE);
        const chunk = bytes.subarray(done, done + Math.min(room, this.#bufferSize));
        written = await this.#writePage(session, address + done, chunk);
        done += chunk.length;
      }
      return written;
    });
  }

  async readByte(address: u16): Promise<Result<u8, At24c32Error>> {
    const received = new Uint8Array(1);
    const result = await this.#read(address, received);
    return result.ok ? ok(received[0] ?? 0) : result;
  }

  async writeByte(address: u16, value: u8): Promise<Result<void, At24c32Error>> {
    return this.write(address, [value]);
  }

  async #read(address: u16, into: Uint8Array): Promise<Result<void, At24c32Error>> {
    if (!isInside(address, into.length)) {
      return err("invalid_address");
    }
    return this.#queue.run(async (session) => {
      const { i2c } = session.hal;
      let result: Result<void, I2cError> = ok(undefined);
      for (let done = 0; result.ok && done < into.length; done += this.#bufferSize) {
        const command = Uint8Array.from(addressBytes(address + done));
        const chunk = into.subarray(done, done + this.#bufferSize);
        result = session.attached
          ? await i2c.writeRead(this.#bus, this.#address, command, chunk)
          : err("bus_error");
      }
      return result;
    });
  }

  /** `data` must not go past the end of the page: the rest would land at its start. */
  async #writePage(
    session: DeviceSession,
    address: u16,
    data: Uint8Array,
  ): Promise<Result<void, I2cError>> {
    const position = addressBytes(address);
    const written = await this.#send(session, Uint8Array.of(...position, ...data));
    if (!written.ok) {
      return written;
    }
    await session.hal.clock.sleep(ms(WRITE_MS));
    return this.#waitUntilStored(session, Uint8Array.from(position));
  }

  /** The chip acknowledges its address again once it has written the page. */
  async #waitUntilStored(
    session: DeviceSession,
    position: Uint8Array,
  ): Promise<Result<void, I2cError>> {
    let stored = await this.#send(session, position);
    for (let polls = 0; !stored.ok && stored.error === "nack" && polls < MAX_POLLS; polls += 1) {
      await session.hal.clock.sleep(ms(1));
      stored = await this.#send(session, position);
    }
    return stored;
  }

  async #send({ hal, attached }: DeviceSession, data: Uint8Array): Promise<Result<void, I2cError>> {
    return attached ? hal.i2c.write(this.#bus, this.#address, data) : err("bus_error");
  }
}
