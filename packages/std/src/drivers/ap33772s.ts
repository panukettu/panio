import {
  type I2cBusRef,
  type I2cError,
  type Result,
  type bool,
  type u16,
  type u8,
  err,
  ms,
  ok,
} from "@0xp/panio/hal";

import type { DeviceSession } from "../bus.ts";
import type { I2cDeviceOptions } from "../types.ts";
import { PowerDevice } from "./chargers.ts";

export type AP33772SOptions = I2cDeviceOptions;

export interface Ap33772sStatus {
  readonly voltageMv: u16;
  readonly currentMa: u16;
  readonly tempC: u8;
  readonly ready: bool;
  readonly newPdo: bool;
}
export type Ap33772sError = I2cError | "invalid" | "failed" | "not_supported";

function status(flags: number, voltage: DataView, data: DataView): Ap33772sStatus {
  return {
    voltageMv: voltage.getUint16(0, true) * 80,
    currentMa: data.getUint8(0) * 24,
    tempC: data.getUint8(1),
    ready: (flags & 2) !== 0,
    newPdo: (flags & 4) !== 0,
  };
}

function countPdos(data: DataView): number {
  let count = 0;
  for (let i = 1; i < 26; i += 2) {
    if ((data.getUint8(i) & 0x80) !== 0) {
      count += 1;
    }
  }
  return count;
}

function result(code: number): Result<void, Ap33772sError> {
  if (code === 1) {
    return ok(undefined);
  }
  if (code === 2) {
    return err("invalid");
  }
  return err(code === 3 ? "not_supported" : "failed");
}

function inRange(index: number, min: number, max: number): boolean {
  return Number.isInteger(index) && index >= min && index <= max;
}

export class AP33772S extends PowerDevice {
  constructor(bus: I2cBusRef, options: I2cDeviceOptions) {
    super(bus, options, 0x52);
  }

  async readStatus(): Promise<Result<Ap33772sStatus, I2cError>> {
    return this.queue.run(async (session) => {
      const flags = await this.registers(session, 1, 1);
      if (!flags.ok) {
        return flags;
      }
      const voltage = await this.registers(session, 0x11, 2);
      if (!voltage.ok) {
        return voltage;
      }
      const data = await this.readBytes(session, [0x12, 0x13]);
      return data.ok ? ok(status(flags.value.getUint8(0), voltage.value, data.value)) : data;
    });
  }

  async readPdoCount(): Promise<Result<u8, I2cError>> {
    return this.queue.run(async (session) => {
      const data = await this.registers(session, 0x20, 26);
      return data.ok ? ok(countPdos(data.value)) : data;
    });
  }

  async requestFixed(pdoIndex: u8, currentIndex: u8 = 15): Promise<Result<void, Ap33772sError>> {
    return this.#request(pdoIndex, currentIndex, 0);
  }

  async requestPps(
    pdoIndex: u8,
    voltageMv: u16,
    currentIndex: u8 = 15,
  ): Promise<Result<void, Ap33772sError>> {
    const units = voltageMv / (pdoIndex < 8 ? 100 : 200);
    if (!inRange(units, 1, 255)) {
      return err("invalid");
    }
    return this.#request(pdoIndex, currentIndex, units);
  }

  async #request(
    index: number,
    current: number,
    voltage: number,
  ): Promise<Result<void, Ap33772sError>> {
    if (!inRange(index, 1, 13) || !inRange(current, 0, 15)) {
      return err("invalid");
    }
    return this.queue.run(async (session) => {
      const written = await this.send(
        session,
        Uint8Array.of(0x31, voltage, (index << 4) | current),
      );
      return written.ok ? this.#poll(session) : written;
    });
  }

  async #poll(session: DeviceSession): Promise<Result<void, Ap33772sError>> {
    let ready = false;
    for (let polls = 0; polls < 100;) {
      const response = await this.registers(session, ready ? 0x33 : 0x01, 1);
      if (!response.ok) {
        return response;
      }
      const code = response.value.getUint8(0) & (ready ? 7 : 2);
      if (code === 0) {
        polls += 1;
        await session.hal.clock.sleep(ms(5));
      } else if (ready) {
        return result(code);
      } else {
        ready = true;
      }
    }
    return err("timeout");
  }
}
