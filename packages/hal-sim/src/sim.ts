import {
  type BleValue,
  type BoardId,
  type HttpMethod,
  type WakeReason,
  asU16,
} from "@0xp/panio/hal";

import { getBoard, getPinById } from "#boards";

import type { VirtualBle } from "./ble.ts";
import { createBoard, createPeripherals, powerDown } from "./board.ts";
import { VirtualADS1115 } from "./devices/ads1115.ts";
import { VirtualAS5600 } from "./devices/as5600.ts";
import { VirtualDS3231 } from "./devices/ds3231.ts";
import { VirtualHX711 } from "./devices/hx711.ts";
import { VirtualINA219 } from "./devices/ina219.ts";
import { VirtualINA226 } from "./devices/ina226.ts";
import { VirtualINA3221 } from "./devices/ina3221.ts";
import { VirtualLD2410C } from "./devices/ld2410c.ts";
import { VirtualMPU6050 } from "./devices/mpu6050.ts";
import { VirtualMT6701 } from "./devices/mt6701.ts";
import { VirtualHardware } from "./hal.ts";
import { VirtualSleep } from "./sleep.ts";
import type {
  BleCharRef,
  BoardPeripherals,
  CoresOf,
  MagnetStatus,
  MotionReading,
  RtcTime,
  PowerReading,
  PinPulse,
  PinRef,
  RadioRefs,
  RadiosOf,
  SimBoard,
  SimListener,
  SimOptions,
  SimPin,
  SimSnapshot,
  VirtualI2cDevice,
  VirtualSpiDevice,
  WifiReply,
  WifiSetup,
  WiredChip,
} from "./types.ts";
import type { UdpSent, VirtualUdp } from "./udp.ts";
import type { VirtualWifi } from "./wifi.ts";
import { WiredChips } from "./wired-chips.ts";

export interface Simulation<Cores extends 1 | 2 = 1 | 2, Radios extends RadioRefs = RadioRefs> {
  readonly board: SimBoard<Cores> & Radios;
  readonly sim: SimController;
}

/** The world around a simulated board: its time, wiring, attached devices and observers. */
export class SimController {
  readonly #hardware: VirtualHardware;
  readonly #pins: Readonly<Record<string, SimPin>>;
  readonly #chips: WiredChips;
  readonly #sleep: VirtualSleep;
  readonly #peripherals: BoardPeripherals;

  constructor(
    hardware: VirtualHardware,
    pins: Readonly<Record<string, SimPin>>,
    sleep: VirtualSleep,
    peripherals: BoardPeripherals,
  ) {
    this.#hardware = hardware;
    this.#pins = pins;
    this.#chips = new WiredChips(hardware);
    this.#sleep = sleep;
    this.#peripherals = peripherals;
  }

  get stepper(): BoardPeripherals["stepper"] {
    return this.#peripherals.stepper;
  }

  /** This and the ones below throw `RangeError` when the board lacks them. */
  get camera(): NonNullable<BoardPeripherals["camera"]> {
    return this.#peripheral("camera");
  }

  get sd(): NonNullable<BoardPeripherals["sd"]> {
    return this.#peripheral("sd");
  }

  get pulse(): NonNullable<BoardPeripherals["pulse"]> {
    return this.#peripheral("pulse");
  }

  get audio(): NonNullable<BoardPeripherals["audio"]> {
    return this.#peripheral("audio");
  }

  /** The peripherals in range of an app that is a BLE central. */
  get bleCentral(): NonNullable<BoardPeripherals["bleCentral"]> {
    return this.#peripheral("bleCentral");
  }

  wake(reason: WakeReason = "reset"): void {
    this.#sleep.wake(reason);
  }

  /** Throws `RangeError` when the board has no pin or alias called `name`. */
  pin(name: string): SimPin {
    const pin = Object.hasOwn(this.#pins, name) ? this.#pins[name] : undefined;
    if (pin === undefined) {
      throw new RangeError(`${this.#hardware.manifest.id} has no pin ${name}`);
    }
    return pin;
  }

  /** Streams every later change; `snapshot` has the state so far. */
  subscribe(listener: SimListener): () => void {
    return this.#hardware.events.subscribe(listener);
  }

  snapshot(): SimSnapshot {
    const { manifest, clock, pins, strips, i2c, spi, uart } = this.#hardware;
    const { wifi, ble, httpServer } = this.#hardware.radios;
    const http = httpServer?.snapshot();
    const { id, name, mcu, hal, cores } = manifest;
    return {
      board: { id, name, mcu, hal, cores },
      sleep: this.#sleep.snapshot(),
      nowMs: clock.hal.nowMs(),
      clock: clock.state(),
      pins: pins.snapshot(),
      displays: [...i2c.devices.displays(), ...spi.devices.displays()],
      neopixels: strips.snapshot(),
      sensors: [...i2c.devices.sensors(), ...spi.devices.sensors()],
      peripherals: i2c.devices.peripherals(),
      uarts: uart.snapshot(),
      logs: uart.lines(),
      ...(wifi && { wifi: wifi.snapshot() }),
      ...(ble && { ble: ble.snapshot() }),
      ...(http && { httpServer: http }),
    };
  }

  attachI2c(busId: number, device: VirtualI2cDevice): void {
    this.#hardware.i2c.attach(busId, device);
  }

  /** Without `csPinId` the device gets all traffic that no other device's CS pin selects. */
  attachSpi(busId: number, device: VirtualSpiDevice, csPinId?: number): void {
    this.#hardware.spi.attach(busId, device, csPinId);
  }

  /** Replaces the chip that drives `doutPin`. Several chips can share an SCK pin. */
  attachHx711(
    doutPin: PinRef,
    sckPin: PinRef,
    device = new VirtualHX711(),
  ): WiredChip<VirtualHX711> {
    return this.#chips.attachHx711(this.#pinId(doutPin), this.#pinId(sckPin), device);
  }

  /** Replaces the sensor on the UART. Its frames wait there for the app like `injectUartRx`. */
  attachLd2410c(busId: number, device = new VirtualLD2410C()): WiredChip<VirtualLD2410C> {
    return this.#chips.attachLd2410c(busId, device);
  }

  /** Drives a pin from outside. The app sees it while the pin is an input. */
  setPin(pin: PinRef, high: boolean): void {
    this.#hardware.pins.update(this.#pinId(pin), { external: high, pulse: undefined });
  }

  /** Lets go of a pin, which then follows its pull resistor. */
  releasePin(pin: PinRef): void {
    this.#hardware.pins.update(this.#pinId(pin), { external: undefined, pulse: undefined });
  }

  /** Drives a pin for `durationMs`, then puts it back to what it was. A new pulse replaces it. */
  pulsePin(pin: PinRef, high: boolean, durationMs: number): void {
    const { pins, clock } = this.#hardware;
    const id = this.#pinId(pin);
    const pulse: PinPulse = { high };
    pins.update(id, { pulse });
    clock.schedule(durationMs * 1000, () => {
      if (pins.state(id).pulse === pulse) {
        pins.update(id, { pulse: undefined });
      }
    });
  }

  /** `value` is 0..65535 whatever the resolution of the board's ADC. */
  setAdc(pin: PinRef, value: number): void {
    const { manifest, pins, events } = this.#hardware;
    const id = this.#pinId(pin);
    if (getPinById(manifest, id)?.capabilities.includes("adc") !== true) {
      throw new RangeError(`${pins.name(id)} of ${manifest.id} is not an ADC pin`);
    }
    const adcValue = asU16(value);
    pins.update(id, { adcValue });
    events.emit({ type: "adc_change", pinId: id, pinName: pins.name(id), value: adcValue });
  }

  setMpu6050(deviceId: string, change: Partial<MotionReading>): void {
    this.#device(deviceId, VirtualMPU6050).setReading(change);
  }

  setDs3231(deviceId: string, time: RtcTime, timeLost = false): void {
    this.#device(deviceId, VirtualDS3231).setTime(time, timeLost);
  }

  setIna219(deviceId: string, { busVolts, currentAmps }: PowerReading): void {
    this.#device(deviceId, VirtualINA219).setPower(busVolts, currentAmps);
  }

  setIna226(deviceId: string, { busVolts, currentAmps }: PowerReading): void {
    this.#device(deviceId, VirtualINA226).setPower(busVolts, currentAmps);
  }

  /** `channel` is 1, 2 or 3. Values left out stay as they are. */
  setIna3221(deviceId: string, channel: number, change: Partial<PowerReading>): void {
    this.#device(deviceId, VirtualINA3221).setChannel(channel, change);
  }

  setMt6701(deviceId: string, degrees: number): void {
    this.#device(deviceId, VirtualMT6701).setAngleDegrees(degrees);
  }

  /** Magnet flags left out stay as they are. */
  setAs5600(deviceId: string, degrees: number, magnet?: Partial<MagnetStatus>): void {
    this.#device(deviceId, VirtualAS5600).setReading(degrees, magnet);
  }

  setAds1115(deviceId: string, channel: number, volts: number): void {
    this.#device(deviceId, VirtualADS1115).setChannelVoltage(channel, volts);
  }

  injectUartRx(busId: number, bytes: Uint8Array): void {
    this.#hardware.uart.inject(busId, bytes);
  }

  injectUdp(
    port: number,
    fromIp: string,
    fromPort: number,
    bytes: readonly number[] | Uint8Array,
  ): void {
    this.#udp().inject(port, fromIp, fromPort, bytes);
  }

  get udpSent(): readonly UdpSent[] {
    return this.#udp().sent;
  }

  /** Changes what later `connect`s and requests of the app get. A `joinError` drops no link. */
  configureWifi(change: Partial<WifiSetup>): void {
    this.#wifi().configure(change);
  }

  /**
   * Answers requests whose URL starts with `url`. The longest match wins; without any, requests
   * fail with `dns_failed` unless `allowRealFetch` is set.
   */
  setWifiRoute(method: HttpMethod, url: string, reply: WifiReply): void {
    this.#wifi().setRoute({ method, url, reply });
  }

  /** The link stays down until the app joins again. */
  dropWifi(): void {
    this.#wifi().drop();
  }

  /** The access point stays down until the app starts it again. */
  async stopWifiAp(): Promise<void> {
    await this.#wifi().hal.stopAp();
  }

  /** Connects a central. Throws unless the app is advertising. */
  bleConnect(): void {
    this.#ble().connect();
  }

  /** The app advertises again unless it has stopped advertising. */
  bleDisconnect(): void {
    this.#ble().disconnect();
  }

  /** The central writes a characteristic. Numbers and text are cut to what its type holds. */
  bleWrite(char: BleCharRef, value: BleValue): void {
    this.#ble().write(char, value);
  }

  /** Resolves once everything due within `durationMs` has run. */
  async advance(durationMs: number): Promise<void> {
    await this.advanceUs(durationMs * 1000);
  }

  async advanceUs(durationUs: number): Promise<void> {
    await this.#hardware.clock.advanceUs(durationUs);
  }

  pause(): void {
    this.#hardware.clock.pause();
    this.reportClock();
  }

  resume(): void {
    this.#hardware.clock.resume();
    this.reportClock();
  }

  setSpeed(multiplier: number): void {
    this.#hardware.clock.setSpeed(multiplier);
    this.reportClock();
  }

  /** Emits `clock_state`. `advance` does not, so call this to show observers the time it reached. */
  reportClock(): void {
    const { clock, events } = this.#hardware;
    events.emit({ type: "clock_state", ...clock.state() });
  }

  /**
   * Stops time, events and the HTTP server for good. Pending `sleep`s and UART reads of the app
   * never settle. Resolves once the port of the HTTP server is free.
   */
  async dispose(): Promise<void> {
    this.#sleep.dispose();
    this.#chips.dispose();
    await this.#hardware.dispose();
  }

  #peripheral<Name extends keyof BoardPeripherals>(
    name: Name,
  ): NonNullable<BoardPeripherals[Name]> {
    const peripheral = this.#peripherals[name];
    if (peripheral === undefined) {
      throw new RangeError(`${this.#hardware.manifest.id} has no ${name}`);
    }
    return peripheral;
  }

  #device<T extends VirtualI2cDevice>(id: string, model: new () => T): T {
    const device = this.#hardware.i2c.devices.get(id);
    if (!(device instanceof model)) {
      throw new RangeError(`no ${model.name} is attached as ${id}`);
    }
    return device;
  }

  #wifi(): VirtualWifi {
    const { manifest, radios } = this.#hardware;
    if (radios.wifi === undefined) {
      throw new RangeError(`${manifest.id} has no Wi-Fi`);
    }
    return radios.wifi;
  }

  #ble(): VirtualBle {
    const { manifest, radios } = this.#hardware;
    if (radios.ble === undefined) {
      throw new RangeError(`${manifest.id} has no BLE`);
    }
    return radios.ble;
  }

  #udp(): VirtualUdp {
    const { manifest, radios } = this.#hardware;
    if (radios.udp === undefined) {
      throw new RangeError(`${manifest.id} has no Wi-Fi`);
    }
    return radios.udp;
  }

  #pinId(pin: PinRef): number {
    return typeof pin === "string" ? this.pin(pin).id : pin.id;
  }
}

export function createSimBoard<Id extends BoardId>(
  boardId: Id,
  options?: SimOptions,
): Simulation<CoresOf<Id>, RadiosOf<Id>>;
export function createSimBoard(boardId: BoardId, options: SimOptions = {}): Simulation {
  const hardware = new VirtualHardware(getBoard(boardId), options);
  const sleep = new VirtualSleep(hardware, () => powerDown(hardware, peripherals));
  const peripherals = createPeripherals(hardware, sleep.clock);
  const board = createBoard(hardware, sleep, peripherals);
  return { board, sim: new SimController(hardware, board.pins, sleep, peripherals) };
}
