import type { NeoPixelOrder } from "@0xp/panio/hal";

import { CHAR, U8, cIdentifier } from "../ctypes.ts";
import {
  ADS1115,
  ANALOG,
  BLE_CHAR_DEF,
  BME280,
  BUTTON,
  BUZZER,
  DS3231,
  ENCODER,
  INA219,
  LED,
  MOTOR,
  MPU6050,
  NEOPIXEL,
  PCA9685,
  SERVO,
  SSD1306,
  SSD1306_MIN_TX,
  ST7789,
  UART,
  ULTRASONIC,
  wifiStruct,
} from "../drivers/structs.ts";
import { textBuffer } from "../lower/radios.ts";
import { floatLiteral, stringLiteral, use } from "../lower/values.ts";
import type {
  AnalogDevice,
  BleChar,
  BleDevice,
  ButtonDevice,
  BuzzerDevice,
  CodeUnit,
  Codegen,
  CoreId,
  Device,
  DeviceKind,
  EncoderDevice,
  I2cSettings,
  LedDevice,
  MotorDevice,
  NeoPixelDevice,
  ScalarType,
  ServoDevice,
  Ssd1306Device,
  St7789Device,
  StaticObject,
  StructType,
  UartDevice,
  UltrasonicDevice,
  WifiDevice,
} from "../types.ts";
import { initializer } from "./format.ts";

type Values = Readonly<Record<string, string | number | boolean>>;

/** The struct of a device, and the fields that are not zero at the start. */
type DeviceState = readonly [StructType, Values];

type ChipDevice = Exclude<Extract<Device, { readonly i2c: I2cSettings }>, Ssd1306Device>;
type PinDevice = AnalogDevice | BuzzerDevice | LedDevice | MotorDevice | ServoDevice;

/** Sound travels 1 cm there and back in this time. */
const US_PER_CM = 58;

const ORDERS: Readonly<Record<NeoPixelOrder, string>> = {
  rgb: "PANIO_NEOPIXEL_RGB",
  grb: "PANIO_NEOPIXEL_GRB",
  rgbw: "PANIO_NEOPIXEL_RGBW",
  grbw: "PANIO_NEOPIXEL_GRBW",
};

export function coreOf({ ownership }: Codegen, device: Device): CoreId {
  return ownership.core1Devices.has(device) ? 1 : 0;
}

function runtimeOf(codegen: Codegen, device: Device): string {
  return `&g_rt${coreOf(codegen, device)}`;
}

/** Name of the function that passes the events of an input on to its handlers. */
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

function buffer(
  { name }: Device,
  prefix: string,
  length: number,
  purpose: string,
  element: ScalarType = U8,
): StaticObject {
  return {
    name: `${prefix}_${cIdentifier(name)}`,
    category: "devices",
    type: { kind: "array", element, length },
    label: `${name} ${purpose}`,
  };
}

function hasHandler({ model }: Codegen, device: Device, event: "longPress" | "turn"): boolean {
  return model.registrations.some(
    (entry) =>
      entry.kind === "on" &&
      entry.origin.kind !== "write" &&
      entry.origin.device === device &&
      entry.origin.event === event,
  );
}

function buttonState(codegen: Codegen, device: ButtonDevice): DeviceState {
  const values = {
    rt: runtimeOf(codegen, device),
    emit: emitterOf(device),
    debounce_ms: device.debounceMs,
    long_press_ms: hasHandler(codegen, device, "longPress") ? device.longPressMs : 0,
    pin: device.pin,
    active_low: device.activeLow,
  };
  return [BUTTON, values];
}

function encoderState(codegen: Codegen, device: EncoderDevice): DeviceState {
  const values = {
    rt: runtimeOf(codegen, device),
    emit: hasHandler(codegen, device, "turn") ? emitterOf(device) : "NULL",
    steps_per_detent: device.stepsPerDetent,
    pin_a: device.pinA,
    pin_b: device.pinB,
    reversed: device.reversed,
  };
  return [ENCODER, values];
}

function ultrasonicState(codegen: Codegen, device: UltrasonicDevice): DeviceState {
  const { trigger, echo, maxDistanceCm } = device;
  const values = { rt: runtimeOf(codegen, device), max_us: maxDistanceCm * US_PER_CM };
  return [ULTRASONIC, { ...values, trigger, echo }];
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

/** Only the methods that the program calls need their buffers. */
function uartObjects(device: UartDevice, { snippets }: Codegen): readonly StaticObject[] {
  const { rxBytes, txBytes, bus, tx, rx, baud } = device;
  const buffers = {
    rx_buf: buffer(device, "rx", rxBytes, "receive buffer"),
    line_buf: buffer(device, "line", rxBytes + 1, "line", CHAR),
    tx_buf: buffer(device, "tx", txBytes + 1, "transmit buffer", CHAR),
  };
  const isLine = snippets.has("panio_uart_read_line");
  const isUsed: Readonly<Record<keyof typeof buffers, boolean>> = {
    rx_buf: isLine || snippets.has("panio_uart_read_byte"),
    line_buf: isLine,
    tx_buf: snippets.has("panio_uart_write"),
  };
  const used = Object.entries(buffers).filter(([key]) => Reflect.get(isUsed, key));
  const names = Object.fromEntries(used.map(([key, { name }]) => [key, name]));
  const values = { ...names, baud: `${baud}u`, rx_cap: rxBytes, bus: bus.id, tx, rx };
  return [...used.map(([, object]) => object), deviceObject(device, UART, values)];
}

/** Devices on an I2C bus that need nothing but their own state. */
function chipState(device: ChipDevice): DeviceState {
  switch (device.kind) {
    case "BME280": {
      return [BME280, {}];
    }
    case "MPU6050": {
      return [MPU6050, { accel_sel: device.accelSelect, gyro_sel: device.gyroSelect }];
    }
    case "DS3231": {
      return [DS3231, {}];
    }
    case "INA219": {
      return [INA219, { shunt_ohms: floatLiteral(device.shuntOhms) }];
    }
    case "ADS1115": {
      return [ADS1115, { range_mv: device.rangeMv }];
    }
    default: {
      return [PCA9685, { freq_hz: `${device.pwmHz}u` }];
    }
  }
}

function pinState(device: PinDevice): DeviceState {
  switch (device.kind) {
    case "Led": {
      return [LED, { pin: device.pin, active_low: device.activeLow }];
    }
    case "AnalogInput": {
      return [ANALOG, { pin: device.pin, samples: device.samples }];
    }
    case "Servo": {
      const { pin, minUs, maxUs, rangeDeg } = device;
      return [SERVO, { min_us: minUs, max_us: maxUs, range_deg: rangeDeg, pin }];
    }
    case "Motor": {
      const { pwm, in1, in2, pwmHz, inverted } = device;
      return [MOTOR, { freq_hz: `${pwmHz}u`, pwm_pin: pwm, in1, in2, inverted }];
    }
    default: {
      return [BUZZER, { volume: floatLiteral(device.volume), pin: device.pin }];
    }
  }
}

function stateOf(
  codegen: Codegen,
  device: ButtonDevice | ChipDevice | EncoderDevice | PinDevice | UltrasonicDevice,
): DeviceState {
  if ("i2c" in device) {
    const [type, values] = chipState(device);
    const { bus, address } = device.i2c;
    return [type, { ...values, bus: bus.id, address }];
  }
  switch (device.kind) {
    case "Button": {
      return buttonState(codegen, device);
    }
    case "RotaryEncoder": {
      return encoderState(codegen, device);
    }
    case "Ultrasonic": {
      return ultrasonicState(codegen, device);
    }
    default: {
      return pinState(device);
    }
  }
}

const WIFI_OPERATIONS = ["panio_wifi_connect", "panio_wifi_start_ap", "panio_wifi_http"];

/** Only operations with texts or a response use the buffers. */
function wifiObjects(device: WifiDevice, { snippets }: Codegen): readonly StaticObject[] {
  const { name, cName, kind } = device;
  const isUsed = WIFI_OPERATIONS.some((operation) => snippets.has(operation));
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
    case "NeoPixel": {
      return neoPixelObjects(device);
    }
    case "SSD1306": {
      return ssd1306Objects(device);
    }
    case "ST7789": {
      return st7789Objects(device);
    }
    case "Uart": {
      return uartObjects(device, codegen);
    }
    case "Wifi": {
      return wifiObjects(device, codegen);
    }
    case "Ble": {
      return bleObjects(device, codegen);
    }
    default: {
      return [deviceObject(device, ...stateOf(codegen, device))];
    }
  }
}

function configureBle(device: BleDevice): string {
  const { chars, advertisedName } = device;
  const table = chars.length === 0 ? "NULL" : charTable(device);
  return `panio_hal_ble_configure(${stringLiteral(advertisedName)}, ${table}, ${chars.length});`;
}

/** Sets up devices before the program starts; the others do that when they are first used. */
const ATTACH: Readonly<Partial<Record<DeviceKind, string>>> = {
  Led: "panio_led_init",
  Button: "panio_button_init",
  ST7789: "panio_st7789_attach",
  Uart: "panio_uart_init",
  Motor: "panio_motor_coast",
  RotaryEncoder: "panio_encoder_init",
  Ultrasonic: "panio_ultrasonic_init",
};

function attach(codegen: Codegen, device: Device): readonly string[] {
  if (device.kind === "Ble") {
    return [configureBle(device)];
  }
  const fn = ATTACH[device.kind];
  if (fn === undefined) {
    // Constant dimensions or an idle bus sibling can leave the device unreferenced in C.
    return device.kind === "Wifi" ? [] : [`(void)&${device.cName};`];
  }
  const pull = "pull" in device ? [`PANIO_GPIO_PULL_${device.pull.toUpperCase()}`] : [];
  const args = [`&${device.cName}`, ...pull].join(", ");
  return [`${use(codegen, fn)}(${args});`];
}

/** The core using an I2C bus configures it at the speed of its slowest device. */
function initDevices(codegen: Codegen, devices: readonly Device[]): CodeUnit["init"] {
  const init: Record<CoreId, string[]> = { 0: [], 1: [] };
  const i2cDevices = devices.filter((device) => "i2c" in device);
  for (const [id, group] of Map.groupBy(i2cDevices, ({ i2c }) => i2c.bus.id)) {
    const [first] = group;
    if (first !== undefined) {
      const { sda, scl } = first.i2c;
      const hz = Math.min(...group.map(({ i2c }) => i2c.frequencyHz));
      const core = group.some((device) => coreOf(codegen, device) === 1) ? 1 : 0;
      init[core].push(`panio_hal_i2c_configure(${id}, ${sda}, ${scl}, ${hz}u);`);
    }
  }
  for (const device of devices) {
    init[coreOf(codegen, device)].push(...attach(codegen, device));
  }
  return init;
}

export function emitDevices(codegen: Codegen): CodeUnit {
  const devices = [...codegen.model.devices.values()];
  return {
    statics: devices.flatMap((device) => objectsOf(codegen, device)),
    prototypes: [],
    functions: [],
    init: initDevices(codegen, devices),
  };
}
