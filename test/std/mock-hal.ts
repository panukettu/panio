import {
  type BleConfig,
  type BleError,
  type BleHal,
  type BleRef,
  type BleValue,
  type BleWriteEvent,
  type BoardHandle,
  type Duration,
  type EventEmitter,
  type GpioEdge,
  type GpioMode,
  type GpioPull,
  type Hal,
  type HttpRequest,
  type HttpResponse,
  type HttpServerConfig,
  type HttpServerError,
  type HttpServerHal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type NeoPixelOrder,
  type Pin,
  type Result,
  type SpiBusRef,
  type SpiConfig,
  type SpiError,
  type WifiAccessPoint,
  type WifiConnection,
  type WifiError,
  type WifiHal,
  type WifiRef,
  type bool,
  createBleRef,
  createEventSource,
  createPin,
  createWifiRef,
  err,
  asU8,
  ok,
} from "@0xp/panio/hal";

interface Alarm {
  readonly atUs: number;
  readonly resolve: () => void;
}

interface EdgeListener {
  readonly pinId: number;
  readonly edge: GpioEdge;
  readonly emitter: EventEmitter<bool>;
}

interface I2cWrite {
  readonly address: number;
  readonly data: number[];
}

interface SpiWrite {
  readonly data: number[];
  /** GPIO levels at the time of the write, by pin id. */
  readonly levels: ReadonlyMap<number, bool>;
}

interface NeoPixelWrite {
  readonly pinId: number;
  readonly pixels: number[];
  readonly order: NeoPixelOrder;
}

interface WifiJoin {
  readonly ssid: string;
  readonly password: string;
}

interface WifiApStart extends WifiJoin {
  readonly channel: number;
}

interface BleNotification {
  readonly id: number;
  readonly value: BleValue;
}

type GpioPin = Pin<number, "gpio">;

const U32_RANGE = 2 ** 32;

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

class MockWifi {
  readonly joins: WifiJoin[] = [];
  readonly requests: HttpRequest[] = [];
  readonly apStarts: WifiApStart[] = [];
  fault: WifiError | undefined;
  reply: HttpResponse = { status: 200, body: "ok", length: 2 };
  readonly hal: WifiHal;
  readonly #connected = createEventSource("mock.wifi.connected");
  readonly #disconnected = createEventSource("mock.wifi.disconnected");
  #online = false;
  #ap: WifiAccessPoint | undefined;

  constructor() {
    this.hal = {
      connect: async (ssid, password) => this.#connect({ ssid, password }),
      disconnect: async () => this.setLink(false),
      isConnected: () => this.#online,
      rssi: () => (this.#online ? -50 : 0),
      ip: () => (this.#online ? "192.168.4.2" : "0.0.0.0"),
      http: async (request) => this.#http(request),
      startAp: async (ssid, password = "", channel = 1) =>
        this.#startAp({ ssid, password, channel }),
      stopAp: async () => {
        this.#ap = undefined;
      },
      isApActive: () => this.#ap !== undefined,
      apIp: () => this.#ap?.ip ?? "0.0.0.0",
      connected: this.#connected.source,
      disconnected: this.#disconnected.source,
    };
  }

  async setLink(online: bool): Promise<void> {
    if (this.#online !== online) {
      this.#online = online;
      await (online ? this.#connected : this.#disconnected).emit();
    }
  }

  async #connect(join: WifiJoin): Promise<Result<WifiConnection, WifiError>> {
    this.joins.push(join);
    if (this.fault !== undefined) {
      return err(this.fault);
    }
    await this.setLink(true);
    return ok({ ip: this.hal.ip(), rssi: this.hal.rssi() });
  }

  #startAp(start: WifiApStart): Result<WifiAccessPoint, WifiError> {
    this.apStarts.push(start);
    if (this.fault !== undefined) {
      return err(this.fault);
    }
    this.#ap = { ssid: start.ssid, ip: "192.168.4.1", channel: asU8(start.channel) };
    return ok(this.#ap);
  }

  #http(request: HttpRequest): Result<HttpResponse, WifiError> {
    this.requests.push(request);
    if (this.fault !== undefined) {
      return err(this.fault);
    }
    return this.reply.length > request.maxResponseBytes ? err("buffer_overflow") : ok(this.reply);
  }
}

class MockHttpServer {
  fault: HttpServerError | undefined;
  readonly hal: HttpServerHal;
  #config: HttpServerConfig | undefined;

  constructor() {
    this.hal = {
      start: async (config) => this.#start(config),
      stop: async () => {
        this.#config = undefined;
      },
      isRunning: () => this.#config !== undefined,
      port: () => this.#config?.port ?? 0,
    };
  }

  get config(): HttpServerConfig | undefined {
    return this.#config;
  }

  #start(config: HttpServerConfig): Result<void, HttpServerError> {
    if (this.fault !== undefined) {
      return err(this.fault);
    }
    if (this.#config !== undefined) {
      return err("already_running");
    }
    this.#config = config;
    return ok(undefined);
  }
}

class MockBle {
  readonly configs: BleConfig[] = [];
  readonly notifications: BleNotification[] = [];
  advertising = false;
  fault: BleError | undefined;
  readonly hal: BleHal;
  readonly #values = new Map<number, BleValue>();
  readonly #connected = createEventSource("mock.ble.connected");
  readonly #disconnected = createEventSource("mock.ble.disconnected");
  readonly #charWrite = createEventSource<BleWriteEvent>("mock.ble.charWrite");
  #linked = false;

  constructor() {
    this.hal = {
      configure: (config) => {
        this.configs.push(config);
      },
      startAdvertising: async () => this.#startAdvertising(),
      stopAdvertising: () => {
        this.advertising = false;
      },
      isConnected: () => this.#linked,
      setCharValue: (id, value, notify) => {
        this.#values.set(id, value);
        if (notify && this.#linked) {
          this.notifications.push({ id, value });
        }
      },
      getCharValue: (id) => this.#values.get(id) ?? 0,
      connected: this.#connected.source,
      disconnected: this.#disconnected.source,
      charWrite: this.#charWrite.source,
    };
  }

  async setLink(linked: bool): Promise<void> {
    this.#linked = linked;
    await (linked ? this.#connected : this.#disconnected).emit();
  }

  /** The central writes a characteristic. */
  async write(id: number, value: BleValue): Promise<void> {
    this.#values.set(id, value);
    await this.#charWrite.emit({ id, value });
  }

  #startAdvertising(): Result<void, BleError> {
    if (this.fault !== undefined) {
      return err(this.fault);
    }
    this.advertising = true;
    return ok(undefined);
  }
}

export class MockHal {
  readonly logs: string[] = [];
  readonly gpioModes = new Map<number, GpioMode>();
  readonly gpioPulls = new Map<number, GpioPull>();
  readonly pwmFrequencies = new Map<number, number>();
  readonly pwmDuties = new Map<number, number>();
  readonly i2cConfigs: I2cConfig[] = [];
  readonly i2cWrites: I2cWrite[] = [];
  /** Register file served to `writeRead`, addressed by the first written byte. */
  readonly i2cRegisters = new Uint8Array(256);
  readonly spiConfigs: SpiConfig[] = [];
  readonly spiWrites: SpiWrite[] = [];
  readonly neopixelWrites: NeoPixelWrite[] = [];
  readonly wifi = new MockWifi();
  readonly ble = new MockBle();
  readonly httpServer = new MockHttpServer();
  i2cFault: I2cError | undefined;
  spiFault: SpiError | undefined;
  readonly hal: Hal;
  readonly #levels = new Map<number, bool>();
  readonly #edges: EdgeListener[] = [];
  #alarms: Alarm[] = [];
  #nowUs: number;
  #isAdvancing = false;
  readonly #settling: (() => void)[] = [];

  constructor(bootMs = 0) {
    this.#nowUs = bootMs * 1000;
    this.hal = {
      clock: {
        nowMs: () => Math.floor(this.#nowUs / 1000) % U32_RANGE,
        nowUs: () => this.#nowUs % U32_RANGE,
        sleep: async (duration) => this.#sleep(duration),
        settled: async () => this.#settled(),
      },
      gpio: {
        configure: (pin, mode, pull) => this.#configureGpio(pin, mode, pull),
        read: (pin) => this.level(pin),
        write: (pin, high) => {
          this.#levels.set(pin.id, high);
        },
        edge: (pin, edge) => this.#listen(pin, edge),
      },
      pwm: {
        configure: (pin, frequency) => {
          this.pwmFrequencies.set(pin.id, frequency.hz);
        },
        setDuty: (pin, duty) => {
          this.pwmDuties.set(pin.id, duty);
        },
        stop: (pin) => {
          this.pwmFrequencies.delete(pin.id);
          this.pwmDuties.delete(pin.id);
        },
        setDutyU16: (pin, duty) => {
          this.pwmDuties.set(pin.id, duty / 0xffff);
        },
      },
      adc: { read: async () => 0 },
      i2c: {
        configure: (_bus, config) => {
          this.i2cConfigs.push(config);
        },
        write: async (_bus, address, data) => this.#i2cWrite(address, data),
        read: async () => ok(undefined),
        writeRead: async (_bus, _address, data, into) => this.#i2cReadRegisters(data, into),
      },
      spi: {
        configure: (_bus, config) => {
          this.spiConfigs.push(config);
        },
        write: async (_bus, data) => this.#spiWrite(data),
        transfer: async () => ok(undefined),
      },
      uart: {
        configure: () => {},
        write: async () => {},
        read: async () => ok(0),
        log: (message) => {
          this.logs.push(message);
        },
      },
      neopixel: {
        write: async (pin, pixels, order) => {
          this.neopixelWrites.push({ pinId: pin.id, pixels: [...pixels], order });
        },
      },
      wifi: this.wifi.hal,
      ble: this.ble.hal,
      httpServer: this.httpServer.hal,
    };
  }

  level(pin: GpioPin): bool {
    return this.#levels.get(pin.id) ?? false;
  }

  /** Changes an input level and fires the matching edge listeners. */
  async drive(pin: GpioPin, high: bool): Promise<void> {
    if (this.level(pin) === high) {
      return;
    }
    this.#levels.set(pin.id, high);
    const listeners = this.#edges.filter(
      ({ pinId, edge }) => pinId === pin.id && (edge === "both" || (edge === "rise") === high),
    );
    await Promise.all(listeners.map(async ({ emitter }) => emitter.emit(high)));
  }

  /** Moves virtual time forward, letting all work due at each instant run before the next one. */
  async advance(durationMs: number): Promise<void> {
    const targetUs = this.#nowUs + durationMs * 1000;
    this.#isAdvancing = true;
    try {
      await this.#settleAll();
      for (let alarm = this.#takeDue(targetUs); alarm; alarm = this.#takeDue(targetUs)) {
        this.#nowUs = Math.max(this.#nowUs, alarm.atUs);
        alarm.resolve();
        await this.#settleAll();
      }
      this.#nowUs = targetUs;
    } finally {
      this.#isAdvancing = false;
    }
  }

  async #settled(): Promise<void> {
    if (!this.#isAdvancing) {
      await settle();
      return;
    }
    await new Promise<void>((resolve) => {
      this.#settling.push(resolve);
    });
  }

  /** All alarms of one instant come before those who wait for it to settle. */
  async #settleAll(): Promise<void> {
    await settle();
    while (this.#settling.length > 0 && !this.#alarms.some(({ atUs }) => atUs <= this.#nowUs)) {
      for (const resolve of this.#settling.splice(0)) {
        resolve();
      }
      await settle();
    }
  }

  #takeDue(targetUs: number): Alarm | undefined {
    const [next] = this.#alarms.toSorted((a, b) => a.atUs - b.atUs);
    if (next === undefined || next.atUs > targetUs) {
      return undefined;
    }
    this.#alarms = this.#alarms.filter((alarm) => alarm !== next);
    return next;
  }

  async #sleep(duration: Duration): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#alarms.push({ atUs: this.#nowUs + duration.us, resolve });
    });
  }

  #configureGpio(pin: GpioPin, mode: GpioMode, pull: GpioPull = "none"): void {
    this.gpioModes.set(pin.id, mode);
    this.gpioPulls.set(pin.id, pull);
    if (mode === "input" && !this.#levels.has(pin.id)) {
      this.#levels.set(pin.id, pull === "up");
    }
  }

  #listen(pin: GpioPin, edge: GpioEdge): EventEmitter<bool>["source"] {
    const emitter = createEventSource<bool>(`${pin.name}.${edge}`);
    this.#edges.push({ pinId: pin.id, edge, emitter });
    return emitter.source;
  }

  #i2cWrite(address: number, data: Uint8Array): Result<void, I2cError> {
    if (this.i2cFault !== undefined) {
      return err(this.i2cFault);
    }
    this.i2cWrites.push({ address, data: [...data] });
    return ok(undefined);
  }

  #i2cReadRegisters(data: Uint8Array, into: Uint8Array): Result<void, I2cError> {
    if (this.i2cFault !== undefined) {
      return err(this.i2cFault);
    }
    const first = data[0] ?? 0;
    into.set(this.i2cRegisters.subarray(first, first + into.length));
    return ok(undefined);
  }

  #spiWrite(data: Uint8Array): Result<void, SpiError> {
    if (this.spiFault !== undefined) {
      return err(this.spiFault);
    }
    this.spiWrites.push({ data: [...data], levels: new Map(this.#levels) });
    return ok(undefined);
  }
}

const i2c0: I2cBusRef<0> = { __kind: "i2c", id: 0 };
const spi0: SpiBusRef<0> = { __kind: "spi", id: 0 };

const pins = {
  GP2: createPin(2, "GP2", ["gpio", "spi_sck"]),
  GP3: createPin(3, "GP3", ["gpio", "spi_mosi"]),
  GP4: createPin(4, "GP4", ["gpio", "pwm", "i2c_sda"]),
  GP5: createPin(5, "GP5", ["gpio", "pwm", "i2c_scl", "spi_cs"]),
  GP6: createPin(6, "GP6", ["gpio"]),
  GP7: createPin(7, "GP7", ["gpio"]),
  GP8: createPin(8, "GP8", ["gpio"]),
  GP15: createPin(15, "GP15", ["gpio", "pwm"]),
  GP16: createPin(16, "GP16", ["gpio", "neopixel"]),
  LED: createPin(25, "LED", ["gpio", "pwm", "led"]),
  D13: createPin(13, "D13", ["gpio", "led"]),
};

interface MockBoard<Cores extends 1 | 2> extends BoardHandle<Cores> {
  readonly i2c0: I2cBusRef<0>;
  readonly spi0: SpiBusRef<0>;
  readonly wifi: WifiRef;
  readonly ble: BleRef;
  readonly pins: typeof pins;
}

export function createBoard<Cores extends 1 | 2>(hal: Hal, cores: Cores): MockBoard<Cores> {
  return {
    id: "pico",
    cores,
    hal,
    i2c0,
    spi0,
    wifi: createWifiRef(),
    ble: createBleRef(),
    pins,
  };
}
