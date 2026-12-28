import type { BoardSpec, BusKind, BusSignal, HalFamily, PinCapability } from "@0xp/panio/hal";

export type SdkId = "avr-libc" | "pico-sdk" | "esp-idf";
export type BoardPhase = 1 | 2;

export interface PwmPrescaler {
  readonly group: string;
  readonly divisor: number;
  /** Highest frequency the source group can use with this divisor. */
  readonly maxGroupHz: number;
}

export interface PwmPin {
  readonly group: string;
  readonly channel?: string;
  readonly exactFreq: boolean;
  readonly requiresPrescaler?: PwmPrescaler;
}

export interface LedcPool {
  readonly maxTimers: number;
  readonly maxChannels: number;
}

export interface BoardPwm {
  /** Indexed by pin id. LEDC allocates channels and timers dynamically. */
  readonly pins: Readonly<Record<number, PwmPin>>;
  readonly ledc?: LedcPool;
}

export interface BoardManifest extends BoardSpec {
  readonly pwm: BoardPwm;
  readonly phase: BoardPhase;
  readonly sdk: SdkId;
  /** External RAM fitted to the board, separate from the SRAM budget. */
  readonly psramBytes?: number;
  /** Static SRAM reserved by the runtime and HAL before any user state. */
  readonly halOverheadBytes: number;
  /** Estimated extra SRAM of each radio stack, taken only when the app uses it. */
  readonly wifiOverheadBytes?: number;
  readonly bleOverheadBytes?: number;
  /** Estimated extra SRAM of the HTTP server, on top of Wi-Fi. */
  readonly httpOverheadBytes?: number;
  /** Absent when the protocol auto-probes or has no configurable baud rate. */
  readonly flashBaud?: number;
  readonly pinAliases: Readonly<Record<string, number>>;
  /** Name of the board header in the vendor SDK. */
  readonly sdkBoard?: string;
  /** Pin of an onboard WS2812, which needs RMT instead of a plain level. */
  readonly rgbLedPin?: number;
  /** Pin that keeps a battery-powered board on while it is high. The HAL raises it at start-up. */
  readonly powerHoldPin?: number;
}

export interface BoardFilter {
  readonly phase?: BoardPhase;
  readonly hal?: HalFamily;
  readonly dualCore?: boolean;
}

export interface PinLabel {
  readonly id: number;
  readonly name: string;
}

/** Pads that lack part of the usual GPIO hardware. */
export interface PadLimits {
  readonly inputOnly?: readonly number[];
  readonly noPull?: readonly number[];
}

export type PinFunction = Exclude<PinCapability, BusSignal<BusKind> | "pwm">;

/** Single source for a board's pins: capabilities are derived from `functions`, `pwm` and `buses`. */
export interface PinLayout extends PadLimits {
  readonly labels: readonly PinLabel[];
  readonly pwm: BoardPwm;
  readonly functions: Readonly<Record<PinFunction, readonly number[]>>;
  readonly buses: BoardSpec["buses"];
}

export type PinMap = Pick<BoardManifest, "pins" | "buses" | "pwm">;

export interface Esp32Chip extends PadLimits {
  readonly labels: readonly PinLabel[];
  readonly adc: readonly number[];
  readonly led: number;
  readonly rgbLedPin?: number;
  readonly powerHoldPin?: number;
  readonly ledcChannels: number;
  readonly busCounts: Readonly<Record<BusKind, number>>;
}
