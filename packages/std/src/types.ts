import type {
  Duration,
  EventEmitter,
  Frequency,
  GpioPull,
  Hal,
  I2cError,
  NeoPixelOrder,
  Pin,
  SpiMode,
  bool,
  f32,
  i16,
  i8,
  u16,
  u8,
} from "@0xp/panio/hal";

export interface HalDevice {
  readonly attachHal: (hal: Hal) => void;
  readonly detachHal?: () => void;
}

export interface ProgramConfig<S extends object, D extends object> {
  readonly state?: S;
  readonly devices?: D;
}

export type TaskFn = () => Promise<void>;
export type TickHandler = () => void | Promise<void>;
export type WatchHandler<T> = (value: T, prev: T) => void | Promise<void>;

export interface ProgramSession {
  readonly hal: Hal;
  running: bool;
}

export interface TimerHandle {
  active: bool;
}

export interface ProgramTimer {
  readonly handle: TimerHandle;
  readonly interval: Duration;
  readonly handler: TickHandler;
}

export interface ButtonOptions {
  readonly pull?: GpioPull;
  readonly debounceMs?: number;
  readonly longPressMs?: number;
  /** Defaults to `true` when `pull` is `"up"`. */
  readonly activeLow?: bool;
}

export interface ButtonEmitters {
  readonly press: EventEmitter;
  readonly release: EventEmitter;
  readonly change: EventEmitter<bool>;
  readonly longPress: EventEmitter;
}

export interface LedOptions {
  readonly activeLow?: bool;
  readonly pwmFrequency?: Frequency;
}

export interface NeoPixelOptions {
  readonly order?: NeoPixelOrder;
  /** Adds a white channel to a three-channel `order`. */
  readonly rgbw?: bool;
}

export type PixelFormat = "mono1" | "rgb565";

export interface LineAxis {
  position: number;
  error: number;
  readonly step: number;
  readonly delta: number;
  readonly span: number;
}

export interface I2cDeviceOptions {
  readonly sda: Pin<number, "i2c_sda">;
  readonly scl: Pin<number, "i2c_scl">;
  readonly address?: u8;
  readonly frequency?: Frequency;
}

export interface SSD1306Options<W extends number, H extends number> extends I2cDeviceOptions {
  readonly width: W;
  readonly height: H;
}

export interface ST7789Options<W extends number, H extends number> {
  readonly sck: Pin<number, "spi_sck">;
  readonly mosi: Pin<number, "spi_mosi">;
  readonly dc: Pin<number, "gpio">;
  readonly width: W;
  readonly height: H;
  readonly cs?: Pin<number, "spi_cs">;
  readonly rst?: Pin<number, "gpio">;
  readonly bl?: Pin<number, "gpio">;
  readonly frequency?: Frequency;
  readonly mode?: SpiMode;
  readonly xOffset?: number;
  readonly yOffset?: number;
}

export interface PanelCommand {
  readonly code: u8;
  readonly data: Uint8Array;
  readonly settleMs: number;
}

export type BME280Options = I2cDeviceOptions;

export type Bme280Error = I2cError | "wrong_chip_id" | "not_initialized";

export interface Bme280Reading {
  readonly temperatureC: f32;
  readonly pressurePa: f32;
  readonly humidityPct: f32;
}

export interface Bme280Samples {
  readonly temperature: number;
  readonly pressure: number;
  readonly humidity: number;
}

/** Factory trimming values, named after the datasheet's `dig_*` words. */
export interface Bme280Calibration {
  readonly t1: u16;
  readonly t2: i16;
  readonly t3: i16;
  readonly p1: u16;
  readonly p2: i16;
  readonly p3: i16;
  readonly p4: i16;
  readonly p5: i16;
  readonly p6: i16;
  readonly p7: i16;
  readonly p8: i16;
  readonly p9: i16;
  readonly h1: u8;
  readonly h2: i16;
  readonly h3: u8;
  readonly h4: i16;
  readonly h5: i16;
  readonly h6: i8;
}
