import type { BoardSpec, BusKind, BusSignal, HalFamily, PinCapability } from "@0xp/panio/hal";

export type SdkId = "avr-libc" | "pico-sdk" | "esp-idf";
export type BoardPhase = 1 | 2;

export interface BoardManifest extends BoardSpec {
  readonly phase: BoardPhase;
  readonly sdk: SdkId;
  /** Static SRAM reserved by the runtime and HAL before any user state. */
  readonly halOverheadBytes: number;
  /** Estimated extra SRAM of each radio stack, taken only when the app uses it. */
  readonly wifiOverheadBytes?: number;
  readonly bleOverheadBytes?: number;
  /** Absent when the protocol auto-probes or has no configurable baud rate. */
  readonly flashBaud?: number;
  readonly pinAliases: Readonly<Record<string, number>>;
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

export type PinFunction = Exclude<PinCapability, BusSignal<BusKind>>;

/** Single source for a board's pins: capabilities are derived from `functions` and `buses`. */
export interface PinLayout {
  readonly labels: readonly PinLabel[];
  readonly functions: Readonly<Record<PinFunction, readonly number[]>>;
  readonly buses: BoardSpec["buses"];
}

export type PinMap = Pick<BoardSpec, "pins" | "buses">;

export interface Esp32Chip {
  readonly labels: readonly PinLabel[];
  readonly adc: readonly number[];
  readonly led: number;
  readonly busCounts: Readonly<Record<BusKind, number>>;
}
