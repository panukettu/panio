import type {
  BleHal,
  BleValue,
  BleValueOf,
  BleValueType,
  Duration,
  EventEmitter,
  EventSource,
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

/** What is saved, and when. */
export interface PersistOptions<K extends string> {
  /** Settings restored at boot. Selecting an object includes all its fields. */
  readonly keys: readonly K[];
  /** Saves once nothing has changed for this long: 2 seconds, unless given. */
  readonly debounce?: Duration;
  /** The longest that changes can put off a save: 10 minutes, unless given. */
  readonly limit?: Duration;
}

export interface ProgramConfig<S extends object, D extends object> {
  readonly state?: S;
  /** Settings restored at boot. Selecting an object includes all its fields. */
  readonly persist?:
    | readonly (keyof NoInfer<S> & string)[]
    | PersistOptions<keyof NoInfer<S> & string>;
  readonly devices?: D;
}

export type TaskFn = () => Promise<void>;
export type TickHandler = () => void | Promise<void>;
/** Only reads state and devices. */
export type Condition = () => boolean;

/** Checks one condition, and returns whether that started a handler or let a task go on. */
export type ConditionCheck = () => boolean;

export interface UntilOptions {
  readonly timeout: Duration;
}

export type TypedArray =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array;
export type WatchedSequence = readonly unknown[] | TypedArray;

export interface TypedProxy {
  readonly target: TypedArray;
  readonly receiver: object;
  readonly onChange: () => void;
}

/** An array stays the same object when it changes, so there is no previous one. */
export type WatchHandler<T> = [T] extends [WatchedSequence]
  ? (value: T) => void | Promise<void>
  : (value: T, prev: T) => void | Promise<void>;

/** What a watched function can give: a value that differs from the one before when it changes. */
export type WatchedValue = boolean | number | string;

/** Not `T extends WatchedValue`, which would make the type of a template a pattern of its parts. */
export type WatchedRead<T> = (() => T) & (() => WatchedValue);

/** May wait, for example for a sensor. `unknown` keeps errors of a sync `watch` at its function. */
export type AsyncRead<T> = (() => Promise<T>) & (() => Promise<WatchedValue>) & (() => unknown);
export type AsyncCondition = () => Promise<boolean>;

export interface PollOptions {
  /** Pause between the end of one run and the start of the next. Defaults to 100 ms. */
  readonly interval?: Duration;
}

export type ValueHandler<T> = (value: T, prev: T) => void | Promise<void>;

/** Fields with a value or an array; an object of other fields stays the same when those change. */
export type WatchKey<S> = {
  [K in keyof S]: S[K] extends WatchedValue | WatchedSequence ? K : never;
}[keyof S];

export type FieldWatch<S, K extends keyof S> = readonly [key: K, handler: WatchHandler<S[K]>];
/** The function gives either values or promises, never both. */
export type ValueWatch<T> = readonly [
  read: () => T | Promise<T>,
  handler: ValueHandler<T>,
  options?: PollOptions | undefined,
];

export interface WatchCall<T> {
  readonly handler: WatchHandler<T>;
  readonly value: T;
}

export interface ArrayWatchCall<T> extends WatchCall<T> {
  readonly handler: WatchHandler<T> & ((value: T) => void | Promise<void>);
}

/** Gets the name of the state field that changed, or none for a nested array change. */
export type ChangeListener = (key?: PropertyKey) => void;
/** Gets the names of all fields that changed in a cycle. */
export type DirtyListener = (keys: ReadonlySet<PropertyKey>) => void;

/** An array or a group of fields in `program.state`, and the Proxy that programs see instead of it. */
export interface WrappedPart {
  readonly part: object;
  readonly proxy: object;
}

/** What the Proxies of one `program.state` share. */
export interface StateTree {
  readonly root: object;
  readonly onChange: ChangeListener;
  /** By the part itself and by its Proxy. */
  readonly parts: WeakMap<object, WrappedPart>;
}

export interface ProgramSession {
  readonly hal: Hal;
  running: bool;
}

export interface TimerHandle {
  active: bool;
}

/** The runs of one registered handler. */
export interface HandlerQueue {
  run: () => void | Promise<void>;
  /** Most runs that can be outstanding, including the current one. */
  readonly limit: number;
  outstanding: number;
}

export interface ProgramTimer {
  readonly handle: TimerHandle;
  readonly interval: Duration;
  readonly handler: TickHandler;
}

/** A watched function or condition, and what its results lead to. */
export interface ObservedValue<T> {
  readonly handle: TimerHandle;
  /** Pause between two runs of a function that waits. */
  readonly interval: Duration;
  readonly read: () => T | Promise<T>;
  /** Returns whether that started a handler. */
  readonly update: (value: T) => boolean;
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

/** Capacities of the static buffers, in UTF-8 bytes. Longer texts fail with `buffer_overflow`. */
export interface WifiOptions {
  /** Response body; 512 by default. */
  readonly rxBufferSize?: number;
  /** Request body; 256 by default. */
  readonly txBufferSize?: number;
  /** 256 by default. */
  readonly urlBufferSize?: number;
}

export interface WifiApOptions {
  /** 1 to 13; 1 by default. */
  readonly channel?: number;
}

/** Capacities of the static buffers are per connection. */
export interface HttpServerOptions {
  /** 80 by default. */
  readonly port?: number;
  /** 1 to 8; 4 by default. */
  readonly maxConnections?: number;
  /** 2048 by default. */
  readonly rxBufferSize?: number;
  /** 1024 by default. */
  readonly txBufferSize?: number;
}

export interface ResponseInit {
  /** 200 by default. */
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
}

export type RedirectStatus = 301 | 302 | 303 | 307 | 308;

/** The errors that the firmware knows a reason phrase for. */
export type ErrorStatus =
  | 400
  | 401
  | 403
  | 404
  | 405
  | 408
  | 409
  | 413
  | 415
  | 426
  | 431
  | 500
  | 501
  | 503;

/** Second argument of a route handler; `Params` are the names of its `[name]` segments. */
export interface RouteContext<Params extends string = never> {
  readonly params: Readonly<Record<Params, string>>;
}

export interface BleCharConfig<T extends BleValueType = BleValueType> {
  readonly uuid: string;
  readonly type: T;
  /** Defaults to the service of the device. */
  readonly service?: string;
  /** What the central may do. Only `read` is on by default. */
  readonly read?: bool;
  readonly write?: bool;
  readonly notify?: bool;
  /** Capacity of `text` (UTF-8) or `bytes`, 1..244 bytes. Defaults to 20. */
  readonly maxLength?: number;
}

export type BleCharConfigs = Readonly<Record<string, BleCharConfig>>;

export interface BleOptions<C extends BleCharConfigs> {
  readonly name: string;
  readonly service: string;
  readonly characteristics: C;
}

export interface BleCharacteristic<T extends BleValueType> {
  readonly get: () => BleValueOf<T>;
  /** Also notifies the central when the characteristic has `notify`. */
  readonly set: (value: BleValueOf<T>) => void;
  /** Writes by the central. */
  readonly write: EventSource<BleValueOf<T>>;
}

export type BleChars<C extends BleCharConfigs> = {
  readonly [K in keyof C]: BleCharacteristic<C[K]["type"]>;
};

/** Shared by a `Ble` and its characteristics; `hal` is set while a radio is attached. */
export interface BleLink {
  hal: BleHal | undefined;
  pendingBytes: number;
  generation: number;
}

export interface BoundBleChar<T extends BleValueType> {
  readonly characteristic: BleCharacteristic<T>;
  readonly receive: (value: BleValue) => Promise<void>;
  readonly reset: () => void;
}
