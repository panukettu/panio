import type { DeviceHost } from "../types.ts";

const DATA_BITS = 24;
const RAW_MAX = 0x7f_ff_ff;
/** 10 samples per second, the rate of the common modules. */
const CONVERSION_US = 100_000;
/** After power-up or a change of gain, the first conversion waits for the input to settle. */
const SETTLING_US = 400_000;
const POWER_DOWN_US = 60;

type Gain = 128 | 64 | 32;

/** By the number of clock pulses of a read. */
const GAINS: ReadonlyMap<number, Gain> = new Map([
  [25, 128],
  [26, 32],
  [27, 64],
]);

/** The chip is on no bus: it sees its SCK pin through `clock` and drives DOUT. */
export interface HX711Host extends Pick<DeviceHost, "schedule"> {
  readonly setDout: (high: boolean) => void;
}

export class VirtualHX711 {
  readonly kind = "hx711";
  #host: HX711Host | undefined;
  #raw = 0;
  #gain: Gain = 128;
  /** Of the read in progress; `undefined` during a conversion. */
  #pulses: number | undefined;
  #sample = 0;
  #isPoweredDown = false;
  /** Outdates the events scheduled before the last edge or conversion. */
  #edges = 0;
  #conversions = 0;

  connect(host: HX711Host): void {
    this.#host = host;
    this.#powerUp();
  }

  /** Signed 24 bits. */
  setRawValue(raw: number): void {
    this.#raw = Math.min(RAW_MAX, Math.max(-RAW_MAX - 1, Math.round(raw)));
  }

  snapshot() {
    return { kind: this.kind, raw: this.#raw, gain: this.#gain } as const;
  }

  /** To be called on every edge of SCK. */
  clock(high: boolean): void {
    this.#edges += 1;
    if (high) {
      this.#shift();
      this.#watchPowerDown(this.#edges);
    } else if (this.#isPoweredDown) {
      this.#powerUp();
    }
  }

  #powerUp(): void {
    this.#isPoweredDown = false;
    this.#gain = 128;
    this.#convert(this.#gain, SETTLING_US);
  }

  #convert(gain: Gain, delayUs: number): void {
    this.#conversions += 1;
    const conversion = this.#conversions;
    this.#host?.setDout(true);
    this.#host?.schedule(delayUs, () => {
      if (conversion === this.#conversions) {
        this.#gain = gain;
        this.#sample = this.#raw;
        this.#pulses = 0;
        this.#host?.setDout(false);
      }
    });
  }

  /**
   * DOUT stays high from the 25th pulse to the end of the next conversion, which starts over when
   * another pulse selects another gain.
   */
  #shift(): void {
    if (this.#pulses === undefined) {
      return;
    }
    this.#pulses += 1;
    const gain = GAINS.get(this.#pulses);
    if (this.#pulses <= DATA_BITS) {
      this.#host?.setDout(((this.#sample >> (DATA_BITS - this.#pulses)) & 1) === 1);
    } else if (gain !== undefined) {
      this.#convert(gain, gain === this.#gain ? CONVERSION_US : SETTLING_US);
    }
  }

  #watchPowerDown(edge: number): void {
    this.#host?.schedule(POWER_DOWN_US, () => {
      if (edge === this.#edges) {
        this.#isPoweredDown = true;
        this.#pulses = undefined;
        this.#conversions += 1;
        this.#host?.setDout(true);
      }
    });
  }
}
