import {
  type ClockHal,
  type Hal,
  type HalError,
  type Pin,
  type PulseHal,
  type PulseRxConfig,
  type Result,
  type f32,
  type u16,
  type u32,
  type u8,
  err,
  ms,
  ok,
} from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";

type Gpio = Pin<number, "gpio">;
type Transfer<T> = Promise<Result<T, HalError>>;
const PULSE_HIGH = 0x80_00;
const MASK = 0x7f_ff;

export interface PulseOptions {
  readonly tickHz?: u32;
  readonly carrierHz?: u32;
  readonly idleLevel?: boolean;
}

export class Pulse implements HalDevice {
  readonly #pin: Gpio;
  readonly #tick: u32;
  readonly #carrier: u32;
  readonly #idle: boolean;
  #hal: PulseHal | undefined;

  constructor(
    pin: Gpio,
    { tickHz = 1_000_000, carrierHz = 0, idleLevel = false }: PulseOptions = {},
  ) {
    this.#pin = pin;
    this.#tick = tickHz;
    this.#carrier = carrierHz;
    this.#idle = idleLevel;
  }

  attachHal({ pulse }: Hal): void {
    this.#hal = pulse;
  }

  detachHal(): void {
    this.#hal = undefined;
  }

  async tx(pulses: Uint16Array): Transfer<void> {
    return this.#hal
      ? this.#hal.tx(this.#pin, this.#tick, this.#carrier, this.#idle, pulses)
      : err("invalid");
  }

  async rx(config: PulseRxConfig, into: Uint16Array, idle = this.#idle): Transfer<u16> {
    return this.#hal ? this.#hal.rx(this.#pin, this.#tick, idle, config, into) : err("invalid");
  }

  async txRx(
    pulses: Uint16Array,
    config: PulseRxConfig,
    into: Uint16Array,
    idle = this.#idle,
  ): Transfer<u16> {
    return this.#hal
      ? this.#hal.txRx(this.#pin, this.#tick, idle, pulses, config, into)
      : err("invalid");
  }
}

class Protocol implements HalDevice {
  protected readonly line: Pulse;

  constructor(pin: Gpio, options: PulseOptions) {
    this.line = new Pulse(pin, options);
  }

  attachHal(hal: Hal): void {
    this.line.attachHal(hal);
  }

  detachHal(): void {
    this.line.detachHal();
  }
}

function ticks(words: Uint16Array, i: number): number {
  return (words[i] ?? 0) & MASK;
}

function high(words: Uint16Array, i: number): boolean {
  return (words[i] ?? 0) >= PULSE_HIGH;
}

function matches(words: Uint16Array, i: number, level: boolean, us: number): boolean {
  return high(words, i) === level && Math.abs(ticks(words, i) - us) <= us / 4;
}

const DSHOT_HZ = 10_000_000;
const RATES = { DShot150: 150_000, DShot300: 300_000, DShot600: 600_000 };
export type DShotRate = keyof typeof RATES;

function dshotFrame(throttle: number, telemetry: boolean, bidir: boolean): number {
  const value = ((throttle & 0x7_ff) << 1) | Number(telemetry);
  const sum = value ^ (value >> 4) ^ (value >> 8);
  return (value << 4) | ((bidir ? ~sum : sum) & 15);
}

function dshotWords(frame: number, rate: number, bidir: boolean): Uint16Array {
  const width = DSHOT_HZ / rate;
  const words = new Uint16Array(32);
  for (let i = 0; i < 16; i += 1) {
    const active = Math.round((width * 3) / ((frame & (PULSE_HIGH >> i)) === 0 ? 8 : 4));
    words[2 * i] = (bidir ? 0 : PULSE_HIGH) | active;
    words[2 * i + 1] = (bidir ? PULSE_HIGH : 0) | (Math.round(width) - active);
  }
  return words;
}

const GCR = [25, 27, 18, 19, 29, 21, 22, 23, 26, 9, 10, 11, 30, 13, 14, 15];

function gcrLine(words: Uint16Array, rate: number): number {
  let bits = 0;
  let left = 21;
  const start = words.findIndex((word) => word < PULSE_HIGH);
  const end = words.length - Number(ticks(words, words.length - 1) === 0);
  for (let i = Math.max(0, start); i < end; i += 1) {
    const run = Math.round((ticks(words, i) * 5 * rate) / (DSHOT_HZ * 4));
    const level = high(words, i);
    if (run === 0 || run > left) {
      return level && i === end - 1 && run !== 0 ? padBits(bits, left) : -1;
    }
    bits = (bits << run) | (level ? (1 << run) - 1 : 0);
    left -= run;
  }
  return padBits(bits, left);
}

function padBits(bits: number, left: number): number {
  return (bits << left) | ((1 << left) - 1);
}

function periodUs(line: number): Result<u32, HalError> {
  if (line < 0 || line >= 1 << 20) {
    return err("framing");
  }
  const code = line ^ (line >> 1);
  let frame = 0;
  for (let shift = 15; shift >= 0; shift -= 5) {
    const nibble = GCR.indexOf((code >> shift) & 31);
    if (nibble === -1) {
      return err("framing");
    }
    frame = (frame << 4) | nibble;
  }
  if (((frame ^ (frame >> 4) ^ (frame >> 8) ^ (frame >> 12)) & 15) !== 15) {
    return err("framing");
  }
  return ok(erpm(frame >> 4));
}

function erpm(payload: number): number {
  const exponent = payload >> 9;
  const mantissa = payload & 0x1_ff;
  return payload === 0xf_ff || (exponent !== 0 && mantissa < 256) ? 0 : mantissa << exponent;
}

export class DShot extends Protocol {
  readonly #rate: number;

  constructor(pin: Gpio, speed: DShotRate = "DShot600") {
    super(pin, { tickHz: DSHOT_HZ });
    this.#rate = RATES[speed];
  }

  async sendThrottle(throttle: u16, telemetry = false): Transfer<void> {
    const frame = dshotFrame(throttle, telemetry, false);
    return this.line.tx(dshotWords(frame, this.#rate, false));
  }

  async sendBidirectional(throttle: u16): Transfer<u32> {
    const tx = dshotWords(dshotFrame(throttle, false, true), this.#rate, true);
    const rx = new Uint16Array(24);
    const result = await this.line.txRx(tx, { idleTicks: 500, timeoutMs: 2 }, rx, true);
    return result.ok ? periodUs(gcrLine(rx.subarray(0, result.value), this.#rate)) : result;
  }
}

export interface NecFrame {
  readonly address: u16;
  readonly command: u8;
  readonly extended: boolean;
  readonly repeat: boolean;
}

function necData(words: Uint16Array, mark: boolean): number | undefined {
  let data = 0;
  for (let i = 0; i < 32; i += 1) {
    const index = i * 2 + 2;
    const one = matches(words, index + 1, !mark, 1687);
    if (!matches(words, index, mark, 562) || (!one && !matches(words, index + 1, !mark, 562))) {
      return undefined;
    }
    data |= Number(one) << i;
  }
  return data;
}

function decodeNec(words: Uint16Array): Result<NecFrame, HalError> {
  const mark = high(words, 0);
  const repeat = words.length <= 4;
  if (!necEnvelope(words, mark, repeat)) {
    return err("framing");
  }
  if (repeat) {
    return ok({ address: 0, command: 0, extended: false, repeat });
  }
  const data = necData(words, mark);
  if (data === undefined || (((data >>> 16) ^ (data >>> 24)) & 255) !== 255) {
    return err("framing");
  }
  const extended = ((data ^ (data >>> 8)) & 255) !== 255;
  return ok({
    address: data & (extended ? 0xff_ff : 255),
    command: (data >>> 16) & 255,
    extended,
    repeat,
  });
}

function necEnvelope(words: Uint16Array, mark: boolean, repeat: boolean): boolean {
  const length = repeat ? 3 : 67;
  return (
    validNecLength(words, length, mark) &&
    matches(words, 0, mark, 9000) &&
    matches(words, 1, !mark, repeat ? 2250 : 4500) &&
    matches(words, length - 1, mark, 562)
  );
}

function validNecLength(words: Uint16Array, length: number, mark: boolean): boolean {
  return (
    words.length === length ||
    (words.length === length + 1 && (high(words, length) !== mark || ticks(words, length) === 0))
  );
}

export class IrNec extends Protocol {
  constructor(pin: Gpio) {
    super(pin, { carrierHz: 38_000 });
  }

  async send(address: u16, command: u8, extended = false): Transfer<void> {
    const low = address & 255;
    const upper = extended ? (address >> 8) & 255 : low ^ 255;
    const data = low | (upper << 8) | ((command & 255) << 16) | ((command ^ 255) << 24);
    const words = new Uint16Array(67);
    words[0] = PULSE_HIGH | 9000;
    words[1] = 4500;
    for (let i = 0; i < 32; i += 1) {
      words[2 + i * 2] = PULSE_HIGH | 562;
      words[3 + i * 2] = (data & (1 << i)) === 0 ? 562 : 1687;
    }
    words[66] = PULSE_HIGH | 562;
    return this.line.tx(words);
  }

  async receive(timeoutMs: u32 = 1000): Transfer<NecFrame> {
    const words = new Uint16Array(68);
    const result = await this.line.rx({ idleTicks: 12_000, timeoutMs }, words, true);
    return result.ok ? decodeNec(words.subarray(0, result.value)) : result;
  }
}

export interface DhtReading {
  readonly humidity: f32;
  readonly tempC: f32;
}

function responseStart(words: Uint16Array, count = words.length): number {
  const slow = count >= 2 && !high(words, 0) && ticks(words, 0) < 15 && high(words, 1);
  const start = slow ? 2 : 0;
  return start < count && high(words, start) ? start + 1 : start;
}

function oneWireLow(words: Uint16Array, count: number): number {
  const start = responseStart(words, count);
  return start < count && !high(words, start) ? ticks(words, start) : 0;
}

function dhtLow(words: Uint16Array, i: number): boolean {
  const us = ticks(words, i);
  return !high(words, i) && us >= 15 && us <= 68;
}

function dhtEnd(words: Uint16Array, i: number): boolean {
  const rest = words.length - i;
  if (rest === 0 || (rest === 1 && ticks(words, i) === 0)) {
    return true;
  }
  return (
    dhtLow(words, i) &&
    (rest === 1 || (rest === 2 && (high(words, i + 1) || ticks(words, i + 1) === 0)))
  );
}

function dhtByte(words: Uint16Array, start: number): number {
  let byte = 0;
  for (let i = start; i < start + 16; i += 2) {
    const width = ticks(words, i + 1);
    if (!dhtLow(words, i) || !high(words, i + 1) || width < 15 || width > 100) {
      return -1;
    }
    byte = (byte << 1) | Number(width > 48);
  }
  return byte;
}

function decodeDht(words: Uint16Array): Result<DhtReading, HalError> {
  let start = responseStart(words);
  if (ticks(words, start) > 68) {
    if (!matches(words, start, false, 83) || !matches(words, start + 1, true, 87)) {
      return err("framing");
    }
    start += 2;
  }
  if (!dhtEnd(words, start + 80)) {
    return err("framing");
  }
  return dhtReading([0, 16, 32, 48, 64].map((offset) => dhtByte(words, start + offset)));
}

function dhtReading(bytes: number[]): Result<DhtReading, HalError> {
  const [humidity = 0, h = 0, temp = 0, t = 0, sum] = bytes;
  if (bytes.includes(-1) || ((humidity + h + temp + t) & 255) !== sum) {
    return err("framing");
  }
  const tenths = temp * 10 + (t & 127);
  return ok({
    humidity: (humidity * 10 + h) / 10,
    tempC: ((t & 128) === 0 ? tenths : -tenths) / 10,
  });
}

export class DHT11 extends Protocol {
  constructor(pin: Gpio) {
    super(pin, { idleLevel: true });
  }

  async read(): Transfer<DhtReading> {
    const words = new Uint16Array(87);
    const result = await this.line.txRx(
      Uint16Array.of(18_000),
      { idleTicks: 150, timeoutMs: 10 },
      words,
    );
    return result.ok ? decodeDht(words.subarray(0, result.value)) : result;
  }
}

function dallasCrc(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc >> 1) ^ ((crc & 1) === 1 ? 0x8c : 0);
    }
  }
  return crc;
}

function scratchpadTemperature(bytes: Uint8Array): Result<f32, HalError> {
  const [lo = 0, hi = 0] = bytes;
  const config = bytes[4] ?? 0;
  if ((config & 0x9f) !== 0x1f || dallasCrc(bytes) !== 0) {
    return err("framing");
  }
  const undefinedBits = 3 - (config >> 5);
  const raw = ((hi << 8) | lo) & (0xff_ff << undefinedBits);
  const signed = (raw ^ 0x80_00) - 0x80_00;
  return ok(Math.trunc((signed * 125) / 2) / 1000);
}

function skipRom(command: number): Uint16Array {
  const data = 0xcc | (command << 8);
  const words = new Uint16Array(32);
  for (let i = 0; i < 16; i += 1) {
    const low = (data & (1 << i)) === 0 ? 60 : 6;
    words[2 * i] = low;
    words[2 * i + 1] = PULSE_HIGH | (70 - low);
  }
  return words;
}

export class DS18B20 extends Protocol {
  #clock: ClockHal | undefined;

  constructor(pin: Gpio) {
    super(pin, { idleLevel: true });
  }

  override attachHal(hal: Hal): void {
    super.attachHal(hal);
    this.#clock = hal.clock;
  }

  override detachHal(): void {
    super.detachHal();
    this.#clock = undefined;
  }

  async #command(command: number): Transfer<void> {
    const presence = new Uint16Array(5);
    const result = await this.line.txRx(
      Uint16Array.of(480),
      { idleTicks: 480, timeoutMs: 2 },
      presence,
    );
    if (!result.ok) {
      return result;
    }
    const low = oneWireLow(presence, result.value);
    if (low < 60 || low > 240) {
      return err("nack");
    }
    return this.line.tx(skipRom(command));
  }

  async #scratchpad(): Transfer<f32> {
    const bytes = new Uint8Array(9);
    const slot = Uint16Array.of(5);
    const capture = new Uint16Array(5);
    for (let bit = 0; bit < 72; bit += 1) {
      const result = await this.line.txRx(slot, { idleTicks: 70, timeoutMs: 1 }, capture);
      if (!result.ok && result.error !== "timeout") {
        return result;
      }
      if (!result.ok || oneWireLow(capture, result.value) < 10) {
        bytes[bit >> 3] = (bytes[bit >> 3] ?? 0) | (1 << (bit % 8));
      }
    }
    return scratchpadTemperature(bytes);
  }

  async readTempC(): Transfer<f32> {
    const convert = await this.#command(0x44);
    if (!convert.ok) {
      return convert;
    }
    await this.#clock?.sleep(ms(750));
    const read = await this.#command(0xbe);
    return read.ok ? this.#scratchpad() : read;
  }
}

export interface OokOptions {
  readonly shortUs?: number;
  readonly longUs?: number;
  readonly syncLowUs?: number;
}

type Width = "short" | "long" | "gap" | "invalid";

function validBits(bits: number): boolean {
  return Number.isInteger(bits) && bits >= 1 && bits <= 32;
}

export class Ook433 extends Protocol {
  readonly #short: number;
  readonly #long: number;
  readonly #sync: number;

  constructor(pin: Gpio, { shortUs = 350, longUs = 1050, syncLowUs = 10_850 }: OokOptions = {}) {
    super(pin, {});
    this.#short = shortUs;
    this.#long = longUs;
    this.#sync = syncLowUs;
  }

  #valid(bits: number): boolean {
    return (
      validBits(bits) &&
      this.#short > 0 &&
      this.#short < this.#long &&
      this.#long <= MASK &&
      (this.#sync === 0 || (this.#sync > this.#long * 1.5 && this.#sync <= MASK))
    );
  }

  async send(code: u32, bits: u8 = 24): Transfer<void> {
    if (!this.#valid(bits)) {
      return err("invalid");
    }
    const words = new Uint16Array(2 * bits + (this.#sync === 0 ? 0 : 2));
    for (let i = 0; i < bits; i += 1) {
      const one = ((code >>> (bits - i - 1)) & 1) === 1;
      words[2 * i] = PULSE_HIGH | (one ? this.#long : this.#short);
      words[2 * i + 1] = one ? this.#short : this.#long;
    }
    if (this.#sync !== 0) {
      words[2 * bits] = PULSE_HIGH + this.#short;
      words[2 * bits + 1] = this.#sync;
    }
    return this.line.tx(words);
  }

  #width(words: Uint16Array, index: number): Width {
    const us = ticks(words, index);
    if (us > this.#long * 1.5 || (us === 0 && index === words.length - 1)) {
      return "gap";
    }
    if (us <= this.#short / 2) {
      return "invalid";
    }
    return us > (this.#short + this.#long) / 2 ? "long" : "short";
  }

  #isSync(words: Uint16Array, i: number): boolean {
    return (
      high(words, i) &&
      this.#width(words, i) === "short" &&
      (i + 1 === words.length || (!high(words, i + 1) && this.#width(words, i + 1) === "gap"))
    );
  }

  static #pair(words: Uint16Array, i: number): boolean {
    return high(words, i) && !high(words, i + 1);
  }

  #bit(words: Uint16Array, i: number): number {
    if (!Ook433.#pair(words, i)) {
      return -1;
    }
    const mark = this.#width(words, i);
    const space = this.#width(words, i + 1);
    if (mark === "short" && space === "long") {
      return 0;
    }
    const end = space === "gap" && i + 2 === words.length;
    return mark === "long" && (space === "short" || end) ? 1 : -1;
  }

  #decode(words: Uint16Array, bits: number): Result<u32, HalError> {
    const start = words.length > bits * 2 && this.#isSync(words, 0) ? 2 : 0;
    const end = start + bits * 2;
    const extra = words.length - end;
    if (extra < 0 || extra > 2 || (extra > 0 && !this.#isSync(words, end))) {
      return err("framing");
    }
    return this.#code(words, start, end);
  }

  #code(words: Uint16Array, start: number, end: number): Result<u32, HalError> {
    let code = 0;
    for (let i = start; i < end; i += 2) {
      const bit = this.#bit(words, i);
      if (bit < 0) {
        return err("framing");
      }
      code = (code << 1) | bit;
    }
    return ok(code >>> 0);
  }

  async receive(bits: u8, timeoutMs: u32 = 1000): Transfer<u32> {
    if (!this.#valid(bits)) {
      return err("invalid");
    }
    const words = new Uint16Array(bits * 2 + 4);
    const idleTicks = Math.min(MASK, 2 * this.#long);
    const result = await this.line.rx({ idleTicks, timeoutMs }, words);
    return result.ok ? this.#decode(words.subarray(0, result.value), bits) : result;
  }
}
