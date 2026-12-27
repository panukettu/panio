import { type I2cBusRef, type I2cError, type Result, type f32, err, ok } from "@0xp/panio/hal";

import type { I2cDeviceOptions } from "../types.ts";
import type { Ina219Reading } from "./ina219.ts";
import { PowerMonitor, powerReading, requireShunt } from "./ina226.ts";

export interface INA3221Options extends I2cDeviceOptions {
  /** Of the channels without a value of their own; 0.1 by default. */
  readonly shuntOhms?: f32;
  readonly shunt1Ohms?: f32;
  readonly shunt2Ohms?: f32;
  readonly shunt3Ohms?: f32;
}

export type Ina3221Reading = Ina219Reading;

export type Ina3221Error = I2cError | "invalid_channel";

export class INA3221 extends PowerMonitor {
  readonly #shunts: readonly f32[];

  constructor(bus: I2cBusRef, options: INA3221Options) {
    // Three channels, no averaging, 1.1 ms per conversion, shunt and bus.
    super(bus, options, { config: 0x71_27, conversionMs: 9 });
    const { shuntOhms = 0.1, shunt1Ohms, shunt2Ohms, shunt3Ohms } = options;
    this.#shunts = [shunt1Ohms, shunt2Ohms, shunt3Ohms].map((ohms) =>
      requireShunt(ohms ?? shuntOhms),
    );
  }

  async read(channel: 1 | 2 | 3): Promise<Result<Ina3221Reading, Ina3221Error>> {
    const shuntOhms = this.#shunts[channel - 1];
    if (shuntOhms === undefined) {
      return err("invalid_channel");
    }
    const sample = await this.sample(2 * channel - 1);
    if (!sample.ok) {
      return sample;
    }
    // Signed 13-bit counts above three unused bits.
    const { shunt, bus } = sample.value;
    return ok(powerReading((bus >> 3) * 8e-3, (shunt >> 3) * 40e-6, shuntOhms));
  }
}
