import {
  type Hal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Result,
  type f32,
  type i16,
  type u8,
  err,
  hz,
  ms,
  ok,
} from "@0xp/panio/hal";

import { DeviceQueue, type DeviceSession } from "../bus.ts";
import type { HalDevice, I2cDeviceOptions } from "../types.ts";

/** The low bits select Z, Y, X and the temperature. */
const MEASURE = 0x3f;
const READ_MEASUREMENT = 0x4f;
const WRITE_REGISTER = 0x60;
const EXIT = 0x80;
const RESET = 0xf0;

const STATUS_ERROR = 0x10;
const CONVERSION_MS = 10;

interface Command {
  readonly data: Uint8Array;
  readonly settleMs: number;
}

function writeRegister(address: u8, value: u8): Command {
  return { data: Uint8Array.of(WRITE_REGISTER, 0, value, address << 2), settleMs: 0 };
}

const CONFIGURE: readonly Command[] = [
  { data: Uint8Array.of(EXIT), settleMs: 2 },
  { data: Uint8Array.of(RESET), settleMs: 3 },
  writeRegister(0, 0x7c), // GAIN_SEL 7, HALLCONF C
  writeRegister(1, 0), // TCMP_EN 0
  writeRegister(2, 0x0a), // RES 0, DIG_FILT 2, OSR 2
];

/** 0x0C to 0x0F with the pins A0 and A1; other versions of the chip have addresses up to 0x1B. */
export type MLX90393Options = I2cDeviceOptions;

/** The chip answers `sensor_error` when it rejects a measurement, for example after a brownout. */
export type Mlx90393Error = I2cError | "sensor_error";

export interface Mlx90393Reading {
  readonly xUt: f32;
  readonly yUt: f32;
  readonly zUt: f32;
  readonly tempC: f32;
}

function signed(word: number): i16 {
  return (word << 16) >> 16;
}

/** A status byte, the temperature and the three axes. */
function decode(data: Uint8Array): Mlx90393Reading {
  const [temperature = 0, x = 0, y = 0, z = 0] = [1, 3, 5, 7].map(
    (index) => ((data[index] ?? 0) << 8) | (data[index + 1] ?? 0),
  );
  return {
    xUt: signed(x) * 0.15,
    yUt: signed(y) * 0.15,
    zUt: signed(z) * 0.242,
    tempC: (temperature - 46_244) / 45.2 + 25,
  };
}

export class MLX90393 implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #queue = new DeviceQueue<I2cError>("bus_error");
  #configured: DeviceSession | undefined;

  constructor(bus: I2cBusRef, options: MLX90393Options) {
    const { sda, scl, address = 0x0c, frequency = hz(400_000) } = options;
    this.#bus = bus;
    this.#address = address;
    this.#config = { sda, scl, frequency };
  }

  attachHal(hal: Hal): void {
    this.#queue.attach(hal);
    hal.i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#queue.detach();
  }

  /** Takes one measurement. The first read, or one after an error, also resets the chip. */
  async read(): Promise<Result<Mlx90393Reading, Mlx90393Error>> {
    return this.#queue.run(async (session) => {
      const isConfigured = this.#configured === session;
      this.#configured = undefined;
      const configured = isConfigured ? ok(undefined) : await this.#configure(session);
      const reading = configured.ok ? await this.#measure(session) : configured;
      if (reading.ok && session.attached) {
        this.#configured = session;
      }
      return reading;
    });
  }

  async #configure(session: DeviceSession): Promise<Result<void, Mlx90393Error>> {
    for (const command of CONFIGURE) {
      const sent = await this.#send(session, command);
      if (!sent.ok) {
        return sent;
      }
    }
    return ok(undefined);
  }

  async #measure(session: DeviceSession): Promise<Result<Mlx90393Reading, Mlx90393Error>> {
    const started = await this.#send(session, {
      data: Uint8Array.of(MEASURE),
      settleMs: CONVERSION_MS,
    });
    if (!started.ok) {
      return started;
    }
    const received = new Uint8Array(9);
    const data = Uint8Array.of(READ_MEASUREMENT);
    const result = await this.#send(session, { data, settleMs: 0 }, received);
    return result.ok ? ok(decode(received)) : result;
  }

  async #send(
    { hal, attached }: DeviceSession,
    { data, settleMs }: Command,
    received: Uint8Array = new Uint8Array(1),
  ): Promise<Result<void, Mlx90393Error>> {
    if (!attached) {
      return err("bus_error");
    }
    const sent =
      data[0] === RESET
        ? await hal.i2c.write(this.#bus, this.#address, data)
        : await hal.i2c.writeRead(this.#bus, this.#address, data, received);
    if (!sent.ok) {
      return sent;
    }
    if (((received[0] ?? 0) & STATUS_ERROR) !== 0) {
      return err("sensor_error");
    }
    if (settleMs > 0) {
      await hal.clock.sleep(ms(settleMs));
    }
    return sent;
  }
}
