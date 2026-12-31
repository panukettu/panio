declare const PANIO_PRIMITIVE: unique symbol;

export type u8 = number & { readonly [PANIO_PRIMITIVE]?: "u8" };
export type i8 = number & { readonly [PANIO_PRIMITIVE]?: "i8" };
export type u16 = number & { readonly [PANIO_PRIMITIVE]?: "u16" };
export type i16 = number & { readonly [PANIO_PRIMITIVE]?: "i16" };
export type u32 = number & { readonly [PANIO_PRIMITIVE]?: "u32" };
export type i32 = number & { readonly [PANIO_PRIMITIVE]?: "i32" };
export type f32 = number & { readonly [PANIO_PRIMITIVE]?: "f32" };
export type bool = boolean;

export interface Duration {
  readonly __kind: "duration";
  readonly us: number;
}

export interface Frequency {
  readonly __kind: "frequency";
  readonly hz: number;
}

export interface Ok<T> {
  readonly ok: true;
  readonly value: T;
}

export interface Err<E> {
  readonly ok: false;
  readonly error: E;
}

export type Result<T, E> = Ok<T> | Err<E>;

export type PinCapability =
  | "gpio"
  | "pwm"
  | "adc"
  | "i2c_sda"
  | "i2c_scl"
  | "spi_mosi"
  | "spi_miso"
  | "spi_sck"
  | "spi_cs"
  | "uart_tx"
  | "uart_rx"
  | "neopixel"
  | "led";

export type CapabilityFlags<Caps extends PinCapability> = Readonly<Record<Caps, true>>;

/** Contravariant in `Caps`: a pin fits wherever a subset of its capabilities is required. */
export interface Pin<Id extends number = number, Caps extends PinCapability = PinCapability> {
  readonly id: Id;
  readonly name: string;
  readonly caps: CapabilityFlags<Caps>;
}

export type BusKind = "i2c" | "spi" | "uart";

export interface BusRef<Kind extends BusKind, Id extends number> {
  readonly __kind: Kind;
  readonly id: Id;
}

export type I2cBusRef<Id extends number = number> = BusRef<"i2c", Id>;
export type SpiBusRef<Id extends number = number> = BusRef<"spi", Id>;
export type UartBusRef<Id extends number = number> = BusRef<"uart", Id>;

export interface WifiRef {
  readonly __kind: "wifi";
}

export interface BleRef {
  readonly __kind: "ble";
}

export type EventHandler<T> = (payload: T) => void | Promise<void>;

export interface EventSource<T = void> {
  readonly __eventSource: true;
  readonly id: string;
  readonly subscribe: (handler: EventHandler<T>) => () => void;
}

export interface EventEmitter<T = void> {
  readonly source: EventSource<T>;
  /** Resolves once every handler has settled successfully; rejects with the first handler error. */
  readonly emit: (payload: T) => Promise<void>;
}

export type BoardId =
  | "pico"
  | "picow"
  | "pico2"
  | "pico2w"
  | "pico-lipo"
  | "maker-pi-pico-mini-w"
  | "feather-rp2040"
  | "beetle-rp2350"
  | "ws-rp2040-round"
  | "esp32"
  | "m5stickc-plus2"
  | "esp32-s3"
  | "xiao-esp32-s3"
  | "esp32-s3-n16r8"
  | "esp32-s3-supermini"
  | "esp32-c3"
  | "esp32-c3-supermini"
  | "esp32-c3-oled"
  | "esp32-c6"
  | "esp32-c6-supermini"
  | "esp32-c5"
  | "arduino-nano"
  | "arduino-micro"
  | "arduino-uno-v2";

export type HalFamily = "avr" | "rp2" | "esp32";
export type McuArch =
  | "avr"
  | "cortex-m0plus"
  | "cortex-m33"
  | "riscv32"
  | "xtensa-lx6"
  | "xtensa-lx7";
export type FlashProtocol = "uf2-picoboot" | "espflash" | "stk500v1" | "avr109" | "updi";
export type ToolchainId =
  | "avr-gcc"
  | "arm-none-eabi-gcc"
  | "riscv32-esp-elf-gcc"
  | "xtensa-esp32-elf-gcc"
  | "xtensa-esp32s3-elf-gcc";
export type WirelessCapability = "wifi" | "ble" | "zigbee" | "thread";

export interface UsbVidPid {
  readonly vid: number;
  readonly pid: number;
}

export interface PinDefinition {
  readonly id: number;
  readonly name: string;
  readonly capabilities: readonly PinCapability[];
  /** The pad has no output driver. */
  readonly inputOnly?: true;
  /** The pad has no internal pull resistors. */
  readonly noPull?: true;
}

export type BusSignal<Kind extends BusKind> = Extract<PinCapability, `${Kind}_${string}`>;

/** Pin ids that can carry each signal of one hardware bus instance. */
export interface BusPinMapping<Kind extends BusKind> {
  readonly id: number;
  readonly pins: Readonly<Record<BusSignal<Kind>, readonly number[]>>;
}

export interface BoardSpec {
  readonly id: BoardId;
  readonly name: string;
  readonly mcu: string;
  readonly arch: McuArch;
  readonly hal: HalFamily;
  readonly cores: 1 | 2;
  readonly clock: Frequency;
  readonly sramBytes: number;
  readonly flashBytes: number;
  readonly toolchain: ToolchainId;
  readonly flashProtocol: FlashProtocol;
  readonly usb: readonly UsbVidPid[];
  readonly wireless: readonly WirelessCapability[];
  readonly pins: readonly PinDefinition[];
  readonly buses: { readonly [Kind in BusKind]: readonly BusPinMapping<Kind>[] };
}

export interface BoardHandle<Cores extends 1 | 2 = 1 | 2> {
  readonly id: BoardId;
  readonly cores: Cores;
  readonly hal: Hal;
}

export interface ClockHal {
  readonly nowMs: () => u32;
  readonly nowUs: () => u32;
  readonly sleep: (duration: Duration) => Promise<void>;
  /** Resolves once everything that can run at this moment has done so, without waiting for more. */
  readonly settled: () => Promise<void>;
}

export type PinLevel = bool;
export type InputPull = bool | "none";
export type GpioMode = "input" | "output";
export type GpioPull = "none" | "up" | "down";
export type GpioEdge = "rise" | "fall" | "both";

export interface GpioHal {
  readonly configure: (pin: Pin<number, "gpio">, mode: GpioMode, pull?: GpioPull) => void;
  readonly read: (pin: Pin<number, "gpio">) => bool;
  readonly write: (pin: Pin<number, "gpio">, high: bool) => void;
  /** Payload is the pin level sampled at the edge. */
  readonly edge: (pin: Pin<number, "gpio">, edge: GpioEdge) => EventSource<bool>;
}

export interface PwmHal {
  readonly configure: (pin: Pin<number, "pwm">, frequency: Frequency) => void;
  /** `duty` is a 0..1 ratio. */
  readonly setDuty: (pin: Pin<number, "pwm">, duty: f32) => void;
  readonly stop: (pin: Pin<number, "pwm">) => void;
  readonly setDutyU16: (pin: Pin<number, "pwm">, duty: u16) => void;
}

export interface AdcHal {
  /** Samples are scaled to the full 0..65535 range regardless of ADC resolution. */
  readonly read: (pin: Pin<number, "adc">) => Promise<u16>;
}

export interface I2cConfig {
  readonly sda: Pin<number, "i2c_sda">;
  readonly scl: Pin<number, "i2c_scl">;
  readonly frequency: Frequency;
}

export type I2cError = "nack" | "timeout" | "arbitration_lost" | "bus_error";

export interface I2cHal {
  readonly configure: (bus: I2cBusRef, config: I2cConfig) => void;
  readonly write: (
    bus: I2cBusRef,
    address: u8,
    data: Uint8Array,
  ) => Promise<Result<void, I2cError>>;
  readonly read: (bus: I2cBusRef, address: u8, into: Uint8Array) => Promise<Result<void, I2cError>>;
  readonly writeRead: (
    bus: I2cBusRef,
    address: u8,
    data: Uint8Array,
    into: Uint8Array,
  ) => Promise<Result<void, I2cError>>;
}

export type SpiMode = 0 | 1 | 2 | 3;

export interface SpiConfig {
  readonly sck: Pin<number, "spi_sck">;
  readonly mosi: Pin<number, "spi_mosi">;
  readonly miso?: Pin<number, "spi_miso">;
  /** When set, the HAL asserts it around each transaction. */
  readonly cs?: Pin<number, "spi_cs">;
  readonly frequency: Frequency;
  readonly mode: SpiMode;
}

export type SpiError = "timeout" | "overrun";

export interface SpiHal {
  readonly configure: (bus: SpiBusRef, config: SpiConfig) => void;
  readonly write: (bus: SpiBusRef, data: Uint8Array) => Promise<Result<void, SpiError>>;
  readonly transfer: (
    bus: SpiBusRef,
    data: Uint8Array,
    into: Uint8Array,
  ) => Promise<Result<void, SpiError>>;
}

export interface UartConfig {
  readonly tx: Pin<number, "uart_tx">;
  readonly rx: Pin<number, "uart_rx">;
  readonly baud: u32;
}

export type UartError = "overrun" | "framing";

export interface UartHal {
  readonly configure: (bus: UartBusRef, config: UartConfig) => void;
  readonly write: (bus: UartBusRef, data: Uint8Array) => Promise<void>;
  /** Waits for at least one byte; resolves with the number of bytes stored in `into`. */
  readonly read: (bus: UartBusRef, into: Uint8Array) => Promise<Result<u32, UartError>>;
  readonly log: (message: string) => void;
}

/** Channel order on the wire; pixel buffers are always RGB or RGBW. */
export type NeoPixelOrder = "rgb" | "grb" | "rgbw" | "grbw";

export interface NeoPixelHal {
  readonly write: (
    pin: Pin<number, "neopixel">,
    pixels: Uint8Array,
    order: NeoPixelOrder,
  ) => Promise<void>;
}

export type WifiError =
  | "auth_failed"
  | "not_found"
  | "timeout"
  | "disconnected"
  | "dns_failed"
  | "connect_failed"
  | "tls_unsupported"
  | "buffer_overflow"
  | "busy"
  | "io_error";

export type HttpMethod = "GET" | "POST";

export interface HttpResponse {
  readonly status: u16;
  readonly body: string;
  /** UTF-8 bytes in `body`. */
  readonly length: u16;
}

export interface WifiConnection {
  readonly ip: string;
  readonly rssi: i8;
}

export interface WifiAccessPoint {
  readonly ssid: string;
  readonly ip: string;
  readonly channel: u8;
}

export interface HttpRequest {
  readonly method: HttpMethod;
  readonly url: string;
  readonly body?: string;
  readonly contentType?: string;
  /** A longer response body fails with `buffer_overflow`. */
  readonly maxResponseBytes: u16;
}

export interface WifiHal {
  readonly connect: (ssid: string, password: string) => Promise<Result<WifiConnection, WifiError>>;
  readonly disconnect: () => Promise<void>;
  readonly setPowerSave?: (enabled: bool) => void;
  readonly isConnected: () => bool;
  /** In dBm; 0 while disconnected. */
  readonly rssi: () => i8;
  /** `"0.0.0.0"` while disconnected. */
  readonly ip: () => string;
  /**
   * Any HTTP status is a success. Fails with `disconnected` without a link, and with `busy` while
   * another request or `connect` runs.
   */
  readonly http: (request: HttpRequest) => Promise<Result<HttpResponse, WifiError>>;
  /**
   * Runs next to a station link. The password has 8 to 63 UTF-8 bytes, or none for an open network;
   * the channel is 1 to 13, 1 by default.
   */
  readonly startAp: (
    ssid: string,
    password?: string,
    channel?: number,
  ) => Promise<Result<WifiAccessPoint, WifiError>>;
  readonly stopAp: () => Promise<void>;
  readonly isApActive: () => bool;
  /** `"0.0.0.0"` while the access point is stopped. */
  readonly apIp: () => string;
  readonly connected: EventSource;
  readonly disconnected: EventSource;
}

export type UdpError =
  | "closed"
  | "timeout"
  | "buffer_overflow"
  | "invalid_addr"
  | "busy"
  | "io_error";

export interface UdpConfig {
  /** Zero requests an ephemeral port. */
  readonly port: u16;
  /** 1..1472 bytes, for both send and receive. */
  readonly maxPacketSize: u16;
  /** 1..8 packets. New arrivals are dropped while full. */
  readonly queueDepth: u8;
}

export interface UdpPacket {
  readonly ip: string;
  readonly port: u16;
  readonly length: u16;
}

export interface UdpSocketHal {
  readonly port: u16;
  readonly close: () => void;
  readonly send: (ip: string, port: u16, data: readonly u8[]) => Promise<Result<void, UdpError>>;
  readonly recv: (into: u8[], timeout?: Duration) => Promise<Result<UdpPacket, UdpError>>;
}

export interface UdpHal {
  readonly bind: (config: UdpConfig) => Result<UdpSocketHal, UdpError>;
}

export type BleError =
  | "init_failed"
  | "busy"
  | "not_connected"
  | "invalid_uuid"
  | "buffer_overflow"
  | "io_error";

interface BleValues {
  bool: bool;
  u32: u32;
  i32: i32;
  f32: f32;
  text: string;
  bytes: readonly u8[];
}

export type BleValueType = keyof BleValues;
export type BleValueOf<T extends BleValueType> = BleValues[T];
export type BleValue = BleValueOf<BleValueType>;

/** Wire values are one byte for `bool`, 4 little-endian bytes for numbers, UTF-8 for `text` or raw `bytes`. */
export interface BleCharSpec {
  /** Index in `BleConfig.characteristics`. */
  readonly id: u8;
  readonly serviceUuid: string;
  readonly uuid: string;
  readonly type: BleValueType;
  readonly maxLength: u16;
  readonly read: bool;
  readonly write: bool;
  readonly notify: bool;
}

export interface BleConfig {
  readonly name: string;
  readonly characteristics: readonly BleCharSpec[];
}

export interface BleWriteEvent {
  readonly id: u8;
  readonly value: BleValue;
}

export interface BleHal {
  /** Resets every value to zero. A rejected configuration fails `startAdvertising`. */
  readonly configure: (config: BleConfig) => void;
  readonly startAdvertising: () => Promise<Result<void, BleError>>;
  readonly stopAdvertising: () => void;
  readonly isConnected: () => bool;
  /** Cuts text and bytes at `maxLength`. Only subscribed centrals receive notifications. */
  readonly setCharValue: (id: u8, value: BleValue, notify: bool) => void;
  readonly getCharValue: (id: u8) => BleValue;
  readonly connected: EventSource;
  readonly disconnected: EventSource;
  /** Each central write has its own payload. `getCharValue` returns the latest value. */
  readonly charWrite: EventSource<BleWriteEvent>;
}

export type HttpServerMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";

export type HttpServerError =
  | "already_running"
  | "bind_failed"
  | "no_wifi"
  | "io_error"
  | "closed"
  | "timeout"
  | "buffer_overflow";

export type JsonError = "invalid_json" | "type_mismatch" | "missing_field" | "buffer_overflow";

export interface ServerRequest {
  readonly method: HttpServerMethod;
  /** Without the query. */
  readonly path: string;
  /** Path and query as sent by the client. */
  readonly url: string;
  readonly query: (name: string) => string | undefined;
  /** Ignores the case of `name`. */
  readonly header: (name: string) => string | undefined;
  readonly text: () => string;
  readonly json: <T>() => Result<T, JsonError>;
}

export interface ChunkWriter {
  readonly write: (chunk: string) => Promise<Result<void, HttpServerError>>;
  readonly isOpen: () => bool;
}

export interface SseEvent {
  readonly data: string;
  readonly event?: string;
  readonly id?: string;
  /** How long the client waits before it reconnects. */
  readonly retryMs?: u32;
}

export interface SseWriter {
  readonly send: (event: SseEvent) => Promise<Result<void, HttpServerError>>;
  readonly isOpen: () => bool;
}

/** A `stream` or `sse` response ends once `write` has settled. */
export type ServerBody =
  | string
  | { readonly kind: "stream"; readonly write: (writer: ChunkWriter) => Promise<void> }
  | { readonly kind: "sse"; readonly write: (writer: SseWriter) => Promise<void> };

export interface ServerReply {
  readonly status: u16;
  /** Names are lowercase. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: ServerBody;
}

export type WsError = "closed" | "timeout" | "buffer_overflow" | "io_error";

export type WsMessage =
  | { readonly kind: "text"; readonly data: string }
  | { readonly kind: "binary"; readonly data: readonly u8[] };

export interface WsSocket {
  readonly send: (text: string) => Promise<Result<void, WsError>>;
  readonly sendBytes: (data: readonly u8[]) => Promise<Result<void, WsError>>;
  /** Waits for the next message, for good without a `timeout`. */
  readonly receive: (timeout?: Duration) => Promise<Result<WsMessage, WsError>>;
  readonly close: () => Promise<void>;
  readonly isOpen: () => bool;
}

export interface HttpServerConfig {
  readonly port: u16;
  readonly maxConnections: u8;
  /** Bytes reserved per connection. */
  readonly rxBufferSize: u16;
  /** Bytes reserved per connection. */
  readonly txBufferSize: u16;
}

/** Serves the routes under `api.path` of the project. */
export interface HttpServerHal {
  readonly start: (config: HttpServerConfig) => Promise<Result<void, HttpServerError>>;
  readonly stop: () => Promise<void>;
  readonly isRunning: () => bool;
  /** 0 while stopped. */
  readonly port: () => u16;
}

export type RouteSegment =
  | { readonly kind: "static"; readonly text: string }
  | { readonly kind: "param"; readonly name: string };

export interface ApiRoute {
  /** Relative to `api.path`. */
  readonly file: string;
  /** `/api/user/:id` */
  readonly path: string;
  /** `path` without the names of its parameters, `/api/user/:param`; unique in a table. */
  readonly key: string;
  readonly segments: readonly RouteSegment[];
}

export type RouteIssueCode =
  | "invalid_segment"
  | "duplicate_param"
  | "duplicate_route"
  | "param_conflict";

export interface RouteIssue {
  readonly code: RouteIssueCode;
  readonly file: string;
  readonly message: string;
}

export interface RouteTable {
  /** In matching order, without the files that have an issue. */
  readonly routes: readonly ApiRoute[];
  readonly issues: readonly RouteIssue[];
}

export interface RouteMatch {
  readonly route: ApiRoute;
  readonly params: Readonly<Record<string, string>>;
}

export type WakeReason = "power_on" | "reset" | "timer" | "pin" | "watchdog" | "brownout";
export type WakeLevel = "low" | "high";
type GpioPin = Pin<number, "gpio">;

export interface SleepConfig {
  readonly timerMs: u32;
  readonly wakePin?: GpioPin;
  readonly wakeLevel: WakeLevel;
}

export interface SleepHal {
  readonly wakeReason: () => WakeReason;
  readonly deepSleep: (config: SleepConfig) => never;
}

export type HalError =
  | "nack"
  | "bus"
  | "timeout"
  | "arbitration_lost"
  | "framing"
  | "overrun"
  | "invalid"
  | "busy";

export interface StepperConfig {
  readonly stepPin: GpioPin;
  readonly dirPin: GpioPin;
  readonly enablePin?: GpioPin;
  readonly invertDir: bool;
  readonly invertEnable: bool;
}

export interface StepperHal {
  readonly configure: (slot: u8, config: StepperConfig) => Result<void, HalError>;
  readonly setEnabled: (slot: u8, enabled: bool) => void;
  readonly position: (slot: u8) => i32;
  readonly setPosition: (slot: u8, position: i32) => void;
  readonly move: (
    slot: u8,
    deltaSteps: i32,
    maxSpeedSps: u32,
    accelSps2: u32,
  ) => Promise<Result<void, HalError>>;
  readonly stop: (slot: u8, smooth: bool) => void;
}

export interface PsramHal {
  readonly alloc: (bytes: u32) => Uint8Array | null;
  readonly free: (buffer: Uint8Array) => void;
  readonly freeBytes: () => u32;
}

export type CameraFormat = "jpeg" | "rgb565" | "gray8";
export type CameraControl =
  | "hmirror"
  | "vflip"
  | "quality"
  | "brightness"
  | "contrast"
  | "saturation";

export interface CameraConfig {
  readonly xclk: GpioPin;
  readonly siod: GpioPin;
  readonly sioc: GpioPin;
  readonly vsync: GpioPin;
  readonly href: GpioPin;
  readonly pclk: GpioPin;
  readonly pwdn?: GpioPin;
  readonly reset?: GpioPin;
  readonly data: readonly [GpioPin, GpioPin, GpioPin, GpioPin, GpioPin, GpioPin, GpioPin, GpioPin];
  readonly width: u16;
  readonly height: u16;
  readonly format: CameraFormat;
  readonly jpegQuality: u8;
  readonly xclkHz: u32;
  readonly usePsram: bool;
}

export interface CameraFrame {
  readonly length: u32;
  readonly width: u16;
  readonly height: u16;
}

export interface CameraHal {
  readonly init: (config: CameraConfig) => Result<void, HalError>;
  readonly deinit: () => void;
  readonly capture: (into: Uint8Array) => Promise<Result<CameraFrame, HalError>>;
  readonly setControl: (control: CameraControl, value: i32) => Result<void, HalError>;
}

export type SdError =
  | "no_card"
  | "not_mounted"
  | "not_found"
  | "exists"
  | "no_space"
  | "buffer_overflow"
  | "io_error"
  | "invalid";

export interface SdSpiConfig {
  readonly sdmmc: false;
  readonly bus: SpiBusRef;
  readonly sck: Pin<number, "spi_sck">;
  readonly mosi: Pin<number, "spi_mosi">;
  readonly miso: Pin<number, "spi_miso">;
  readonly cs: Pin<number, "spi_cs">;
  readonly freqHz: u32;
}

export interface SdMmcConfig {
  readonly sdmmc: true;
  readonly bus: u8;
  readonly cmd: GpioPin;
  readonly clk: GpioPin;
  readonly d0: GpioPin;
  readonly freqHz: u32;
}

export type SdConfig = SdSpiConfig | SdMmcConfig;

export interface SdStat {
  readonly size: u32;
  readonly isDir: bool;
}

export interface SdHal {
  readonly mount: (config: SdConfig) => Promise<Result<void, SdError>>;
  readonly unmount: () => void;
  readonly isMounted: () => bool;
  readonly read: (path: string, offset: u32, into: Uint8Array) => Promise<Result<u32, SdError>>;
  readonly write: (path: string, data: Uint8Array, append: bool) => Promise<Result<void, SdError>>;
  readonly remove: (path: string) => Promise<Result<void, SdError>>;
  readonly stat: (path: string) => Promise<Result<SdStat, SdError>>;
  readonly mkdir: (path: string) => Promise<Result<void, SdError>>;
}

export interface PulseRxConfig {
  readonly idleTicks: u16;
  readonly timeoutMs: u32;
}

/** Bit 15 holds the level, the lower 15 bits hold the duration in ticks. */
export interface PulseHal {
  readonly tx: (
    pin: GpioPin,
    tickHz: u32,
    carrierHz: u32,
    idleLevel: bool,
    pulses: Uint16Array,
  ) => Promise<Result<void, HalError>>;
  readonly rx: (
    pin: GpioPin,
    tickHz: u32,
    idleLevel: bool,
    config: PulseRxConfig,
    into: Uint16Array,
  ) => Promise<Result<u16, HalError>>;
  readonly txRx: (
    pin: GpioPin,
    tickHz: u32,
    idleLevel: bool,
    pulses: Uint16Array,
    config: PulseRxConfig,
    into: Uint16Array,
  ) => Promise<Result<u16, HalError>>;
}

export type BleAddress = readonly [u8, u8, u8, u8, u8, u8];

export interface BleScanResult {
  readonly addr: BleAddress;
  readonly addrType: u8;
  readonly rssi: i8;
  readonly name: string;
}

export interface BleCentralHal {
  readonly scan: (durationMs: u32, cap: u8) => Promise<Result<readonly BleScanResult[], BleError>>;
  readonly connect: (
    addr: BleAddress,
    addrType: u8,
    timeoutMs: u32,
  ) => Promise<Result<void, BleError>>;
  readonly disconnect: () => void;
  readonly isConnected: () => bool;
  readonly gattRead: (
    serviceUuid: string,
    charUuid: string,
    into: Uint8Array,
  ) => Promise<Result<u16, BleError>>;
  readonly gattWrite: (
    serviceUuid: string,
    charUuid: string,
    data: Uint8Array,
    withResponse: bool,
  ) => Promise<Result<void, BleError>>;
  readonly gattSubscribe: (
    serviceUuid: string,
    charUuid: string,
    into: Uint8Array,
    timeoutMs: u32,
  ) => Promise<Result<u16, BleError>>;
}

export type AudioMode = "i2s_tx" | "i2s_rx" | "pdm_rx";

export interface AudioConfig {
  readonly mode: AudioMode;
  readonly sampleRateHz: u32;
  readonly channels: u8;
  readonly clkPin: GpioPin;
  readonly wsPin?: GpioPin;
  readonly dataPin: GpioPin;
}

export interface AudioHal {
  readonly open: (slot: u8, config: AudioConfig) => Result<void, HalError>;
  readonly close: (slot: u8) => void;
  readonly read: (slot: u8, samples: Int16Array) => Promise<Result<void, HalError>>;
  readonly write: (slot: u8, samples: Int16Array) => Promise<Result<void, HalError>>;
}

export type SavedState = ReadonlyMap<string, boolean | number | string>;

export interface Hal {
  readonly persist?: { values: SavedState; flush?: () => void };
  readonly clock: ClockHal;
  readonly gpio: GpioHal;
  readonly pwm: PwmHal;
  readonly adc: AdcHal;
  readonly i2c: I2cHal;
  readonly spi: SpiHal;
  readonly uart: UartHal;
  readonly neopixel: NeoPixelHal;
  readonly sleep?: SleepHal;
  readonly stepper?: StepperHal;
  readonly psram?: PsramHal;
  readonly camera?: CameraHal;
  readonly sd?: SdHal;
  readonly pulse?: PulseHal;
  readonly bleCentral?: BleCentralHal;
  readonly audio?: AudioHal;
  /** Radios are absent on boards without the capability. */
  readonly wifi?: WifiHal;
  readonly udp?: UdpHal;
  readonly ble?: BleHal;
  readonly httpServer?: HttpServerHal;
}
