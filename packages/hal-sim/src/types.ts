import type {
  ApiRoute,
  BleCharSpec,
  BleRef,
  BleValue,
  BoardHandle,
  BoardId,
  BoardSpec,
  BusKind,
  GpioMode,
  GpioPull,
  Hal,
  HttpMethod,
  HttpRequest,
  HttpResponse,
  HttpServerMethod,
  I2cBusRef,
  NeoPixelOrder,
  Pin,
  Result,
  RouteMatch,
  ServerRequest,
  SleepHal,
  SpiBusRef,
  UartBusRef,
  WakeLevel,
  WakeReason,
  WifiAccessPoint,
  WifiError,
  WifiRef,
  WsSocket,
} from "@0xp/panio/hal";

import type { WebFile } from "#web";

import type { VirtualAudio } from "./audio.ts";
import type { VirtualBleCentral } from "./ble-central.ts";
import type { VirtualCamera } from "./camera.ts";
import type { At24c32State } from "./devices/at24c32.ts";
import type { Bm8563State } from "./devices/bm8563.ts";
import type { Ds1307State } from "./devices/ds1307.ts";
import type { Mlx90393State } from "./devices/mlx90393.ts";
import type { Mmc5603State } from "./devices/mmc5603.ts";
import type { LiveReload } from "./live-reload.ts";
import type { VirtualPulse } from "./pulse.ts";
import type { VirtualSdCard } from "./sd.ts";
import type { VirtualStepper } from "./stepper.ts";
import type { SimulatorListener } from "./worker-protocol.ts";

type Esp32S3BoardId = "esp32-s3" | "xiao-esp32-s3" | "esp32-s3-n16r8" | "esp32-s3-supermini";

type Lx6BoardId = "esp32" | "m5stickc-plus2";

type Esp32BoardId =
  | Lx6BoardId
  | Esp32S3BoardId
  | "esp32-c3"
  | "esp32-c3-supermini"
  | "esp32-c3-oled"
  | "esp32-c6"
  | "esp32-c6-supermini"
  | "esp32-c5";

type Rp2BoardId =
  | "pico"
  | "picow"
  | "pico2"
  | "pico2w"
  | "pico-lipo"
  | "maker-pi-pico-mini-w"
  | "feather-rp2040"
  | "beetle-rp2350"
  | "ws-rp2040-round";

type DualCoreBoardId = Rp2BoardId | Lx6BoardId | Esp32S3BoardId;
type WifiBoardId = "picow" | "pico2w" | "maker-pi-pico-mini-w" | Esp32BoardId;

export type CoresOf<Id extends BoardId> = Id extends DualCoreBoardId ? 2 : 1;

type BoardsWithCores<Cores extends 1 | 2> = Cores extends 2
  ? DualCoreBoardId
  : Exclude<BoardId, DualCoreBoardId>;

interface BusesOf<Id extends BoardId> {
  readonly spi1: Id extends Exclude<DualCoreBoardId, "m5stickc-plus2"> ? SpiBusRef<1> : undefined;
  readonly uart1: Id extends Rp2BoardId | Esp32BoardId ? UartBusRef<1> : undefined;
  readonly uart2: Id extends Esp32S3BoardId | "esp32" ? UartBusRef<2> : undefined;
}

/** Absent on boards without the radio. */
export interface RadioRefs {
  readonly wifi?: WifiRef;
  readonly ble?: BleRef;
}

interface WifiOnly {
  readonly wifi: WifiRef;
  readonly ble?: never;
}

type WirelessRefs<Id extends BoardId> = Id extends Lx6BoardId ? WifiOnly : Required<RadioRefs>;

/** Simulation intersects these board-specific references with the shared SimBoard. */
export type RadiosOf<Id extends BoardId> = BusesOf<Id> &
  (Id extends WifiBoardId ? WirelessRefs<Id> : RadioRefs);

type DualCoreBus<Cores extends 1 | 2, Ref> = Cores extends 2 ? Ref : undefined;

/** Typed with every capability; `caps` holds the ones the board gives it. */
export type SimPin = Pin;

export interface SimBoard<Cores extends 1 | 2 = 1 | 2>
  extends BoardHandle<Cores>, RadioRefs, BusesOf<BoardsWithCores<Cores>> {
  readonly hal: Hal & { readonly sleep: SleepHal };
  readonly i2c0: I2cBusRef<0>;
  readonly i2c1: DualCoreBus<Cores, I2cBusRef<1>>;
  readonly spi0: SpiBusRef<0>;
  readonly uart0: UartBusRef<0>;
  /** By name and alias. */
  readonly pins: Readonly<Record<string, SimPin>>;
}

/** The outside of the board's own subsystems. A board lacks those that its chip has no HAL for. */
export interface BoardPeripherals {
  /** Every deep sleep puts a new one in its place, because its state is in the RAM of the chip. */
  stepper: VirtualStepper;
  readonly camera?: VirtualCamera;
  readonly sd?: VirtualSdCard;
  readonly pulse?: VirtualPulse;
  readonly bleCentral?: VirtualBleCentral;
  readonly audio?: VirtualAudio;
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

export interface MotionReading {
  readonly accelX: number;
  readonly accelY: number;
  readonly accelZ: number;
  readonly gyroX: number;
  readonly gyroY: number;
  readonly gyroZ: number;
  readonly temperatureC: number;
}

export interface RtcTime {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hours: number;
  readonly minutes: number;
  readonly seconds: number;
}

export interface PowerReading {
  readonly busVolts: number;
  readonly currentAmps: number;
}

/** Within one turn, as the `raw` steps of the encoder. */
export interface AngleReading {
  readonly raw: number;
  readonly degrees: number;
}

export interface MagnetStatus {
  readonly detected: boolean;
  readonly tooWeak: boolean;
  readonly tooStrong: boolean;
}

export type PeripheralState =
  | ({ readonly kind: "mpu6050" } & MotionReading)
  | ({ readonly kind: "ds3231"; readonly timeLost: boolean } & RtcTime)
  | ({ readonly kind: "ina219" } & PowerReading)
  | ({ readonly kind: "ina226"; readonly shuntVolts: number } & PowerReading)
  | { readonly kind: "ina3221"; readonly channels: readonly PowerReading[] }
  | ({ readonly kind: "mt6701" } & AngleReading)
  | ({ readonly kind: "as5600"; readonly magnet: MagnetStatus } & AngleReading)
  | { readonly kind: "ads1115"; readonly voltages: readonly number[] }
  | { readonly kind: "pca9685"; readonly duties: readonly number[]; readonly frequencyHz: number }
  | At24c32State
  | Bm8563State
  | Ds1307State
  | Mlx90393State
  | Mmc5603State;

export type PeripheralSnapshot = PeripheralState & { readonly deviceId: string };
export type PeripheralChangeEvent = PeripheralSnapshot & { readonly type: "peripheral_change" };

export interface VirtualI2cOptions {
  readonly address?: number;
}

/** What an attached device sees of the simulated board. */
export interface DeviceHost {
  readonly nowMs: () => number;
  readonly schedule: (delayUs: number, fire: () => void) => void;
  readonly showPeripheral: (state: PeripheralState) => void;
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
  readonly state?: () => PeripheralState;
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

/** A chip that is wired to pins or a UART instead of an I2C or SPI bus. */
export interface WiredChip<Chip> {
  readonly device: Chip;
  /** Does nothing once another chip has taken its place. */
  readonly detach: () => void;
}

export interface UnmatchedI2c {
  readonly busId: number;
  readonly address: number;
  /** Bytes of the write that found no device; empty for a plain read. */
  readonly data: Uint8Array;
  /** How many bytes the app reads in the same transfer; 0 for a plain write. */
  readonly rxLength: number;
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

export type WifiReply = Pick<HttpResponse, "status" | "body"> | WifiError;

/** Answers requests whose URL starts with `url`. The longest match wins. */
export interface WifiRoute {
  readonly method: HttpMethod;
  readonly url: string;
  readonly reply: WifiReply;
}

export interface WifiSetup {
  /** Defaults to `"192.168.4.2"`. */
  readonly ip: string;
  /** In dBm. Defaults to -48. */
  readonly rssi: number;
  /** While set, every `connect` fails with it. */
  readonly joinError: WifiError | undefined;
  /** Sends requests that no route answers to the network of the host. Defaults to `false`. */
  readonly allowRealFetch: boolean;
}

export interface VirtualWifiOptions extends Partial<WifiSetup> {
  readonly routes?: readonly WifiRoute[];
}

export type HttpRouteContext = Pick<RouteMatch, "params">;

/** Its reply is checked at run time. */
export type HttpRouteHandler = (request: ServerRequest, context: HttpRouteContext) => unknown;
export type HttpSocketHandler = (socket: WsSocket, context: HttpRouteContext) => unknown;

/** What a route file exports. */
export interface HttpRouteHandlers extends Readonly<
  Partial<Record<HttpServerMethod, HttpRouteHandler>>
> {
  readonly WS?: HttpSocketHandler;
}

/** What the HTTP server of an app serves. */
export interface HttpSite {
  readonly routes: readonly ApiRoute[];
  /** By `file` of the route. */
  readonly handlers: ReadonlyMap<string, HttpRouteHandlers>;
  /** Absolute path. Its files are read for every request. */
  readonly publicDir?: string;
  /** Asked for every request that no route matches. */
  readonly pages?: () => SitePages;
  /** Absent unless open pages are to load again after a change. */
  readonly liveReload?: LiveReload;
}

/** What Bun has made of the pages of a project. */
export interface SitePages {
  /** None if there is an `error`. */
  readonly files: readonly WebFile[];
  /** Every problem with its place, one per line. */
  readonly error?: string;
  /** Another one after each change of the pages or public files. */
  readonly version: number;
}

export interface VirtualHttpPorts {
  /** Port of the host, whatever the app asks for; 0 picks a free one. */
  readonly port?: number;
  /** Tried first where any free port will do. */
  readonly preferredPort?: number;
}

export interface VirtualHttpOptions extends VirtualHttpPorts {
  /** Awaited by every `start` of the server. Without it, there is nothing to serve. */
  readonly site?: () => HttpSite | Promise<HttpSite>;
  /** Gets what a handler throws, whose client gets a 500 in any case. */
  readonly onError?: (error: unknown) => void;
}

/** What the HTTP server sees of the simulated board. */
export interface HttpHost {
  readonly emit: EmitEvent;
  readonly nowMs: () => number;
  readonly schedule: (delayUs: number, fire: () => void) => void;
  /** The board has joined a network or is an access point. */
  readonly isOnline: () => boolean;
}

/** The id or the UUID of a characteristic. */
export type BleCharRef = number | string;

export interface SimOptions extends UnmatchedHooks {
  /** Defaults to `"stepped"`. */
  readonly clock?: ClockMode;
  /** Virtual seconds per real second of a realtime clock. */
  readonly speed?: number;
  /** Ignored by boards without Wi-Fi. */
  readonly wifi?: VirtualWifiOptions;
  /** Ignored by boards without Wi-Fi. */
  readonly http?: VirtualHttpOptions;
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
  readers: Set<() => void>;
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

export interface WifiState {
  readonly connected: boolean;
  readonly powerSave: boolean;
  /** `null` while disconnected. */
  readonly ssid: string | null;
  /** `ip` and `rssi` are what the app gets while it is connected. */
  readonly ip: string;
  readonly rssi: number;
  readonly routes: readonly WifiRoute[];
  /** Absent while the access point is stopped. */
  readonly ap?: WifiAccessPoint;
}

/** Also emitted when the signal, a route or the access point changes. */
export interface WifiStateEvent extends WifiState {
  readonly type: "wifi_state";
}

/** A request that has ended, also one that never left the board. */
export interface WifiHttpEvent {
  readonly type: "wifi_http";
  readonly request: HttpRequest;
  readonly result: Result<HttpResponse, WifiError>;
}

export interface HttpRouteInfo extends Pick<ApiRoute, "path"> {
  readonly methods: readonly (keyof HttpRouteHandlers)[];
}

export interface HttpServerState {
  readonly running: boolean;
  /** Port of the host; 0 while stopped. */
  readonly port: number;
  /** What the app has asked for. */
  readonly firmwarePort: number;
  /** `null` while stopped. */
  readonly url: string | null;
  readonly routes: readonly HttpRouteInfo[];
  /**
   * Requests, streams and WebSockets in progress. A client that leaves is not counted any more,
   * even if its handler has not returned yet.
   */
  readonly activeConnections: number;
}

/** The server was started or stopped, or a connection was taken or freed. */
export interface HttpServerEvent extends HttpServerState {
  readonly type: "http_server";
}

export interface HttpExchange {
  readonly method: string;
  /** Path and query. */
  readonly url: string;
  /** 101 for a WebSocket. */
  readonly status: number;
  /** Why the request was turned down or its handler has failed. */
  readonly error?: string;
}

/** A client got its response, or the beginning of a stream. */
export interface HttpRequestEvent extends HttpExchange {
  readonly type: "http_request";
}

export interface BleStateEvent extends BleSnapshot {
  readonly type: "ble_state";
}

/** The app or the central has written a characteristic. */
export interface BleCharEvent extends Pick<BleCharSnapshot, "uuid" | "value" | "notifyCount"> {
  readonly type: "ble_char";
  readonly charId: number;
  /** The write has reached a central as a notification. */
  readonly notified: boolean;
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
  | PeripheralChangeEvent
  | ClockStateEvent
  | WifiStateEvent
  | WifiHttpEvent
  | HttpServerEvent
  | HttpRequestEvent
  | BleStateEvent
  | BleCharEvent;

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

export type WifiExchange = Omit<WifiHttpEvent, "type"> & EventTime;

export interface WifiSnapshot extends Omit<WifiState, "powerSave"> {
  /** Defaults to true. Serialized snapshots omit it until the app selects a policy. */
  readonly powerSave?: boolean;
  /** The last 50 requests. */
  readonly exchanges: readonly WifiExchange[];
}

export interface HttpServerSnapshot extends HttpServerState {
  /** The last 50 requests. */
  readonly requests: readonly (HttpExchange & EventTime)[];
}

export interface BleCharSnapshot extends BleCharSpec {
  readonly value: BleValue;
  readonly notifyCount: number;
}

export interface BleSnapshot {
  readonly name: string;
  readonly advertising: boolean;
  readonly connected: boolean;
  readonly characteristics: readonly BleCharSnapshot[];
}

export type BoardSnapshot = Pick<BoardSpec, "id" | "name" | "mcu" | "hal" | "cores">;

export interface SleepRequest {
  readonly timerMs: number;
  readonly wakePin?: number;
  readonly wakeLevel: WakeLevel;
}

export interface SleepSnapshot {
  readonly sleeping: boolean;
  readonly wakeReason: WakeReason;
  readonly request?: SleepRequest;
}

/** Plain JSON: survives `JSON.stringify` unchanged. */
export interface SimSnapshot {
  readonly board: BoardSnapshot;
  readonly sleep: SleepSnapshot;
  readonly nowMs: number;
  readonly clock: ClockState;
  readonly pins: readonly PinSnapshot[];
  readonly displays: readonly DisplaySnapshot[];
  readonly neopixels: readonly NeoPixelSnapshot[];
  readonly sensors: readonly SensorSnapshot[];
  readonly peripherals: readonly PeripheralSnapshot[];
  readonly uarts: readonly UartSnapshot[];
  readonly logs: readonly UartLogLine[];
  /** Radios are absent on boards without them. */
  readonly wifi?: WifiSnapshot;
  readonly ble?: BleSnapshot;
  /** Absent until the app has started its HTTP server. */
  readonly httpServer?: HttpServerSnapshot;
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
  readonly api: SimApi;
  /** Absolute path of `web`. */
  readonly webDir: string;
}

/** `api` of the config. */
export interface SimApi {
  /** Absolute path of `api.path`. */
  readonly routesDir: string;
  readonly prefix: string;
}

export interface SimProjectOptions {
  /** Defaults to the working directory. */
  readonly projectRoot?: string;
  /** Defaults to `board` of `panio.config.ts` or `panio.config.json`. */
  readonly board?: BoardId;
  /** Relative to `projectRoot`. Defaults to `entry` of the config, then to `src/main.ts`. */
  readonly entry?: string;
}

export interface SimulatorOptions extends SimProjectOptions {
  /** Defaults to `"realtime"`. */
  readonly clock?: ClockMode;
  /** Attach virtual displays and sensors when the app first talks to them. Defaults to `true`. */
  readonly autoDevices?: boolean;
  /**
   * Restart the app when its sources or the config change, and bundle the pages again when theirs
   * do, which needs no restart. Defaults to `false`.
   */
  readonly watch?: boolean;
  /** Add a script to pages that loads them again after a change. Defaults to `false`. */
  readonly liveReload?: boolean;
  /**
   * Port of the host for the HTTP server of the app; 0 picks a free one. Defaults to the port that
   * the app asks for or, in place of one below 1024, to 8080 or a free one.
   */
  readonly httpPort?: number;
  /** Like `Simulator.subscribe`, but also gets what the app does while it is loaded. */
  readonly onMessage?: SimulatorListener;
}

export interface WorkbenchOptions extends SimulatorOptions {
  /** Defaults to 7264; 0 picks a free one. */
  readonly port?: number;
}

export type BoardInfo = Pick<
  BoardSpec,
  "id" | "name" | "mcu" | "hal" | "cores" | "sramBytes" | "flashBytes" | "wireless"
> & {
  readonly ledPinId: number | null;
  readonly adcPinIds: readonly number[];
  readonly pinAliases: Readonly<Record<string, number>>;
};
