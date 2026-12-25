import type {
  BoardHandle,
  BoardId,
  BoardSpec,
  BusKind,
  GpioMode,
  GpioPull,
  I2cBusRef,
  NeoPixelOrder,
  Pin,
  SpiBusRef,
  UartBusRef,
} from "@0xp/panio/hal";

import type { RunnerListener } from "./worker-protocol.ts";

type DualCoreBoardId = "pico" | "picow" | "pico2" | "pico2w" | "esp32-s3";

export type CoresOf<Id extends BoardId> = Id extends DualCoreBoardId ? 2 : 1;

/** Every dual-core board has the bus; the single-core ones differ. */
type DualCoreBus<Cores extends 1 | 2, Ref, Otherwise> = Cores extends 2 ? Ref : Otherwise;

/** Typed with every capability; `caps` holds the ones the board gives it. */
export type SimPin = Pin;

export interface SimBoard<Cores extends 1 | 2 = 1 | 2> extends BoardHandle<Cores> {
  readonly i2c0: I2cBusRef<0>;
  readonly i2c1: DualCoreBus<Cores, I2cBusRef<1>, undefined>;
  readonly spi0: SpiBusRef<0>;
  readonly spi1: DualCoreBus<Cores, SpiBusRef<1>, undefined>;
  readonly uart0: UartBusRef<0>;
  readonly uart1: DualCoreBus<Cores, UartBusRef<1>, UartBusRef<1> | undefined>;
  readonly uart2: UartBusRef<2> | undefined;
  /** By name and alias. */
  readonly pins: Readonly<Record<string, SimPin>>;
}

export interface PinHandle {
  readonly id: number;
}

/** A pin name, an alias such as `LED`, or a pin of the board. */
export type PinRef = string | PinHandle;

export type PinMode = GpioMode | "unset" | "pwm" | "neopixel" | BusKind;

export interface PwmDuty {
  /** 0..1 ratio. */
  readonly duty: number;
  readonly dutyU16: number;
}

export interface PwmOutput extends PwmDuty {
  readonly hz: number;
}

export interface PinPulse {
  readonly high: boolean;
}

export interface PinState {
  readonly mode: PinMode;
  readonly pull: GpioPull;
  readonly outputHigh: boolean;
  /** Level applied from outside the board; the pull decides when `undefined`. */
  readonly external: boolean | undefined;
  /** Covers `external` until it ends. */
  readonly pulse: PinPulse | undefined;
  readonly pwm: PwmOutput | undefined;
  /** Brightness 0..64 while GPIO and PWM calls drive the pin's on-board RGB LED. */
  readonly rgbLevel: number | undefined;
  readonly adcValue: number;
}

export interface PinSnapshot {
  readonly id: number;
  readonly name: string;
  readonly mode: PinMode;
  readonly pull: GpioPull;
  readonly level: boolean;
  readonly pwmDuty: number | null;
  readonly pwmHz: number | null;
  readonly adcValue: number;
}

export type ClockMode = "stepped" | "realtime";

export interface ClockState {
  readonly mode: ClockMode;
  readonly paused: boolean;
  readonly speed: number;
}

export interface ClockOptions {
  readonly mode: ClockMode;
  readonly speed: number;
}

export interface Alarm {
  readonly atUs: number;
  readonly fire: () => void;
}

interface FrameBase {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
  readonly displayOn: boolean;
}

/** Page-major, LSB on top. `inverted` is not applied to `pixels`. */
export interface Mono1Frame extends FrameBase {
  readonly format: "mono1";
  readonly contrast: number;
  readonly inverted: boolean;
}

/** Row-major, big-endian. */
export interface Rgb565Frame extends FrameBase {
  readonly format: "rgb565";
}

export type DisplayFrame = Mono1Frame | Rgb565Frame;

export interface EnvironmentReading {
  readonly temperatureC: number;
  readonly pressurePa: number;
  readonly humidityPct: number;
}

/** What an attached device sees of the simulated board. */
export interface DeviceHost {
  readonly readPin: (pinId: number) => boolean;
  readonly showFrame: (frame: DisplayFrame) => void;
  readonly showReading: (reading: EnvironmentReading) => void;
}

interface VirtualDevice {
  readonly kind: string;
  readonly connect?: (host: DeviceHost) => void;
  /** Displays only: what the panel shows now. */
  readonly frame?: () => DisplayFrame;
  /** Environment sensors only: what the sensor measures now. */
  readonly reading?: () => EnvironmentReading;
}

export interface VirtualI2cDevice extends VirtualDevice {
  readonly address: number;
  readonly write: (data: Uint8Array) => void;
  readonly read: (into: Uint8Array) => void;
}

export interface VirtualSpiDevice extends VirtualDevice {
  /** `into` is empty for plain writes. */
  readonly transfer: (data: Uint8Array, into: Uint8Array) => void;
}

export interface AttachedDevice {
  /** `i2c0:0x3c`, `spi0:cs17`, or `spi0` without a chip select. */
  readonly id: string;
  readonly device: VirtualI2cDevice | VirtualSpiDevice;
}

export interface UnmatchedI2c {
  readonly busId: number;
  readonly address: number;
  /** Bytes of the write that found no device; empty for a plain read. */
  readonly data: Uint8Array;
}

export interface UnmatchedSpi {
  readonly busId: number;
  readonly csPinId: number | undefined;
  readonly data: Uint8Array;
  /** Most likely the DC pin of a display: its driver pulls DC low right before a command. */
  readonly lastLowOutputPinId?: number;
}

/** A returned device is attached before the transfer goes on. */
export interface UnmatchedHooks {
  readonly onUnmatchedI2c?: (request: UnmatchedI2c) => VirtualI2cDevice | undefined;
  readonly onUnmatchedSpi?: (request: UnmatchedSpi) => VirtualSpiDevice | undefined;
}

export interface SimOptions extends UnmatchedHooks {
  /** Defaults to `"stepped"`. */
  readonly clock?: ClockMode;
  /** Virtual seconds per real second of a realtime clock. */
  readonly speed?: number;
}

export interface NeoPixelStrip {
  readonly pinId: number;
  readonly pinName: string;
  readonly order: NeoPixelOrder;
  /** RGB or RGBW whatever the `order` on the wire. */
  readonly pixels: Uint8Array;
}

export interface UartLogLine {
  readonly timestampMs: number;
  readonly message: string;
}

export interface UartPort {
  readonly rx: number[];
  readonly tx: number[];
  readonly readers: Set<() => void>;
}

export interface PinChangeEvent {
  readonly type: "pin_change";
  readonly pinId: number;
  readonly pinName: string;
  readonly mode: PinMode;
  readonly pull: GpioPull;
  readonly level: boolean;
}

export interface PwmChangeEvent extends PwmOutput {
  readonly type: "pwm_change";
  readonly pinId: number;
  readonly pinName: string;
}

export interface AdcChangeEvent {
  readonly type: "adc_change";
  readonly pinId: number;
  readonly pinName: string;
  readonly value: number;
}

interface DisplayFrameTag {
  readonly type: "display_frame";
  readonly deviceId: string;
}

export type DisplayFrameEvent = DisplayFrame & DisplayFrameTag;

export interface NeoPixelFrameEvent extends NeoPixelStrip {
  readonly type: "neopixel_frame";
}

export interface UartLogEvent {
  readonly type: "uart_log";
  readonly message: string;
}

export interface DeviceAttachedEvent {
  readonly type: "device_attached";
  readonly deviceId: string;
  readonly kind: string;
}

/** Also emitted once when the sensor is attached. */
export interface SensorChangeEvent extends SensorSnapshot {
  readonly type: "sensor_change";
}

export interface ClockStateEvent extends ClockState {
  readonly type: "clock_state";
}

export type SimEventBody =
  | PinChangeEvent
  | PwmChangeEvent
  | AdcChangeEvent
  | DisplayFrameEvent
  | NeoPixelFrameEvent
  | UartLogEvent
  | DeviceAttachedEvent
  | SensorChangeEvent
  | ClockStateEvent;

interface EventTime {
  /** Virtual `nowMs()`. */
  readonly timestampMs: number;
}

export type SimEvent = SimEventBody & EventTime;
export type SimListener = (event: SimEvent) => void;
export type EmitEvent = (event: SimEventBody) => void;

type Serialized<T> = T extends { readonly pixels: Uint8Array }
  ? Omit<T, "pixels"> & { readonly pixels: readonly number[] }
  : never;

export type DisplaySnapshot = Serialized<DisplayFrame> &
  Pick<DeviceAttachedEvent, "deviceId" | "kind">;
export type NeoPixelSnapshot = Serialized<NeoPixelStrip>;

export interface SensorSnapshot extends EnvironmentReading {
  readonly deviceId: string;
  readonly kind: string;
}

export interface UartSnapshot {
  readonly busId: number;
  /** The last 4096 bytes written. */
  readonly tx: readonly number[];
}

export type BoardSnapshot = Pick<BoardSpec, "id" | "name" | "mcu" | "hal" | "cores">;

/** Plain JSON: survives `JSON.stringify` unchanged. */
export interface SimSnapshot {
  readonly board: BoardSnapshot;
  readonly nowMs: number;
  readonly clock: ClockState;
  readonly pins: readonly PinSnapshot[];
  readonly displays: readonly DisplaySnapshot[];
  readonly neopixels: readonly NeoPixelSnapshot[];
  readonly sensors: readonly SensorSnapshot[];
  readonly uarts: readonly UartSnapshot[];
  readonly logs: readonly UartLogLine[];
}

/** `SimEvent` as plain JSON, with `pixels` like in `SimSnapshot`. */
export type JsonSimEvent =
  | Serialized<SimEvent>
  | Exclude<SimEvent, { readonly pixels: Uint8Array }>;

/** An entry of `Bun.embeddedFiles`. */
export interface NamedBlob extends Blob {
  readonly name: string;
}

export interface SimProject {
  readonly boardId: BoardId;
  /** Absolute path of the entry module. */
  readonly entry: string;
}

export interface SimProjectOptions {
  /** Defaults to the working directory. */
  readonly projectRoot?: string;
  /** Defaults to `board` of `panio.config.ts` or `panio.config.json`. */
  readonly board?: BoardId;
  /** Relative to `projectRoot`. Defaults to `entry` of the config, then to `src/main.ts`. */
  readonly entry?: string;
}

export interface SimRunnerOptions extends SimProjectOptions {
  /** Defaults to `"realtime"`. */
  readonly clock?: ClockMode;
  /** Attach virtual displays and sensors when the app first talks to them. Defaults to `true`. */
  readonly autoDevices?: boolean;
  /** Restart the app when its sources or the config change. Defaults to `true`. */
  readonly watch?: boolean;
  /** Like `SimRunner.subscribe`, but also gets what the app does while it is loaded. */
  readonly onMessage?: RunnerListener;
}

export interface SimServerOptions extends SimRunnerOptions {
  /** Defaults to 7264; 0 picks a free one. */
  readonly port?: number;
}

export type BoardInfo = Pick<
  BoardSpec,
  "id" | "name" | "mcu" | "hal" | "cores" | "sramBytes" | "flashBytes"
> & {
  readonly ledPinId: number | null;
  readonly adcPinIds: readonly number[];
  readonly pinAliases: Readonly<Record<string, number>>;
};
