import { asI16 } from "@0xp/panio/hal";

import type { MotionReading, VirtualI2cOptions } from "../types.ts";
import { ByteRegisters } from "./registers.ts";

const GYRO_SCALES = [131, 65.5, 32.8, 16.4];

export class VirtualMPU6050 extends ByteRegisters {
  readonly kind = "mpu6050";
  #motion: MotionReading = {
    accelX: 0,
    accelY: 0,
    accelZ: 1,
    gyroX: 0,
    gyroY: 0,
    gyroZ: 0,
    temperatureC: 25,
  };

  constructor({ address = 0x68 }: VirtualI2cOptions = {}) {
    super(address);
    this.registers[0x75] = 0x68;
    this.registers[0x6b] = 0x40;
  }

  setAccel(x: number, y: number, z: number): void {
    this.setReading({ accelX: x, accelY: y, accelZ: z });
  }

  setGyro(x: number, y: number, z: number): void {
    this.setReading({ gyroX: x, gyroY: y, gyroZ: z });
  }

  setTemperature(temperatureC: number): void {
    this.setReading({ temperatureC });
  }

  setReading(change: Partial<MotionReading>): void {
    this.#motion = { ...this.#motion, ...change };
    this.report();
  }

  state() {
    return { kind: this.kind, ...this.#motion } as const;
  }

  override read(into: Uint8Array): void {
    if ((this.view.getUint8(0x6b) & 0x40) === 0) {
      this.#sample();
    }
    super.read(into);
  }

  #sample(): void {
    const { accelX, accelY, accelZ, gyroX, gyroY, gyroZ, temperatureC } = this.#motion;
    const accel = 16_384 >> ((this.view.getUint8(0x1c) >> 3) & 3);
    const gyro = GYRO_SCALES[(this.view.getUint8(0x1b) >> 3) & 3] ?? 131;
    const raw = [
      accelX * accel,
      accelY * accel,
      accelZ * accel,
      (temperatureC - 36.53) * 340,
      gyroX * gyro,
      gyroY * gyro,
      gyroZ * gyro,
    ];
    for (const [index, value] of raw.entries()) {
      this.view.setInt16(0x3b + 2 * index, asI16(Math.round(value)));
    }
  }
}
