import {
  type Hal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Pin,
  type Result,
  type bool,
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

export interface IP236xOptions extends I2cDeviceOptions {
  readonly intPin?: Pin<number, "gpio">;
}
export interface Ip236xReading {
  readonly batteryMv: u16;
  readonly busMv: u16;
  readonly batteryMa: i16;
  readonly busMa: i16;
  readonly charging: bool;
  readonly discharging: bool;
  readonly fastCharge: bool;
}
export interface Sw2303Reading {
  readonly busMv: u16;
  readonly busMa: u16;
  readonly protocol: u8;
  readonly online: bool;
}

/** Serializes complete power negotiations and samples across I2C transfers. */
export abstract class PowerDevice implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  protected readonly queue = new DeviceQueue<I2cError>("bus_error");

  constructor(bus: I2cBusRef, options: I2cDeviceOptions, address: u8) {
    const { sda, scl, frequency = hz(100_000) } = options;
    this.#bus = bus;
    this.#address = options.address ?? address;
    this.#config = { sda, scl, frequency };
  }

  attachHal(hal: Hal): void {
    this.queue.attach(hal);
    hal.i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.queue.detach();
  }

  protected async registers(
    session: DeviceSession,
    reg: u8,
    size: number,
  ): Promise<Result<DataView, I2cError>> {
    if (!session.attached) {
      return err("bus_error");
    }
    const data = new Uint8Array(size);
    const result = await session.hal.i2c.writeRead(
      this.#bus,
      this.#address,
      Uint8Array.of(reg),
      data,
    );
    return result.ok ? ok(new DataView(data.buffer)) : result;
  }

  protected async send(session: DeviceSession, data: Uint8Array): Promise<Result<void, I2cError>> {
    if (!session.attached) {
      return err("bus_error");
    }
    return session.hal.i2c.write(this.#bus, this.#address, data);
  }
}

type Chip = "ip2368" | "ip2366" | "ip2363" | "ip2369";

function decode(chip: Chip, state: DataView, volts: DataView, amps: DataView): Ip236xReading {
  const flags = state.getUint8(0);
  const mode = chip === "ip2369" ? flags : state.getUint8(1);
  return {
    batteryMv: volts.getUint16(0, true),
    busMv: volts.getUint16(2, true),
    batteryMa: amps.getInt16(0, true),
    busMa: amps.getInt16(2, true),
    charging: (flags & 0x20) !== 0,
    discharging: chip !== "ip2363" && (flags & 8) !== 0,
    fastCharge: (mode & 0xc0) === 0x40,
  };
}

abstract class IP236x extends PowerDevice {
  readonly #chip: Chip;
  readonly #intPin: Pin<number, "gpio"> | undefined;

  constructor(bus: I2cBusRef, options: IP236xOptions, chip: Chip) {
    super(bus, options, 0x75);
    this.#intPin = options.intPin;
    this.#chip = chip;
  }

  async #wake({ hal }: DeviceSession): Promise<void> {
    const pin = this.#intPin;
    if (pin !== undefined) {
      hal.gpio.configure(pin, "output");
      hal.gpio.write(pin, true);
      await hal.clock.sleep(ms(100));
      hal.gpio.configure(pin, "input");
    }
  }

  async read(): Promise<Result<Ip236xReading, I2cError>> {
    return this.queue.run(async (session) => {
      await this.#wake(session);
      const state = await this.registers(session, 0x31, this.#chip === "ip2369" ? 1 : 2);
      if (!state.ok) {
        return state;
      }
      const volts = await this.registers(session, 0x50, 4);
      if (!volts.ok) {
        return volts;
      }
      const amps = await this.registers(session, 0x6e, 4);
      return amps.ok ? ok(decode(this.#chip, state.value, volts.value, amps.value)) : amps;
    });
  }
}

export class IP2368 extends IP236x {
  constructor(bus: I2cBusRef, options: IP236xOptions) {
    super(bus, options, "ip2368");
  }
}

export class IP2366 extends IP236x {
  constructor(bus: I2cBusRef, options: IP236xOptions) {
    super(bus, options, "ip2366");
  }
}

export class IP2363 extends IP236x {
  constructor(bus: I2cBusRef, options: IP236xOptions) {
    super(bus, options, "ip2363");
  }
}

export class IP2369 extends IP236x {
  constructor(bus: I2cBusRef, options: IP236xOptions) {
    super(bus, options, "ip2369");
  }
}

export class SW2303 extends PowerDevice {
  constructor(bus: I2cBusRef, options: I2cDeviceOptions) {
    super(bus, options, 0x3c);
  }

  async read(): Promise<Result<Sw2303Reading, I2cError>> {
    return this.queue.run(async (session) => {
      const data = await this.registers(session, 1, 6);
      if (!data.ok) {
        return data;
      }
      const protocol = data.value.getUint8(0);
      const busMv = (data.value.getUint16(2, true) & 0x0f_ff) * 6;
      const busMa = Math.floor((data.value.getUint16(4, true) & 0x0f_ff) * 2.5);
      return ok({ busMv, busMa, protocol, online: busMv > 0 });
    });
  }
}
