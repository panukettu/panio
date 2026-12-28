import {
  type AdcHal,
  type GpioHal,
  type GpioMode,
  type GpioPull,
  type NeoPixelHal,
  type PwmHal,
  asU16,
} from "@0xp/panio/hal";

import type { BoardManifest } from "#boards";

import type { NeoPixelStrips } from "./neopixels.ts";
import type { PinBank } from "./pins.ts";
import type { EmitEvent, PwmDuty } from "./types.ts";

const U16_MAX = 0xff_ff;
const RGB_LED_FULL = 64;

function dutyFromRatio(ratio: number): PwmDuty {
  const duty = Math.min(1, Math.max(0, ratio));
  return { duty, dutyU16: Math.round(duty * U16_MAX) };
}

function dutyFromU16(value: number): PwmDuty {
  const dutyU16 = asU16(value);
  return { duty: dutyU16 / U16_MAX, dutyU16 };
}

/** GPIO, PWM, ADC and NeoPixel calls of the app, including which of them owns a pin. */
export class PinHal {
  readonly gpio: GpioHal;
  readonly pwm: PwmHal;
  readonly adc: AdcHal;
  readonly neopixel: NeoPixelHal;
  readonly #pins: PinBank;
  readonly #strips: NeoPixelStrips;
  readonly #emit: EmitEvent;
  /** ESP32 boards wire a WS2812 there; `hal_esp32.c` lets GPIO and PWM drive it as a plain LED. */
  readonly #rgbLedPinId: number | undefined;

  constructor(board: BoardManifest, pins: PinBank, strips: NeoPixelStrips, emit: EmitEvent) {
    this.#pins = pins;
    this.#strips = strips;
    this.#emit = emit;
    this.#rgbLedPinId = board.rgbLedPin;
    this.gpio = {
      configure: ({ id }, mode, pull = "none") => this.#configureGpio(id, mode, pull),
      read: ({ id }) => pins.level(id),
      write: ({ id }, high) => this.#write(id, high),
      edge: ({ id }, edge) => pins.edge(id, edge).source,
    };
    this.pwm = {
      configure: ({ id }, { hz }) => this.#configurePwm(id, hz),
      setDuty: ({ id }, duty) => this.#setDuty(id, dutyFromRatio(duty)),
      stop: ({ id }) => this.#stopPwm(id),
      setDutyU16: ({ id }, duty) => this.#setDuty(id, dutyFromU16(duty)),
    };
    this.adc = { read: async ({ id }) => pins.state(id).adcValue };
    this.neopixel = {
      write: async ({ id }, pixels, order) => {
        pins.requireMode(id, "output");
        pins.update(id, { mode: "neopixel", pwm: undefined, rgbLevel: undefined });
        strips.show(id, pixels, order);
      },
    };
  }

  /** Outputs start low. */
  #configureGpio(id: number, mode: GpioMode, pull: GpioPull): void {
    this.#pins.requireMode(id, mode, pull);
    const released = { mode, pull, outputHigh: false, pwm: undefined, rgbLevel: undefined };
    this.#pins.update(id, released);
    if (mode === "output") {
      this.#claimRgbLed(id);
    }
  }

  #write(id: number, high: boolean): void {
    this.#pins.requireMode(id, "output");
    const { mode, rgbLevel } = this.#pins.state(id);
    if (mode === "output") {
      this.#pins.trackOutput(id, high);
    }
    if (rgbLevel !== undefined) {
      this.#setRgbLed(id, high ? RGB_LED_FULL : 0);
    } else if (mode === "output") {
      this.#pins.update(id, { outputHigh: high });
    }
  }

  #configurePwm(id: number, hz: number): void {
    this.#pins.requireMode(id, "output");
    this.#pins.update(id, { mode: "pwm", pull: "none", pwm: { hz, duty: 0, dutyU16: 0 } });
    this.#claimRgbLed(id);
    this.#reportPwm(id);
  }

  #stopPwm(id: number): void {
    if (this.#pins.state(id).pwm !== undefined) {
      this.#configureGpio(id, "output", "none");
    }
  }

  #setDuty(id: number, duty: PwmDuty): void {
    const { pwm, rgbLevel } = this.#pins.state(id);
    if (rgbLevel !== undefined) {
      this.#setRgbLed(id, (duty.dutyU16 * RGB_LED_FULL + U16_MAX) >>> 16);
    }
    if (pwm !== undefined) {
      this.#pins.update(id, { pwm: { ...pwm, ...duty } });
      this.#reportPwm(id);
    }
  }

  #claimRgbLed(id: number): void {
    if (id === this.#rgbLedPinId) {
      this.#setRgbLed(id, 0);
    }
  }

  #setRgbLed(id: number, level: number): void {
    this.#pins.update(id, { rgbLevel: level });
    this.#strips.show(id, Uint8Array.of(level, level, level), "grb");
  }

  #reportPwm(id: number): void {
    const { pwm } = this.#pins.state(id);
    if (pwm !== undefined) {
      this.#emit({ type: "pwm_change", pinId: id, pinName: this.#pins.name(id), ...pwm });
    }
  }
}
