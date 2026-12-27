import {
  Bytes,
  Channel,
  type Hal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Pin,
  type Result,
  type SpiBusRef,
  type SpiConfig,
  type SpiError,
  type SpiMode,
  type bool,
  type u8,
  createPin,
  err,
  hz,
  ok,
} from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";

/** Lasts from attach to detach. */
export interface DeviceSession {
  readonly hal: Hal;
  readonly turn: Channel<void, 1>;
  attached: bool;
}

/** Runs the operations of a device one at a time, in call order. Not part of the app API. */
export class DeviceQueue<E> {
  readonly #detachedError: E;
  #session: DeviceSession | undefined;

  constructor(detachedError: E) {
    this.#detachedError = detachedError;
  }

  attach(hal: Hal): void {
    this.detach();
    this.#session = { hal, turn: new Channel(1), attached: true };
  }

  detach(): void {
    if (this.#session !== undefined) {
      this.#session.attached = false;
      this.#session = undefined;
    }
  }

  async run<T, F>(
    operate: (session: DeviceSession) => Promise<Result<T, F>>,
  ): Promise<Result<T, E | F>> {
    const session = this.#session;
    if (session === undefined) {
      return err(this.#detachedError);
    }
    await session.turn.send(undefined);
    try {
      const result = session.attached ? await operate(session) : err(this.#detachedError);
      return session.attached ? result : err(this.#detachedError);
    } finally {
      session.turn.tryRecv();
    }
  }
}

function store(bytes: Uint8Array, into: u8[]): void {
  for (const [index, byte] of bytes.entries()) {
    into[index] = byte;
  }
}

export interface I2cDeviceOptions {
  readonly sda: Pin<number, "i2c_sda">;
  readonly scl: Pin<number, "i2c_scl">;
  readonly address: u8;
  /** 100 kHz by default. */
  readonly frequencyHz?: number;
  /** Most bytes per direction of a transfer; 32 by default. */
  readonly bufferSize?: number;
}

/** Raw access to a chip without a driver. */
export class I2cDevice implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #bufferSize: number;
  readonly #queue = new DeviceQueue<I2cError>("bus_error");

  constructor(bus: I2cBusRef, options: I2cDeviceOptions) {
    const { sda, scl, address, frequencyHz = 100_000, bufferSize = 32 } = options;
    this.#bus = bus;
    this.#address = address;
    this.#config = { sda, scl, frequency: hz(frequencyHz) };
    this.#bufferSize = bufferSize;
  }

  attachHal(hal: Hal): void {
    this.#queue.attach(hal);
    hal.i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#queue.detach();
  }

  async write(data: readonly u8[]): Promise<Result<void, I2cError | "buffer_overflow">> {
    return this.#transfer(data, []);
  }

  /** Fills `out`. */
  async read(out: u8[]): Promise<Result<void, I2cError | "buffer_overflow">> {
    return this.#transfer([], out);
  }

  /** Fills `rx` after a repeated start. */
  async writeRead(
    tx: readonly u8[],
    rx: u8[],
  ): Promise<Result<void, I2cError | "buffer_overflow">> {
    return this.#transfer(tx, rx);
  }

  async readReg(reg: u8): Promise<Result<u8, I2cError>> {
    return this.#queue.run(async ({ hal }) => {
      const value = new Bytes(1);
      const result = await this.#exchange(hal, Uint8Array.of(reg), value.raw());
      return result.ok ? ok(value.get(0)) : result;
    });
  }

  async writeReg(reg: u8, value: u8): Promise<Result<void, I2cError>> {
    return this.#queue.run(async ({ hal }) =>
      this.#exchange(hal, Uint8Array.of(reg, value), new Uint8Array()),
    );
  }

  /** The bus works on copies: the arrays may change after the call. */
  async #transfer(
    tx: readonly u8[],
    rx: u8[],
  ): Promise<Result<void, I2cError | "buffer_overflow">> {
    if (Math.max(tx.length, rx.length) > this.#bufferSize) {
      return err("buffer_overflow");
    }
    if (tx.length + rx.length === 0) {
      return ok(undefined);
    }
    const sent = Uint8Array.from(tx);
    const received = new Uint8Array(rx.length);
    const result = await this.#queue.run(async ({ hal }) => this.#exchange(hal, sent, received));
    if (result.ok) {
      store(received, rx);
    }
    return result;
  }

  async #exchange({ i2c }: Hal, tx: Uint8Array, rx: Uint8Array): Promise<Result<void, I2cError>> {
    if (rx.length === 0) {
      return i2c.write(this.#bus, this.#address, tx);
    }
    if (tx.length === 0) {
      return i2c.read(this.#bus, this.#address, rx);
    }
    return i2c.writeRead(this.#bus, this.#address, tx, rx);
  }
}

export interface SpiDeviceOptions {
  readonly sck: Pin<number, "spi_sck">;
  readonly mosi: Pin<number, "spi_mosi">;
  readonly miso?: Pin<number, "spi_miso">;
  /** Low for the length of each transfer. */
  readonly cs?: Pin<number, "gpio">;
  /** 1 MHz by default. */
  readonly frequencyHz?: number;
  /** 0 by default. */
  readonly mode?: SpiMode;
  /** Most bytes of a transfer; 32 by default. */
  readonly bufferSize?: number;
}

/** The HAL drives `cs` as a plain output, which any GPIO can be. */
function spiConfig(options: SpiDeviceOptions): SpiConfig {
  const { sck, mosi, miso, cs, frequencyHz = 1_000_000, mode = 0 } = options;
  return {
    sck,
    mosi,
    frequency: hz(frequencyHz),
    mode,
    ...(miso !== undefined ? { miso } : {}),
    ...(cs !== undefined ? { cs: createPin(cs.id, cs.name, ["spi_cs"]) } : {}),
  };
}

/** Raw access to a chip without a driver. */
export class SpiDevice implements HalDevice {
  readonly #bus: SpiBusRef;
  readonly #config: SpiConfig;
  readonly #bufferSize: number;
  readonly #queue = new DeviceQueue<SpiError>("timeout");

  constructor(bus: SpiBusRef, options: SpiDeviceOptions) {
    this.#bus = bus;
    this.#config = spiConfig(options);
    this.#bufferSize = options.bufferSize ?? 32;
  }

  attachHal(hal: Hal): void {
    this.#queue.attach(hal);
    hal.spi.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#queue.detach();
  }

  async write(data: readonly u8[]): Promise<Result<void, SpiError | "buffer_overflow">> {
    const sent = Uint8Array.from(data);
    return this.#run(sent.length, async ({ spi }) => spi.write(this.#bus, sent));
  }

  /** Exchanges as many bytes as the shorter array has. */
  async transfer(tx: readonly u8[], rx: u8[]): Promise<Result<void, SpiError | "buffer_overflow">> {
    const received = new Uint8Array(Math.min(tx.length, rx.length));
    const sent = Uint8Array.from(tx).subarray(0, received.length);
    const result = await this.#run(sent.length, async ({ spi }) =>
      spi.transfer(this.#bus, sent, received),
    );
    if (result.ok) {
      store(received, rx);
    }
    return result;
  }

  /** Other devices may have configured the bus since the last transfer. */
  async #run(
    length: number,
    transfer: (hal: Hal) => Promise<Result<void, SpiError>>,
  ): Promise<Result<void, SpiError | "buffer_overflow">> {
    if (length > this.#bufferSize) {
      return err("buffer_overflow");
    }
    if (length === 0) {
      return ok(undefined);
    }
    return this.#queue.run(async ({ hal }) => {
      hal.spi.configure(this.#bus, this.#config);
      return transfer(hal);
    });
  }
}
