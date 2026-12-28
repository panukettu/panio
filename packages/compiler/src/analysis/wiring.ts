import type { PinDefinition } from "@0xp/panio/hal";
import type { Node } from "typescript/ast";

import type {
  Analysis,
  BusRef,
  I2cSettings,
  PanelPins,
  PinClaim,
  PinRole,
  SpiPins,
} from "../types.ts";
import { type DeviceContext, argument, hzOption, intOption, option } from "./options.ts";
import { resolveRef } from "./refs.ts";

export function pinAt(analysis: Analysis, node: Node | undefined): PinDefinition | undefined {
  const ref = node && resolveRef(analysis, node);
  if (node !== undefined && ref?.kind !== "pin") {
    const message = "pins must be written as `board.pins.<name>` so they can be checked";
    analysis.reporter.error(node, "NOT_CONSTANT", message);
  }
  return ref?.kind === "pin" ? ref.pin : undefined;
}

export function busAt(context: DeviceContext): BusRef | undefined {
  const node = argument(context, 0);
  const ref = node && resolveRef(context.analysis, node);
  if (node !== undefined && ref?.kind !== "bus") {
    const message = "the bus must be written as `board.<bus>`, e.g. `board.i2c0`";
    context.analysis.reporter.error(node, "NOT_CONSTANT", message);
  }
  return ref?.kind === "bus" ? ref : undefined;
}

export function claim(
  context: DeviceContext,
  node: Node | undefined,
  role: PinRole,
  bus?: BusRef,
): PinClaim | undefined {
  const pin = pinAt(context.analysis, node);
  return node && pin && { pin, role, node, ...(bus && { bus }) };
}

/** The id of an optional pin; empty when it is not wired. */
export function wired(
  key: keyof PanelPins,
  pin: PinClaim | undefined,
): Readonly<Record<string, number>> {
  return pin === undefined ? {} : { [key]: pin.pin.id };
}

interface I2cWiring {
  readonly i2c: I2cSettings;
  readonly pins: readonly PinClaim[];
}

export function i2cWiring(
  context: DeviceContext,
  defaultAddress: number,
  frequencyHz = hzOption(context, "frequency", 400_000),
): I2cWiring | undefined {
  const bus = busAt(context);
  const sda = claim(context, option(context, "sda"), "i2c_sda", bus);
  const scl = claim(context, option(context, "scl"), "i2c_scl", bus);
  if (!bus || !sda || !scl) {
    return undefined;
  }
  const i2c = {
    bus,
    sda: sda.pin.id,
    scl: scl.pin.id,
    address: intOption(context, { key: "address", fallback: defaultAddress, min: 0, max: 0x7f }),
    frequencyHz,
  };
  return { i2c, pins: [sda, scl] };
}

interface SpiWiring {
  readonly bus: BusRef;
  readonly wiring: SpiPins;
  readonly pins: readonly PinClaim[];
}

/** Every HAL drives `cs` as a GPIO, so only a pin typed as `spi_cs` has to belong to the bus. */
export function spiWiring(
  context: DeviceContext,
  csRole: "spi_cs" | "output",
): SpiWiring | undefined {
  const bus = busAt(context);
  const sck = claim(context, option(context, "sck"), "spi_sck", bus);
  const mosi = claim(context, option(context, "mosi"), "spi_mosi", bus);
  const miso = claim(context, option(context, "miso"), "spi_miso", bus);
  const cs = claim(context, option(context, "cs"), csRole, csRole === "spi_cs" ? bus : undefined);
  if (!bus || !sck || !mosi) {
    return undefined;
  }
  const wiring = { sck: sck.pin.id, mosi: mosi.pin.id, ...wired("miso", miso), ...wired("cs", cs) };
  return { bus, wiring, pins: [sck, mosi, miso, cs].filter((pin) => pin !== undefined) };
}
