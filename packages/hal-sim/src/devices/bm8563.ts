import type { RtcTime, VirtualI2cOptions } from "../types.ts";
import { ClockModel, bcd, decimal } from "./ds1307.ts";

const REGISTER_COUNT = 16;
const SECONDS = 0x02;
const STOP = 0x20;
const VOLTAGE_LOW = 0x80;
/** Stands for the years 1900 to 1999. */
const CENTURY = 0x80;

export interface Bm8563State extends RtcTime {
  readonly kind: "bm8563";
  readonly voltageLow: boolean;
}

/** Reports a low voltage since the first power-up unless it gets a `time`. */
export class VirtualBM8563 extends ClockModel<Bm8563State> {
  readonly kind = "bm8563";
  protected readonly secondsRegister = SECONDS;

  constructor({ address = 0x51, time }: VirtualI2cOptions & { readonly time?: RtcTime } = {}) {
    super(address, REGISTER_COUNT);
    this.store(new Date(Date.UTC(2000, 0, 1)));
    this.registers[SECONDS] = VOLTAGE_LOW;
    if (time !== undefined) {
      this.registers[SECONDS] = 0;
      this.setTime(time);
    }
  }

  setVoltageLow(isLow: boolean): void {
    this.tick();
    const seconds = this.register(SECONDS);
    this.registers[SECONDS] = isLow ? seconds | VOLTAGE_LOW : seconds & ~VOLTAGE_LOW;
    this.report();
  }

  state(): Bm8563State {
    this.tick();
    const voltageLow = (this.register(SECONDS) & VOLTAGE_LOW) !== 0;
    return { kind: this.kind, ...this.time(), voltageLow };
  }

  protected isRunning(): boolean {
    return (this.register(0) & STOP) === 0;
  }

  protected time(): RtcTime {
    const month = this.register(7);
    return {
      year: ((month & CENTURY) === 0 ? 2000 : 1900) + decimal(this.register(8)),
      month: decimal(month & 0x1f),
      day: decimal(this.register(5) & 0x3f),
      hours: decimal(this.register(4) & 0x3f),
      minutes: decimal(this.register(3) & 0x7f),
      seconds: decimal(this.register(SECONDS) & ~VOLTAGE_LOW),
    };
  }

  protected store(date: Date): void {
    const year = date.getUTCFullYear();
    const isTwentyFirst = year >= 2000 && year < 2100;
    this.registers.set(
      [
        (this.register(SECONDS) & VOLTAGE_LOW) | bcd(date.getUTCSeconds()),
        bcd(date.getUTCMinutes()),
        bcd(date.getUTCHours()),
        bcd(date.getUTCDate()),
        date.getUTCDay(),
        bcd(date.getUTCMonth() + 1) | (isTwentyFirst ? 0 : CENTURY),
        bcd(year % 100),
      ],
      SECONDS,
    );
  }
}
