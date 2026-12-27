import type { DeviceHost, RtcTime, VirtualI2cOptions } from "../types.ts";

/** What a model with a `State` of its own sees of the simulated board. */
export interface ModelHost<State> extends Pick<DeviceHost, "nowMs" | "schedule"> {
  readonly showPeripheral: (state: State) => void;
}

/** An I2C chip that reports its state. */
export abstract class I2cModel<State> {
  readonly address: number;
  protected host: ModelHost<State> | undefined;

  constructor(address: number) {
    this.address = address;
  }

  connect(host: ModelHost<State>): void {
    this.host = host;
    this.report();
  }

  snapshot(): State {
    return this.state();
  }

  protected report(): void {
    this.host?.showPeripheral(this.state());
  }

  abstract state(): State;
  abstract write(data: Uint8Array): void;
  abstract read(into: Uint8Array): void;
}

/** Byte registers behind a pointer that goes on to the next one, and from the last to the first. */
export abstract class RegisterModel<State> extends I2cModel<State> {
  protected readonly registers: Uint8Array;
  protected pointer = 0;

  constructor(address: number, size: number) {
    super(address);
    this.registers = new Uint8Array(size);
  }

  write([pointer = 0, ...values]: Uint8Array): void {
    this.pointer = pointer % this.registers.length;
    for (const value of values) {
      this.registers[this.pointer] = value;
      this.#advance();
    }
  }

  read(into: Uint8Array): void {
    for (const index of into.keys()) {
      into[index] = this.register(this.pointer);
      this.#advance();
    }
  }

  protected register(index: number): number {
    return this.registers[index] ?? 0;
  }

  #advance(): void {
    this.pointer = (this.pointer + 1) % this.registers.length;
  }
}

/** A clock that counts on from the time in its registers. */
export abstract class ClockModel<State> extends RegisterModel<State> {
  protected abstract readonly secondsRegister: number;
  #countedMs = 0;

  override connect(host: ModelHost<State>): void {
    this.#countedMs = host.nowMs();
    super.connect(host);
  }

  setTime(time: RtcTime): void {
    this.store(new Date(timestamp(time)));
    this.#countedMs = this.#nowMs();
    this.report();
  }

  /** Writing the seconds starts a new one. */
  override write(data: Uint8Array): void {
    this.tick();
    super.write(data);
    const [first = 0] = data;
    if (first <= this.secondsRegister && first + data.length - 1 > this.secondsRegister) {
      this.#countedMs = this.#nowMs();
    }
    if (data.length > 1) {
      this.report();
    }
  }

  override read(into: Uint8Array): void {
    this.tick();
    super.read(into);
  }

  /** To be called before anything that stops or reads the clock. */
  protected tick(): void {
    const nowMs = this.#nowMs();
    if (!this.isRunning()) {
      this.#countedMs = nowMs;
      return;
    }
    const elapsedMs = (nowMs - this.#countedMs) >>> 0;
    const wholeMs = elapsedMs - (elapsedMs % 1000);
    if (wholeMs > 0) {
      this.store(new Date(timestamp(this.time()) + wholeMs));
      this.#countedMs += wholeMs;
    }
  }

  #nowMs(): number {
    return this.host?.nowMs() ?? 0;
  }

  protected abstract isRunning(): boolean;
  protected abstract time(): RtcTime;
  protected abstract store(date: Date): void;
}

function timestamp({ year, month, day, hours, minutes, seconds }: RtcTime): number {
  return Date.UTC(year, month - 1, day, hours, minutes, seconds);
}

export function bcd(value: number): number {
  return Math.floor(value / 10) * 16 + (value % 10);
}

export function decimal(value: number): number {
  return (value >> 4) * 10 + (value & 0x0f);
}

const HALT = 0x80;
const TWELVE_HOURS = 0x40;
const AFTERNOON = 0x20;

function hours24(value: number): number {
  if ((value & TWELVE_HOURS) === 0) {
    return decimal(value & 0x3f);
  }
  return (decimal(value & 0x1f) % 12) + ((value & AFTERNOON) === 0 ? 0 : 12);
}

function hourRegister(hours: number, twelveHours: boolean): number {
  if (!twelveHours) {
    return bcd(hours);
  }
  return TWELVE_HOURS | (hours >= 12 ? AFTERNOON : 0) | bcd(hours % 12 || 12);
}

const REGISTER_COUNT = 64;
const RAM = 0x08;

export interface Ds1307State extends RtcTime {
  readonly kind: "ds1307";
  readonly halted: boolean;
}

/** Halted since the first power-up unless it gets a `time`. */
export class VirtualDS1307 extends ClockModel<Ds1307State> {
  readonly kind = "ds1307";
  protected readonly secondsRegister = 0;

  constructor({ address = 0x68, time }: VirtualI2cOptions & { readonly time?: RtcTime } = {}) {
    super(address, REGISTER_COUNT);
    this.registers.set([HALT, 0, 0, 1, 1, 1, 0, 0x03]);
    if (time !== undefined) {
      this.registers[0] = 0;
      this.setTime(time);
    }
  }

  setHalted(halted: boolean): void {
    this.tick();
    const seconds = this.register(0);
    this.registers[0] = halted ? seconds | HALT : seconds & ~HALT;
    this.report();
  }

  state(): Ds1307State {
    this.tick();
    return { kind: this.kind, ...this.time(), halted: !this.isRunning() };
  }

  override snapshot(): Ds1307State & { readonly ram: Uint8Array } {
    return { ...this.state(), ram: this.registers.slice(RAM) };
  }

  protected isRunning(): boolean {
    return (this.register(0) & HALT) === 0;
  }

  protected time(): RtcTime {
    return {
      year: 2000 + decimal(this.register(6)),
      month: decimal(this.register(5)),
      day: decimal(this.register(4)),
      hours: hours24(this.register(2)),
      minutes: decimal(this.register(1)),
      seconds: decimal(this.register(0) & ~HALT),
    };
  }

  /** Keeps the halt bit and the 12-hour mode. */
  protected store(date: Date): void {
    this.registers.set([
      (this.register(0) & HALT) | bcd(date.getUTCSeconds()),
      bcd(date.getUTCMinutes()),
      hourRegister(date.getUTCHours(), (this.register(2) & TWELVE_HOURS) !== 0),
      date.getUTCDay() + 1,
      bcd(date.getUTCDate()),
      bcd(date.getUTCMonth() + 1),
      bcd(date.getUTCFullYear() % 100),
    ]);
  }
}
