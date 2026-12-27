import { getPinById } from "#boards";

import { requireBus } from "./buses.ts";
import type { VirtualHX711 } from "./devices/hx711.ts";
import type { VirtualLD2410C } from "./devices/ld2410c.ts";
import type { VirtualHardware } from "./hal.ts";
import type { DeviceHost, WiredChip } from "./types.ts";

function whileLinked<Args extends readonly unknown[]>(
  signal: AbortSignal,
  action: (...args: Args) => void,
): (...args: Args) => void {
  return (...args) => {
    if (!signal.aborted) {
      action(...args);
    }
  };
}

function requireGpio({ manifest, pins }: VirtualHardware, pinId: number): void {
  if (getPinById(manifest, pinId)?.capabilities.includes("gpio") !== true) {
    throw new RangeError(`${pins.name(pinId)} of ${manifest.id} is not a GPIO pin`);
  }
}

/** Chips on no I2C or SPI bus. The pin or UART that a chip drives has room for one. */
export class WiredChips {
  readonly #hardware: VirtualHardware;
  /** By what the chip drives. Aborted once its wires are cut. */
  readonly #links = new Map<string, AbortController>();
  readonly #detachments = new WeakMap<VirtualHX711, () => void>();

  constructor(hardware: VirtualHardware) {
    this.#hardware = hardware;
  }

  /** A chip that is still wired to another DOUT lets go of it. */
  attachHx711(doutId: number, sckId: number, device: VirtualHX711): WiredChip<VirtualHX711> {
    const { pins } = this.#hardware;
    requireGpio(this.#hardware, doutId);
    requireGpio(this.#hardware, sckId);
    if (doutId === sckId) {
      throw new RangeError(`DOUT and SCK are both ${pins.name(doutId)}`);
    }
    const link = this.#link(pins.name(doutId));
    const detach = whileLinked(link.signal, () => {
      link.abort();
      this.#drive(doutId, undefined);
    });
    this.#detachments.get(device)?.();
    this.#detachments.set(device, detach);
    this.#connectHx711(doutId, sckId, device, link.signal);
    return { device, detach };
  }

  attachLd2410c(busId: number, device: VirtualLD2410C): WiredChip<VirtualLD2410C> {
    const { manifest, uart } = this.#hardware;
    requireBus(manifest, "uart", busId);
    const link = this.#link(`uart${busId}`);
    device.connect({
      schedule: this.#scheduler(link.signal),
      send: whileLinked(link.signal, (bytes) => uart.inject(busId, bytes)),
    });
    return { device, detach: () => link.abort() };
  }

  /** Leaves the pins as they are. */
  dispose(): void {
    for (const link of this.#links.values()) {
      link.abort();
    }
  }

  #connectHx711(doutId: number, sckId: number, device: VirtualHX711, signal: AbortSignal): void {
    const { pins } = this.#hardware;
    const isClockHigh = pins.level(sckId);
    device.connect({
      schedule: this.#scheduler(signal),
      setDout: whileLinked(signal, (high) => this.#drive(doutId, high)),
    });
    const { source } = pins.edge(sckId, "both");
    signal.addEventListener(
      "abort",
      source.subscribe((high) => device.clock(high)),
    );
    device.clock(isClockHigh);
  }

  #drive(pinId: number, high: boolean | undefined): void {
    this.#hardware.pins.update(pinId, { external: high, pulse: undefined });
  }

  #link(key: string): AbortController {
    this.#links.get(key)?.abort();
    const link = new AbortController();
    this.#links.set(key, link);
    return link;
  }

  /** A chip that repeats an alarm stops with its link. */
  #scheduler(signal: AbortSignal): DeviceHost["schedule"] {
    return (delayUs, fire) => this.#hardware.clock.schedule(delayUs, whileLinked(signal, fire));
  }
}
