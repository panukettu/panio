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

/** Chips on no I2C or SPI bus. The pin or UART that a chip drives has room for one. */
export class WiredChips {
  readonly #hardware: VirtualHardware;
  /** By what the chip drives. Aborted once its wires are cut. */
  readonly #links = new Map<string, AbortController>();

  constructor(hardware: VirtualHardware) {
    this.#hardware = hardware;
  }

  attachHx711(doutId: number, sckId: number, device: VirtualHX711): WiredChip<VirtualHX711> {
    const { pins } = this.#hardware;
    const isClockHigh = pins.level(sckId);
    const link = this.#link(pins.name(doutId));
    const { signal } = link;
    const drive = (high: boolean | undefined): void =>
      pins.update(doutId, { external: high, pulse: undefined });
    device.connect({
      schedule: this.#scheduler(signal),
      setDout: whileLinked(signal, drive),
    });
    const { source } = pins.edge(sckId, "both");
    signal.addEventListener(
      "abort",
      source.subscribe((high) => device.clock(high)),
    );
    device.clock(isClockHigh);
    const detach = whileLinked(signal, () => {
      link.abort();
      drive(undefined);
    });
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
