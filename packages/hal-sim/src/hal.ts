import type { Hal } from "@0xp/panio/hal";

import type { BoardManifest } from "#boards";

import { VirtualBle } from "./ble.ts";
import { I2cBuses, SpiBuses, UartPorts } from "./buses.ts";
import { VirtualClock } from "./clock.ts";
import { EventStream } from "./event-stream.ts";
import { PinHal } from "./gpio.ts";
import { VirtualHttpServer } from "./http-server.ts";
import { NeoPixelStrips } from "./neopixels.ts";
import { PinBank } from "./pins.ts";
import type { HttpHost, SimOptions } from "./types.ts";
import { VirtualUdp } from "./udp.ts";
import { VirtualWifi } from "./wifi.ts";

interface Radios {
  readonly wifi: VirtualWifi | undefined;
  readonly udp: VirtualUdp | undefined;
  readonly ble: VirtualBle | undefined;
  readonly httpServer: VirtualHttpServer | undefined;
}

function createRadios(
  { hal, wireless }: BoardManifest,
  events: EventStream,
  clock: VirtualClock,
  options: SimOptions,
): Radios {
  const { emit } = events;
  const { nowMs } = clock.hal;
  const schedule: HttpHost["schedule"] = (delayUs, fire) => clock.schedule(delayUs, fire);
  const wifi = wireless.includes("wifi")
    ? new VirtualWifi(emit, nowMs, options.wifi, hal !== "rp2")
    : undefined;
  const isOnline = (): boolean =>
    wifi !== undefined && (wifi.hal.isConnected() || wifi.hal.isApActive());
  const httpServer =
    wifi && new VirtualHttpServer({ emit, nowMs, schedule, isOnline }, options.http);
  events.subscribe(({ type }) => {
    if (type === "wifi_state" && !isOnline()) {
      httpServer?.cut();
    }
  });
  return {
    wifi,
    udp: wifi && new VirtualUdp(wifi.hal, clock),
    ble: wireless.includes("ble") ? new VirtualBle(emit) : undefined,
    httpServer,
  };
}

/** Virtual hardware of one board: `hal` is the app's side of it, the rest is the outside world's. */
export class VirtualHardware {
  readonly manifest: BoardManifest;
  readonly clock: VirtualClock;
  readonly events: EventStream;
  readonly pins: PinBank;
  readonly strips: NeoPixelStrips;
  readonly i2c: I2cBuses;
  readonly spi: SpiBuses;
  readonly uart: UartPorts;
  readonly radios: Radios;
  readonly hal: Hal;

  constructor(manifest: BoardManifest, options: SimOptions) {
    const { clock = "stepped", speed = 1 } = options;
    this.manifest = manifest;
    this.clock = new VirtualClock({ mode: clock, speed });
    this.events = new EventStream(this.clock.hal.nowMs);
    const { emit } = this.events;
    this.pins = new PinBank(manifest, emit);
    this.strips = new NeoPixelStrips(this.pins, emit);
    this.i2c = new I2cBuses(manifest, this.pins, emit, options, this.clock);
    this.spi = new SpiBuses(manifest, this.pins, emit, options, this.clock);
    this.uart = new UartPorts(manifest, this.pins, emit, this.clock.hal.nowMs);
    this.radios = createRadios(manifest, this.events, this.clock, options);
    this.hal = this.#createHal();
  }

  async dispose(): Promise<void> {
    const portFreed = this.radios.httpServer?.dispose();
    this.radios.udp?.dispose();
    this.clock.dispose();
    this.uart.dispose();
    this.events.dispose();
    await portFreed;
  }

  #createHal(): Hal {
    const { gpio, pwm, adc, neopixel } = new PinHal(
      this.manifest,
      this.pins,
      this.strips,
      this.events.emit,
    );
    const { clock, i2c, spi, uart } = this;
    const { wifi, udp, ble, httpServer } = this.radios;
    return {
      persist: { values: new Map() },
      clock: clock.hal,
      gpio,
      pwm,
      adc,
      i2c: i2c.hal,
      spi: spi.hal,
      uart: uart.hal,
      neopixel,
      ...(wifi && { wifi: wifi.hal }),
      ...(udp && { udp }),
      ...(ble && { ble: ble.hal }),
      ...(httpServer && { httpServer: httpServer.hal }),
    };
  }
}
