import type { NeoPixelOrder, PinDefinition } from "@0xp/panio/hal";
import type { NewExpression, Node } from "typescript/ast";

import type { Analysis, BusRef, Device, I2cSettings, PinClaim, PinRole } from "../types.ts";
import {
  type DeviceContext,
  argument,
  boolOption,
  checkedInt,
  choice,
  deviceBase,
  hzOption,
  intOption,
  literalAt,
  option,
} from "./options.ts";
import { buildBle, buildWifi } from "./radios.ts";
import { resolveRef } from "./refs.ts";

type DeviceBuilder = (context: DeviceContext) => Device | undefined;

const MAX_U16 = 0xff_ff;

function pinAt({ analysis }: DeviceContext, node: Node | undefined): PinDefinition | undefined {
  const ref = node && resolveRef(analysis, node);
  if (node !== undefined && ref?.kind !== "pin") {
    const message = "pins must be written as `board.pins.<name>` so they can be checked";
    analysis.reporter.error(node, "NOT_CONSTANT", message);
  }
  return ref?.kind === "pin" ? ref.pin : undefined;
}

function busAt(context: DeviceContext): BusRef | undefined {
  const node = argument(context, 0);
  const ref = node && resolveRef(context.analysis, node);
  if (node !== undefined && ref?.kind !== "bus") {
    const message = "the bus must be written as `board.<bus>`, e.g. `board.i2c0`";
    context.analysis.reporter.error(node, "NOT_CONSTANT", message);
  }
  return ref?.kind === "bus" ? ref : undefined;
}

function claim(
  context: DeviceContext,
  node: Node | undefined,
  role: PinRole,
  bus?: BusRef,
): PinClaim | undefined {
  const pin = pinAt(context, node);
  return node && pin && { pin, role, node, ...(bus && { bus }) };
}

function buildLed(context: DeviceContext): Device | undefined {
  const pin = claim(context, argument(context, 0), "output");
  return (
    pin && {
      ...deviceBase(context, [pin]),
      kind: "Led",
      pin: pin.pin.id,
      activeLow: boolOption(context, "activeLow", false),
      pwmHz: hzOption(context, "pwmFrequency", 1000),
    }
  );
}

function buildButton(context: DeviceContext): Device | undefined {
  const pin = claim(context, argument(context, 0), "input");
  const pull = choice(context, "pull", ["none", "up", "down"]) ?? "none";
  const limits = { min: 0, max: MAX_U16 };
  return (
    pin && {
      ...deviceBase(context, [pin]),
      kind: "Button",
      pin: pin.pin.id,
      pull,
      debounceMs: intOption(context, { ...limits, key: "debounceMs", fallback: 25 }),
      longPressMs: intOption(context, { ...limits, key: "longPressMs", fallback: 500, min: 1 }),
      activeLow: boolOption(context, "activeLow", pull === "up"),
    }
  );
}

function neoPixelOrder(context: DeviceContext): NeoPixelOrder {
  const order = choice(context, "order", ["rgb", "grb", "rgbw", "grbw"]) ?? "grb";
  if (!boolOption(context, "rgbw", false)) {
    return order;
  }
  return order.startsWith("g") ? "grbw" : "rgbw";
}

function buildNeoPixel(context: DeviceContext): Device | undefined {
  const pin = claim(context, argument(context, 0), "neopixel");
  const order = neoPixelOrder(context);
  const max = Math.floor(MAX_U16 / order.length);
  return (
    pin && {
      ...deviceBase(context, [pin]),
      kind: "NeoPixel",
      pin: pin.pin.id,
      count: checkedInt(context, argument(context, 1), { key: "count", min: 1, max }),
      order,
    }
  );
}

interface I2cWiring {
  readonly i2c: I2cSettings;
  readonly pins: readonly PinClaim[];
}

function i2cWiring(context: DeviceContext, defaultAddress: number): I2cWiring | undefined {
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
    frequencyHz: hzOption(context, "frequency", 400_000),
  };
  return { i2c, pins: [sda, scl] };
}

function buildSsd1306(context: DeviceContext): Device | undefined {
  const wiring = i2cWiring(context, 0x3c);
  return (
    wiring && {
      ...deviceBase(context, wiring.pins),
      kind: "SSD1306",
      i2c: wiring.i2c,
      width: intOption(context, { key: "width", min: 1, max: 128 }),
      height: intOption(context, { key: "height", min: 1, max: 64 }),
    }
  );
}

function buildBme280(context: DeviceContext): Device | undefined {
  const wiring = i2cWiring(context, 0x76);
  return wiring && { ...deviceBase(context, wiring.pins), kind: "BME280", i2c: wiring.i2c };
}

function wired(
  key: "cs" | "rst" | "bl",
  pin: PinClaim | undefined,
): Readonly<Record<string, number>> {
  return pin === undefined ? {} : { [key]: pin.pin.id };
}

function buildSt7789(context: DeviceContext): Device | undefined {
  const bus = busAt(context);
  const sck = claim(context, option(context, "sck"), "spi_sck", bus);
  const mosi = claim(context, option(context, "mosi"), "spi_mosi", bus);
  const dc = claim(context, option(context, "dc"), "output");
  const cs = claim(context, option(context, "cs"), "spi_cs", bus);
  const rst = claim(context, option(context, "rst"), "output");
  const bl = claim(context, option(context, "bl"), "output");
  if (!bus || !sck || !mosi || !dc) {
    return undefined;
  }
  const required = { sck: sck.pin.id, mosi: mosi.pin.id, dc: dc.pin.id };
  const wiring = { ...required, ...wired("cs", cs), ...wired("rst", rst), ...wired("bl", bl) };
  return {
    ...deviceBase(context, [sck, mosi, dc, cs, rst, bl]),
    ...panelOptions(context),
    kind: "ST7789",
    bus,
    wiring,
  };
}

function panelOptions(context: DeviceContext) {
  const offset = { min: 0, max: MAX_U16 };
  return {
    width: intOption(context, { key: "width", min: 1, max: 0x7f_ff }),
    height: intOption(context, { key: "height", min: 1, max: 0x7f_ff }),
    frequencyHz: hzOption(context, "frequency", 40_000_000),
    mode: intOption(context, { key: "mode", fallback: 3, min: 0, max: 3 }),
    xOffset: intOption(context, { ...offset, key: "xOffset" }),
    yOffset: intOption(context, { ...offset, key: "yOffset" }),
  };
}

const BUILDERS: Readonly<Record<string, DeviceBuilder>> = {
  Led: buildLed,
  Button: buildButton,
  NeoPixel: buildNeoPixel,
  SSD1306: buildSsd1306,
  ST7789: buildSt7789,
  BME280: buildBme280,
  Wifi: buildWifi,
  Ble: buildBle,
};

/** Options are the second argument, but a strip takes its pixel count there. */
function optionsArgument(className: string, node: NewExpression): Node | undefined {
  return node.arguments?.[className === "NeoPixel" ? 2 : 1];
}

export function buildDevice(
  analysis: Analysis,
  name: string,
  className: string,
  node: NewExpression,
): Device | undefined {
  const builder = BUILDERS[className];
  if (builder === undefined) {
    const message = `\`${className}\` is not a device from @0xp/panio/std`;
    analysis.reporter.error(node, "PROGRAM_SHAPE", message);
  }
  const literal = optionsArgument(className, node);
  const options = literal && literalAt(analysis, literal, `options of \`${name}\``);
  return builder?.({ analysis, name, node, options });
}
