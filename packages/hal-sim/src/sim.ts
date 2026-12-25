import { getBoard, getPinById } from "@panio/boards";
import { type BoardId, asU16 } from "@panio/hal";

import { createBoard } from "./board.ts";
import { VirtualHardware } from "./hal.ts";
import type {
  CoresOf,
  PinPulse,
  PinRef,
  SimBoard,
  SimListener,
  SimOptions,
  SimPin,
  SimSnapshot,
  VirtualI2cDevice,
  VirtualSpiDevice,
} from "./types.ts";

export interface Simulation<Cores extends 1 | 2 = 1 | 2> {
  readonly board: SimBoard<Cores>;
  readonly sim: SimController;
}

/** The world around a simulated board: its time, wiring, attached devices and observers. */
export class SimController {
  readonly #hardware: VirtualHardware;
  readonly #pins: Readonly<Record<string, SimPin>>;

  constructor(hardware: VirtualHardware, pins: Readonly<Record<string, SimPin>>) {
    this.#hardware = hardware;
    this.#pins = pins;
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
    const { id, name, mcu, hal, cores } = manifest;
    return {
      board: { id, name, mcu, hal, cores },
      nowMs: clock.hal.nowMs(),
      clock: clock.state(),
      pins: pins.snapshot(),
      displays: [...i2c.devices.displays(), ...spi.devices.displays()],
      neopixels: strips.snapshot(),
      sensors: [...i2c.devices.sensors(), ...spi.devices.sensors()],
      uarts: uart.snapshot(),
      logs: uart.lines(),
    };
  }

  attachI2c(busId: number, device: VirtualI2cDevice): void {
    this.#hardware.i2c.attach(busId, device);
  }

  /** Without `csPinId` the device gets all traffic that no other device's CS pin selects. */
  attachSpi(busId: number, device: VirtualSpiDevice, csPinId?: number): void {
    this.#hardware.spi.attach(busId, device, csPinId);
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

  injectUartRx(busId: number, bytes: Uint8Array): void {
    this.#hardware.uart.inject(busId, bytes);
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

  /** Stops time and events for good. Pending `sleep`s and UART reads of the app never settle. */
  dispose(): void {
    this.#hardware.dispose();
  }

  #pinId(pin: PinRef): number {
    return typeof pin === "string" ? this.pin(pin).id : pin.id;
  }
}

export function createSimBoard<Id extends BoardId>(
  boardId: Id,
  options?: SimOptions,
): Simulation<CoresOf<Id>>;
export function createSimBoard(boardId: BoardId, options: SimOptions = {}): Simulation {
  const hardware = new VirtualHardware(getBoard(boardId), options);
  const board = createBoard(hardware.manifest, hardware.hal);
  return { board, sim: new SimController(hardware, board.pins) };
}
