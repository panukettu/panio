import type { NeoPixelOrder } from "@0xp/panio/hal";

import { CHAR, U8, cIdentifier } from "../ctypes.ts";
import {
  BLE_CHAR_DEF,
  BME280,
  BUTTON,
  LED,
  NEOPIXEL,
  SSD1306,
  SSD1306_MIN_TX,
  ST7789,
  wifiStruct,
} from "../drivers/structs.ts";
import { textBuffer } from "../lower/radios.ts";
import { stringLiteral, use } from "../lower/values.ts";
import type {
  BleChar,
  BleDevice,
  Bme280Device,
  ButtonDevice,
  CodeUnit,
  Codegen,
  CoreId,
  Device,
  I2cSettings,
  LedDevice,
  NeoPixelDevice,
  Ssd1306Device,
  St7789Device,
  StaticObject,
  StructType,
  WifiDevice,
} from "../types.ts";
import { initializer } from "./format.ts";

type Values = Readonly<Record<string, string | number | boolean>>;

const ORDERS: Readonly<Record<NeoPixelOrder, string>> = {
  rgb: "PANIO_NEOPIXEL_RGB",
  grb: "PANIO_NEOPIXEL_GRB",
  rgbw: "PANIO_NEOPIXEL_RGBW",
  grbw: "PANIO_NEOPIXEL_GRBW",
};

export function coreOf({ ownership }: Codegen, device: Device): CoreId {
  return ownership.core1Devices.has(device) ? 1 : 0;
}

/** Name of the function that passes the events of a button on to its handlers. */
export function emitterOf({ name }: Device): string {
  return `emit_${cIdentifier(name)}`;
}

function deviceObject(
  { name, cName, kind }: Device,
  type: StructType,
  values: Values,
): StaticObject {
  const label = `${name} (${kind})`;
  return { name: cName, category: "devices", type, initializer: initializer(values), label };
}

function buffer({ name }: Device, prefix: string, length: number, purpose: string): StaticObject {
  return {
    name: `${prefix}_${cIdentifier(name)}`,
    category: "devices",
    type: { kind: "array", element: U8, length },
    label: `${name} ${purpose}`,
  };
}

function ledObjects(device: LedDevice): readonly StaticObject[] {
  return [deviceObject(device, LED, { pin: device.pin, active_low: device.activeLow })];
}

function hasLongPress({ model }: Codegen, device: ButtonDevice): boolean {
  return model.registrations.some(
    (entry) =>
      entry.kind === "on" &&
      entry.origin.kind === "button" &&
      entry.origin.device === device &&
      entry.origin.event === "longPress",
  );
}

function buttonObjects(device: ButtonDevice, codegen: Codegen): readonly StaticObject[] {
  const values = {
    rt: `&g_rt${coreOf(codegen, device)}`,
    emit: emitterOf(device),
    debounce_ms: device.debounceMs,
    long_press_ms: hasLongPress(codegen, device) ? device.longPressMs : 0,
    pin: device.pin,
    active_low: device.activeLow,
  };
  return [deviceObject(device, BUTTON, values)];
}

function neoPixelObjects(device: NeoPixelDevice): readonly StaticObject[] {
  const { count, pin, order } = device;
  const channels = order.length;
  const pixels = buffer(device, "pixels", count * channels, "pixel buffer");
  const values = { pixels: pixels.name, count, pin, order: ORDERS[order], channels };
  return [pixels, deviceObject(device, NEOPIXEL, values)];
}

function ssd1306Objects(device: Ssd1306Device): readonly StaticObject[] {
  const { width, height, i2c } = device;
  const pixels = buffer(device, "pixels", width * Math.ceil(height / 8), "framebuffer");
  const tx = buffer(device, "tx", Math.max(SSD1306_MIN_TX, width + 1), "transmit buffer");
  const canvas = initializer({ data: pixels.name, width, height, mono1: true });
  const values = { canvas, tx: tx.name, bus: i2c.bus.id, address: i2c.address };
  return [pixels, tx, deviceObject(device, SSD1306, values)];
}

function st7789Objects(device: St7789Device): readonly StaticObject[] {
  const { width, height, wiring } = device;
  const pixels = buffer(device, "pixels", width * height * 2, "framebuffer");
  const values = {
    canvas: initializer({ data: pixels.name, width, height, mono1: false }),
    freq_hz: `${device.frequencyHz}u`,
    x_offset: device.xOffset,
    y_offset: device.yOffset,
    bus: device.bus.id,
    mode: device.mode,
    sck: wiring.sck,
    mosi: wiring.mosi,
    cs: wiring.cs ?? "PANIO_PIN_NONE",
    dc: wiring.dc,
    rst: wiring.rst ?? "PANIO_PIN_NONE",
    bl: wiring.bl ?? "PANIO_PIN_NONE",
  };
  return [pixels, deviceObject(device, ST7789, values)];
}

function bme280Objects(device: Bme280Device): readonly StaticObject[] {
  const { bus, address } = device.i2c;
  return [deviceObject(device, BME280, { bus: bus.id, address })];
}

/** Only operations with texts or a response use the buffers. */
function wifiObjects(device: WifiDevice, { snippets }: Codegen): readonly StaticObject[] {
  const { name, cName, kind } = device;
  const isUsed = snippets.has("panio_wifi_connect") || snippets.has("panio_wifi_http");
  const label = `${name} (${kind})`;
  return isUsed ? [{ name: cName, category: "devices", type: wifiStruct(device), label }] : [];
}

function charTable({ name }: BleDevice): string {
  return `chars_${cIdentifier(name)}`;
}

function charDefinition({ serviceUuid, uuid, read, write, notify, maxLength }: BleChar): string {
  const props = [
    ...(read ? ["PANIO_BLE_PROP_READ"] : []),
    ...(write ? ["PANIO_BLE_PROP_WRITE"] : []),
    ...(notify ? ["PANIO_BLE_PROP_NOTIFY"] : []),
  ];
  return initializer({
    service_uuid: stringLiteral(serviceUuid),
    uuid: stringLiteral(uuid),
    props: props.join(" | ") || 0,
    max_len: maxLength,
  });
}

function bleObjects(device: BleDevice, { snippets }: Codegen): readonly StaticObject[] {
  const { name, chars } = device;
  const table: StaticObject = {
    name: charTable(device),
    category: "devices",
    type: { kind: "array", element: BLE_CHAR_DEF, length: chars.length },
    initializer: `{${chars.map(charDefinition).join(", ")}}`,
    label: `${name} characteristics`,
  };
  const texts = chars
    .map((char) => ({ char, buffer: textBuffer({ device, char }) }))
    .filter(({ buffer }) => snippets.has(buffer))
    .map(({ char, buffer }): StaticObject => ({
      name: buffer,
      category: "devices",
      type: { kind: "array", element: CHAR, length: char.maxLength + 1 },
      label: `${name}.${char.name} text`,
    }));
  return [...(chars.length === 0 ? [] : [table]), ...texts];
}

function objectsOf(codegen: Codegen, device: Device): readonly StaticObject[] {
  switch (device.kind) {
    case "Led": {
      return ledObjects(device);
    }
    case "Button": {
      return buttonObjects(device, codegen);
    }
    case "NeoPixel": {
      return neoPixelObjects(device);
    }
    case "SSD1306": {
      return ssd1306Objects(device);
    }
    case "ST7789": {
      return st7789Objects(device);
    }
    case "BME280": {
      return bme280Objects(device);
    }
    case "Wifi": {
      return wifiObjects(device, codegen);
    }
    default: {
      return bleObjects(device, codegen);
    }
  }
}

function configureBle(device: BleDevice): string {
  const { chars, advertisedName } = device;
  const table = chars.length === 0 ? "NULL" : charTable(device);
  return `panio_hal_ble_configure(${stringLiteral(advertisedName)}, ${table}, ${chars.length});`;
}

function attach(codegen: Codegen, device: Device): readonly string[] {
  switch (device.kind) {
    case "Led": {
      return [`${use(codegen, "panio_led_init")}(&${device.cName});`];
    }
    case "Button": {
      const pull = `PANIO_GPIO_PULL_${device.pull.toUpperCase()}`;
      return [`${use(codegen, "panio_button_init")}(&${device.cName}, ${pull});`];
    }
    case "ST7789": {
      return [`${use(codegen, "panio_st7789_attach")}(&${device.cName});`];
    }
    case "Ble": {
      return [configureBle(device)];
    }
    default: {
      return [];
    }
  }
}

/** One bus has one clock, so it runs at the speed of its slowest device. */
function configureI2c(settings: readonly I2cSettings[]): readonly string[] {
  const buses = Map.groupBy(settings, ({ bus }) => bus.id);
  return [...buses].flatMap(([id, [first, ...rest]]) => {
    const hz = Math.min(...[...(first ? [first] : []), ...rest].map((entry) => entry.frequencyHz));
    return first ? [`panio_hal_i2c_configure(${id}, ${first.sda}, ${first.scl}, ${hz}u);`] : [];
  });
}

function initOn(codegen: Codegen, core: CoreId): readonly string[] {
  const devices = [...codegen.model.devices.values()].filter(
    (device) => coreOf(codegen, device) === core,
  );
  const i2c = devices.flatMap((device) => ("i2c" in device ? [device.i2c] : []));
  return [...configureI2c(i2c), ...devices.flatMap((device) => attach(codegen, device))];
}

export function emitDevices(codegen: Codegen): CodeUnit {
  const devices = [...codegen.model.devices.values()];
  return {
    statics: devices.flatMap((device) => objectsOf(codegen, device)),
    prototypes: [],
    functions: [],
    init: { 0: initOn(codegen, 0), 1: initOn(codegen, 1) },
  };
}
