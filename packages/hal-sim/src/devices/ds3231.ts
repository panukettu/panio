import type { DeviceHost, RtcTime, VirtualI2cOptions } from "../types.ts";
import { ByteRegisters } from "./registers.ts";

function bcd(value: number): number {
  return Math.floor(value / 10) * 16 + (value % 10);
}

function decimal(value: number): number {
  return (value >> 4) * 10 + (value & 15);
}

function hour(value: number): number {
  if ((value & 0x40) === 0) {
    return decimal(value);
  }
  return (decimal(value & 0x1f) % 12) + ((value & 0x20) === 0 ? 0 : 12);
}

function hourRegister(hours: number, twelveHour: boolean): number {
  if (!twelveHour) {
    return bcd(hours);
  }
  return 0x40 | (hours >= 12 ? 0x20 : 0) | bcd(hours % 12 || 12);
}

function timestamp({ year, month, day, hours, minutes, seconds }: RtcTime): number {
  return Date.UTC(year, month - 1, day, hours, minutes, seconds);
}

const STATUS = 0x0f;

export interface VirtualDS3231Options extends VirtualI2cOptions {
  readonly time?: RtcTime;
}

export class VirtualDS3231 extends ByteRegisters {
  readonly kind = "ds3231";
  #setAtMs = 0;

  constructor({ address = 0x68, time }: VirtualDS3231Options = {}) {
    super(address);
    if (time === undefined) {
      this.#store(new Date(Date.UTC(2000, 0, 1)));
      this.registers[STATUS] = 0x80;
    } else {
      this.setTime(time);
    }
  }

  override connect(host: DeviceHost): void {
    this.#setAtMs = host.nowMs();
    super.connect(host);
  }

  setTime(time: RtcTime, timeLost = false): void {
    this.#store(new Date(timestamp(time)));
    this.#setAtMs = this.host?.nowMs() ?? 0;
    this.setTimeLost(timeLost);
  }

  setTimeLost(lost: boolean): void {
    const status = this.view.getUint8(STATUS);
    this.registers[STATUS] = lost ? status | 0x80 : status & 0x7f;
    this.report();
  }

  state() {
    this.#tick();
    return {
      kind: this.kind,
      ...this.#time(),
      timeLost: (this.view.getUint8(STATUS) & 0x80) !== 0,
    } as const;
  }

  override write(data: Uint8Array): void {
    this.#tick();
    super.write(data);
    if (data.length > 1) {
      if (data[0] === 0) {
        this.#setAtMs = this.host?.nowMs() ?? 0;
      }
      this.report();
    }
  }

  override read(into: Uint8Array): void {
    this.#tick();
    super.read(into);
  }

  #tick(): void {
    const elapsed = ((this.host?.nowMs() ?? 0) - this.#setAtMs) >>> 0;
    const wholeMs = Math.floor(elapsed / 1000) * 1000;
    if (wholeMs > 0) {
      this.#store(new Date(timestamp(this.#time()) + wholeMs));
      this.#setAtMs = (this.#setAtMs + wholeMs) >>> 0;
    }
  }

  #time(): RtcTime {
    const month = this.view.getUint8(5);
    return {
      year: ((month & 0x80) === 0 ? 2000 : 2100) + decimal(this.view.getUint8(6)),
      month: decimal(month & 0x1f),
      day: decimal(this.view.getUint8(4)),
      hours: hour(this.view.getUint8(2)),
      minutes: decimal(this.view.getUint8(1)),
      seconds: decimal(this.view.getUint8(0)),
    };
  }

  #store(date: Date): void {
    const year = date.getUTCFullYear();
    const twelveHour = (this.view.getUint8(2) & 0x40) !== 0;
    this.registers.set([
      bcd(date.getUTCSeconds()),
      bcd(date.getUTCMinutes()),
      hourRegister(date.getUTCHours(), twelveHour),
      date.getUTCDay() + 1,
      bcd(date.getUTCDate()),
      bcd(date.getUTCMonth() + 1) | (year >= 2100 ? 0x80 : 0),
      bcd(year % 100),
    ]);
  }
}
