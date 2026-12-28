import { U8, cIdentifier } from "../ctypes.ts";
import type {
  CanvasInfo,
  Device,
  I2cSettings,
  ScalarType,
  StaticObject,
  StructType,
} from "../types.ts";
import { initializer } from "./format.ts";

export type Values = Readonly<Record<string, string | number | boolean>>;

/** The struct of a device, and the fields that are not zero at the start. */
export type DeviceState = readonly [StructType, Values];

export const NO_PIN = "PANIO_PIN_NONE";

export function deviceObject(
  { name, cName, kind }: Device,
  type: StructType,
  values: Values,
): StaticObject {
  const label = `${name} (${kind})`;
  return { name: cName, category: "devices", type, initializer: initializer(values), label };
}

export function buffer(
  { name }: Device,
  prefix: string,
  length: number,
  purpose: string,
  element: ScalarType | StructType = U8,
): StaticObject {
  return {
    name: `${prefix}_${cIdentifier(name)}`,
    category: "devices",
    type: { kind: "array", element, length },
    label: `${name} ${purpose}`,
  };
}

/** The pixels of a canvas. */
export function framebuffer(device: Device, { width, height, format }: CanvasInfo): StaticObject {
  const bytes = format === "mono1" ? width * Math.ceil(height / 8) : width * height * 2;
  return buffer(device, "pixels", bytes, "framebuffer");
}

export function canvasValue({ width, height, format }: CanvasInfo, pixels: StaticObject): string {
  return initializer({ data: pixels.name, width, height, mono1: format === "mono1" });
}

export function i2cValues({ bus, address }: I2cSettings): Values {
  return { bus: bus.id, address };
}
