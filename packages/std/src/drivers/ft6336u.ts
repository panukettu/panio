import { type I2cBusRef, type Result, type u16, type u8, ok } from "@0xp/panio/hal";

import type { I2cDeviceOptions } from "../types.ts";
import {
  RegisterSensor,
  type RegisterStep,
  type SensorInitError,
  type SensorReadError,
} from "./mpu9xxx.ts";

export type FT6336UOptions = I2cDeviceOptions;

/** The coordinates of a touch that is not there are 0. */
export interface Ft6336uReading {
  /** 0 to 2. */
  readonly touches: u8;
  readonly x: u16;
  readonly y: u16;
  readonly x2: u16;
  readonly y2: u16;
}

const IDENTIFY: readonly RegisterStep[] = [
  { kind: "expect", register: 0xa8, values: [0x11, 0x01] }, // vendor
  { kind: "expect", register: 0xa3, values: [0x64] }, // chip
];
/** The status register and both touches. */
const TOUCHES: readonly RegisterStep[] = [{ kind: "read", register: 0x02, length: 11 }];
const MAX_TOUCHES = 2;

/** The upper bits of a coordinate's first byte hold the event or the id of the touch. */
function position(high = 0, low = 0): u16 {
  return ((high & 0x0f) << 8) | low;
}

function decode(bytes: Uint8Array): Ft6336uReading {
  const count = (bytes[0] ?? 0) & 0x0f;
  const touches = count > MAX_TOUCHES ? 0 : count; // not a count: the chip is still starting
  const first = touches > 0 ? bytes.subarray(1, 5) : [];
  const second = touches > 1 ? bytes.subarray(7, 11) : [];
  return {
    touches,
    x: position(first[0], first[1]),
    y: position(first[2], first[3]),
    x2: position(second[0], second[1]),
    y2: position(second[2], second[3]),
  };
}

/** Capacitive touch panel. */
export class FT6336U extends RegisterSensor {
  constructor(bus: I2cBusRef, options: FT6336UOptions) {
    super(bus, options, 0x38);
  }

  async init(): Promise<Result<void, SensorInitError>> {
    return this.setUp(IDENTIFY);
  }

  async read(): Promise<Result<Ft6336uReading, SensorReadError>> {
    return this.sample(TOUCHES, (bytes) => ok(decode(bytes)));
  }
}
