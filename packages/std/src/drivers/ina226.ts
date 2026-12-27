import {
  Bytes,
  type Hal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Result,
  type f32,
  type i16,
  type u16,
  type u8,
  err,
  hz,
  ms,
  ok,
} from "@0xp/panio/hal";

import { DeviceQueue, type DeviceSession } from "../bus.ts";
import type { HalDevice, I2cDeviceOptions } from "../types.ts";
import type { Ina219Reading } from "./ina219.ts";

const CONFIG = 0x00;

interface Continuous {
  readonly config: u16;
  /** Until every input has its first result. */
  readonly conversionMs: number;
}

export interface PowerSample {
  readonly shunt: i16;
  readonly bus: i16;
}

/** What INA226 and INA3221 share. Not part of the app API. */
export abstract class PowerMonitor implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #continuous: Continuous;
  readonly #queue = new DeviceQueue<I2cError>("bus_error");
  #configured: DeviceSession | undefined;

  constructor(bus: I2cBusRef, options: I2cDeviceOptions, continuous: Continuous) {
    const { sda, scl, address = 0x40, frequency = hz(400_000) } = options;
    this.#bus = bus;
    this.#address = address;
    this.#config = { sda, scl, frequency };
    this.#continuous = continuous;
  }

  attachHal(hal: Hal): void {
    this.#queue.attach(hal);
    hal.i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#queue.detach();
  }

  /** The bus voltage follows the shunt voltage in the register map. */
  protected async sample(shuntRegister: u8): Promise<Result<PowerSample, I2cError>> {
    return this.#queue.run(async (session) => {
      const configured = await this.#configure(session);
      if (!configured.ok) {
        return configured;
      }
      const shunt = await this.#word(session, shuntRegister);
      if (!shunt.ok) {
        return shunt;
      }
      const bus = await this.#word(session, shuntRegister + 1);
      return bus.ok ? ok({ shunt: shunt.value, bus: bus.value }) : bus;
    });
  }

  /** An INA231 has no chip ID to probe, and its B variant sleeps until it is configured. */
  async #configure(session: DeviceSession): Promise<Result<void, I2cError>> {
    if (this.#configured === session) {
      return ok(undefined);
    }
    const { config, conversionMs } = this.#continuous;
    const { i2c, clock } = session.hal;
    const data = Uint8Array.of(CONFIG, config >> 8, config & 0xff);
    const written = await i2c.write(this.#bus, this.#address, data);
    if (!written.ok || !session.attached) {
      return written;
    }
    await clock.sleep(ms(conversionMs));
    if (session.attached) {
      this.#configured = session;
    }
    return written;
  }

  async #word(session: DeviceSession, register: u8): Promise<Result<i16, I2cError>> {
    if (!session.attached) {
      return err("bus_error");
    }
    const data = new Bytes(2);
    const command = Uint8Array.of(register);
    const { i2c } = session.hal;
    const result = await i2c.writeRead(this.#bus, this.#address, command, data.raw());
    return result.ok ? ok((((data.get(0) << 8) | data.get(1)) << 16) >> 16) : result;
  }
}

/** 0 A for a shunt that is not a positive, finite resistance. */
export function powerReading(busVolts: f32, shuntVolts: f32, shuntOhms: f32): Ina219Reading {
  const isResistance = Number.isFinite(shuntOhms) && shuntOhms > 0;
  const currentAmps = isResistance ? shuntVolts / shuntOhms : 0;
  return { busVolts, shuntVolts, currentAmps, powerWatts: busVolts * currentAmps };
}

export interface INA226Options extends I2cDeviceOptions {
  /** 0.1 by default. */
  readonly shuntOhms?: f32;
}

export type Ina226Reading = Ina219Reading;

/** Also drives the INA231. */
export class INA226 extends PowerMonitor {
  readonly #shuntOhms: f32;

  constructor(bus: I2cBusRef, options: INA226Options) {
    // No averaging, 1.1 ms per conversion, shunt and bus.
    super(bus, options, { config: 0x41_27, conversionMs: 4 });
    this.#shuntOhms = options.shuntOhms ?? 0.1;
  }

  async read(): Promise<Result<Ina226Reading, I2cError>> {
    const sample = await this.sample(0x01);
    if (!sample.ok) {
      return sample;
    }
    const { shunt, bus } = sample.value;
    return ok(powerReading((bus & 0x7f_ff) * 1.25e-3, shunt * 2.5e-6, this.#shuntOhms));
  }
}
