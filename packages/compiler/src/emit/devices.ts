import type { NeoPixelOrder } from "@0xp/panio/hal";
import { isCallExpression } from "typescript/ast";

import { isSpiDevice } from "../analysis/pins.ts";
import { scanLimit } from "../analysis/radios.ts";
import { projectNodes } from "../analysis/resizes.ts";
import { scanDevice } from "../analysis/transfers.ts";
import { CHAR, U8, cIdentifier, headerOf } from "../ctypes.ts";
import { FOUND, bleCentral, scanResult } from "../drivers/central-structs.ts";
import { isHalDevice } from "../drivers/hal-methods.ts";
import { isSignalDevice } from "../drivers/signal-methods.ts";
import {
  ADS1115,
  ANALOG,
  AS5600,
  BLE_CHAR_DEF,
  BME280,
  BUTTON,
  BUZZER,
  DIGITAL_IN,
  DIGITAL_OUT,
  DS3231,
  ENCODER,
  GC9A01,
  HX711,
  I2C_DEV,
  INA219,
  INA226,
  INA3221,
  LD2410C,
  LED,
  MOTOR,
  MPU6050,
  MT6701,
  NEOPIXEL,
  PCA9685,
  SERVO,
  SPI_DEV,
  SSD1306,
  SSD1306_MIN_TX,
  ST7789,
  UART,
  ULTRASONIC,
  udpSocket,
  wifiStruct,
} from "../drivers/structs.ts";
import { type WaveDevice, isWaveDevice } from "../drivers/wave-methods.ts";
import { labelDeviceObjects, labelDriver } from "../labels.ts";
import { textBuffer } from "../lower/radios.ts";
import { floatLiteral, stringLiteral, use } from "../lower/values.ts";
import type {
  AnalogDevice,
  BleCentralDevice,
  BleChar,
  BleDevice,
  ButtonDevice,
  BuzzerDevice,
  CanvasInfo,
  CodeUnit,
  Codegen,
  CoreId,
  Device,
  DeviceKind,
  DigitalInDevice,
  DigitalOutDevice,
  EncoderDevice,
  Hx711Device,
  I2cSettings,
  Ld2410cDevice,
  LedDevice,
  MotorDevice,
  NeoPixelDevice,
  RadioDevice,
  RawI2cDevice,
  RawSpiDevice,
  ServoDevice,
  Ssd1306Device,
  StaticObject,
  StructType,
  UartDevice,
  UdpSocketDevice,
  UltrasonicDevice,
  WifiDevice,
} from "../types.ts";
import {
  type DeviceState,
  NO_PIN,
  type Values,
  buffer,
  canvasValue,
  deviceObject,
  framebuffer,
  i2cValues,
} from "./device-objects.ts";
import { initializer } from "./format.ts";
import { halObjects } from "./hal-devices.ts";
import { signalObject } from "./signal-devices.ts";
import { waveObjects } from "./wave-devices.ts";

type DisplayDevice = Exclude<Extract<Device, { readonly canvas: CanvasInfo }>, WaveDevice>;
type PanelDevice = Exclude<DisplayDevice, Ssd1306Device>;
type ChipDevice = Exclude<
  Extract<Device, { readonly i2c: I2cSettings }>,
  RawI2cDevice | Ssd1306Device | WaveDevice
>;
type PinDevice =
  | AnalogDevice
  | BuzzerDevice
  | DigitalOutDevice
  | Hx711Device
  | LedDevice
  | MotorDevice
  | ServoDevice;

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

/** The events of a device that the program has handlers for. */
export function handledEvents({ model }: Codegen, device: Device): ReadonlySet<string> {
  const origins = model.registrations.flatMap((entry) =>
    entry.kind === "on" && entry.origin.kind !== "write" ? [entry.origin] : [],
  );
  return new Set(origins.filter((origin) => origin.device === device).map(({ event }) => event));
}

function buttonState(codegen: Codegen, device: ButtonDevice): DeviceState {
  const values = {
    rt: runtimeOf(codegen, device),
    emit: emitterOf(device),
    debounce_ms: device.debounceMs,
    long_press_ms: handledEvents(codegen, device).has("longPress") ? device.longPressMs : 0,
    pin: device.pin,
    active_low: device.activeLow,
  };
  return [BUTTON, values];
}

function digitalInState(codegen: Codegen, device: DigitalInDevice): DeviceState {
  const isListened = handledEvents(codegen, device).size > 0;
  const emit = isListened ? emitterOf(device) : "NULL";
  return [DIGITAL_IN, { rt: runtimeOf(codegen, device), emit, pin: device.pin }];
}

function encoderState(codegen: Codegen, device: EncoderDevice): DeviceState {
  const values = {
    rt: runtimeOf(codegen, device),
    emit: handledEvents(codegen, device).has("turn") ? emitterOf(device) : "NULL",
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

function panelState(device: PanelDevice): DeviceState {
  const { bus, frequencyHz, wiring } = device;
  const { sck, mosi, dc, cs = NO_PIN, rst = NO_PIN, bl = NO_PIN } = wiring;
  const values = { freq_hz: `${frequencyHz}u`, bus: bus.id, sck, mosi, cs, dc, rst };
  if (device.kind === "GC9A01") {
    return [GC9A01, values];
  }
  const { mode, xOffset, yOffset } = device;
  return [ST7789, { ...values, bl, mode, x_offset: xOffset, y_offset: yOffset }];
}

function displayObjects(device: DisplayDevice): readonly StaticObject[] {
  const pixels = framebuffer(device, device.canvas);
  const canvas = canvasValue(device.canvas, pixels);
  if (device.kind !== "SSD1306") {
    const [type, values] = panelState(device);
    return [pixels, deviceObject(device, type, { canvas, ...values })];
  }
  const txBytes = Math.max(SSD1306_MIN_TX, device.canvas.width + 1);
  const tx = buffer(device, "tx", txBytes, "transmit buffer");
  const values = { canvas, tx: tx.name, ...i2cValues(device.i2c) };
  return [pixels, tx, deviceObject(device, SSD1306, values)];
}

/** The methods that use each buffer of a raw device. */
const RAW_BUFFERS = {
  I2cDevice: {
    tx: ["panio_i2c_dev_write", "panio_i2c_dev_write_read"],
    rx: ["panio_i2c_dev_read", "panio_i2c_dev_write_read"],
  },
  SpiDevice: {
    tx: ["panio_spi_dev_write", "panio_spi_dev_transfer"],
    rx: ["panio_spi_dev_transfer"],
  },
};

function rawState(device: RawI2cDevice | RawSpiDevice): DeviceState {
  const values = { buf_cap: device.bufferBytes };
  if (device.kind === "I2cDevice") {
    return [I2C_DEV, { ...values, ...i2cValues(device.i2c) }];
  }
  const { bus, frequencyHz, mode, wiring } = device;
  const { sck, mosi, miso = NO_PIN, cs = NO_PIN } = wiring;
  const pins = { mosi, miso, sck, cs };
  return [SPI_DEV, { ...values, freq_hz: `${frequencyHz}u`, bus: bus.id, ...pins, mode }];
}

/** Only the methods that the program calls need their buffers. */
function rawObjects(
  device: RawI2cDevice | RawSpiDevice,
  { snippets }: Codegen,
): readonly StaticObject[] {
  const { kind, bufferBytes } = device;
  const buffers = (["tx", "rx"] as const)
    .filter((key) => RAW_BUFFERS[kind][key].some((method) => snippets.has(method)))
    .map((key) => ({ key, object: buffer(device, key, bufferBytes, `${key} buffer`) }));
  const names = Object.fromEntries(buffers.map(({ key, object }) => [`${key}_buf`, object.name]));
  const [type, values] = rawState(device);
  return [
    ...buffers.map(({ object }) => object),
    deviceObject(device, type, { ...names, ...values }),
  ];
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
const CHIPS: Readonly<Record<ChipDevice["kind"], StructType>> = {
  BME280,
  MPU6050,
  DS3231,
  INA219,
  INA226,
  INA3221,
  MT6701,
  AS5600,
  ADS1115,
  PCA9685,
};

function chipValues(device: ChipDevice): Values {
  switch (device.kind) {
    case "MPU6050": {
      return { accel_sel: device.accelSelect, gyro_sel: device.gyroSelect };
    }
    case "INA219":
    case "INA226": {
      return { shunt_ohms: floatLiteral(device.shuntOhms) };
    }
    case "INA3221": {
      return { shunt_ohms: `{${device.shuntOhms.map(floatLiteral).join(", ")}}` };
    }
    case "ADS1115": {
      return { range_mv: device.rangeMv };
    }
    case "PCA9685": {
      return { freq_hz: `${device.pwmHz}u` };
    }
    default: {
      return {};
    }
  }
}

function pinState(device: PinDevice): DeviceState {
  switch (device.kind) {
    case "DigitalOut": {
      return [DIGITAL_OUT, { pin: device.pin, level: device.initial }];
    }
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
      const { pwm = NO_PIN, in1, in2, pwmHz, inverted } = device;
      return [MOTOR, { freq_hz: `${pwmHz}u`, pwm_pin: pwm, in1, in2, inverted }];
    }
    case "HX711": {
      const { scale, offset, dout, sck, gainPulses } = device;
      return [HX711, { scale: floatLiteral(scale), offset, dout, sck, gain_pulses: gainPulses }];
    }
    default: {
      return [BUZZER, { duty: Math.round(device.volume * 0.5 * 0xff_ff), pin: device.pin }];
    }
  }
}

/** Devices whose events or waits involve the runtime, or which have nothing but their state. */
type PlainDevice =
  | ButtonDevice
  | ChipDevice
  | DigitalInDevice
  | EncoderDevice
  | Ld2410cDevice
  | PinDevice
  | UltrasonicDevice;

function stateOf(codegen: Codegen, device: PlainDevice): DeviceState {
  if ("i2c" in device) {
    return [CHIPS[device.kind], { ...chipValues(device), ...i2cValues(device.i2c) }];
  }
  switch (device.kind) {
    case "DigitalIn": {
      return digitalInState(codegen, device);
    }
    case "LD2410C": {
      const { baud, bus, tx, rx } = device;
      return [LD2410C, { baud: `${baud}u`, bus: bus.id, tx, rx }];
    }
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

/** Only a program that binds a socket receives anything. */
function udpObjects(device: UdpSocketDevice, codegen: Codegen): readonly StaticObject[] {
  const { port, maxPacketSize, queueDepth } = device;
  const { model, snippets } = codegen;
  const sockets = [...model.devices.values()].filter(({ kind }) => kind === "UdpSocket");
  const values = {
    port,
    max_packet: maxPacketSize,
    depth: queueDepth,
    slot: sockets.indexOf(device),
  };
  const type = udpSocket(snippets.has("panio_udp_sender"));
  if (!snippets.has("panio_udp_bind")) {
    return [deviceObject(device, type, values)];
  }
  const queue = buffer(device, "rx", maxPacketSize * queueDepth, "receive queue");
  return [queue, deviceObject(device, type, { rx: queue.name, ...values })];
}

function charTable({ name }: BleDevice): string {
  return `chars_${cIdentifier(name)}`;
}

/** Without a handler to take the writes, the queue for all characteristics would fill up. */
function isQueued({ model }: Codegen, char: BleChar): boolean {
  return (
    char.type === "bytes" &&
    model.registrations.some(
      (entry) => entry.kind === "on" && entry.origin.kind === "write" && entry.origin.char === char,
    )
  );
}

function charDefinition(codegen: Codegen, char: BleChar): string {
  const { serviceUuid, uuid, read, write, notify, maxLength } = char;
  const props = [
    ...(read ? ["PANIO_BLE_PROP_READ"] : []),
    ...(write ? ["PANIO_BLE_PROP_WRITE"] : []),
    ...(notify ? ["PANIO_BLE_PROP_NOTIFY"] : []),
    ...(isQueued(codegen, char) ? ["PANIO_BLE_PROP_WRITE_FIFO"] : []),
  ];
  return initializer({
    service_uuid: stringLiteral(serviceUuid),
    uuid: stringLiteral(uuid),
    props: props.join(" | ") || 0,
    max_len: maxLength,
  });
}

function bleObjects(device: BleDevice, codegen: Codegen): readonly StaticObject[] {
  const { name, chars } = device;
  const table: StaticObject = {
    name: charTable(device),
    category: "devices",
    type: { kind: "array", element: BLE_CHAR_DEF, length: chars.length },
    initializer: `{${chars.map((char) => charDefinition(codegen, char)).join(", ")}}`,
    label: `${name} characteristics`,
  };
  const texts = chars
    .map((char) => ({ char, buffer: textBuffer({ device, char }) }))
    .filter(({ buffer }) => codegen.snippets.has(buffer))
    .map(({ char, buffer }): StaticObject => ({
      name: buffer,
      category: "devices",
      type: { kind: "array", element: CHAR, length: char.maxLength + 1 },
      label: `${name}.${char.name} text`,
    }));
  return [...(chars.length === 0 ? [] : [table]), ...texts];
}

/** The most results that any scan of the program keeps, if it has one. */
function scanCapacity({ analysis }: Codegen, device: BleCentralDevice): number | undefined {
  const scans = projectNodes(analysis)
    .filter(isCallExpression)
    .filter((call) => scanDevice(analysis, call) === device.node);
  return scans.length === 0
    ? undefined
    : Math.max(1, ...scans.map((call) => scanLimit(analysis, call) ?? 0));
}

/** The list that a program without a heap borrows, and the fields that point to it. */
function borrowedList(device: BleCentralDevice, { analysis }: Codegen, capacity: number) {
  const { structs, facts } = analysis.project;
  const list = buffer(device, "list", capacity, "list", scanResult(structs, facts.text));
  const addrs = buffer(device, "addrs", capacity, "addresses", headerOf(U8));
  const header = `{${list.name}, 0, ${capacity}, 0, PANIO_ARR_UNWATCHED}`;
  return { objects: [list, addrs], fields: { list: header, addrs: addrs.name } };
}

/** Only scans need memory; a program with a heap copies what they find. */
function centralObjects(device: BleCentralDevice, codegen: Codegen): readonly StaticObject[] {
  const { heap, project } = codegen.analysis;
  const capacity = scanCapacity(codegen, device);
  if (capacity === undefined) {
    return [];
  }
  const found = buffer(device, "found", capacity, "scan results", FOUND);
  const borrowed = heap === undefined ? borrowedList(device, codegen, capacity) : undefined;
  const type = bleCentral(project.structs, project.facts.text, heap !== undefined);
  const values = { found: found.name, ...borrowed?.fields };
  return [found, ...(borrowed?.objects ?? []), deviceObject(device, type, values)];
}

type NetworkDevice = RadioDevice | UdpSocketDevice | BleCentralDevice;

const NETWORK_KINDS: ReadonlySet<DeviceKind> = new Set(["Wifi", "Ble", "BleCentral", "UdpSocket"]);

function isNetworkDevice(device: Device): device is NetworkDevice {
  return NETWORK_KINDS.has(device.kind);
}

function networkObjects(device: NetworkDevice, codegen: Codegen): readonly StaticObject[] {
  switch (device.kind) {
    case "Wifi": {
      return wifiObjects(device, codegen);
    }
    case "Ble": {
      return bleObjects(device, codegen);
    }
    case "BleCentral": {
      return centralObjects(device, codegen);
    }
    default: {
      return udpObjects(device, codegen);
    }
  }
}

function objectsOf(codegen: Codegen, device: Device): readonly StaticObject[] {
  if (isWaveDevice(device)) {
    return waveObjects(device, codegen);
  }
  if (isHalDevice(device)) {
    return halObjects(device, codegen);
  }
  if (isSignalDevice(device)) {
    return [signalObject(device)];
  }
  if (isNetworkDevice(device)) {
    return networkObjects(device, codegen);
  }
  return "canvas" in device ? displayObjects(device) : wiredObjects(device, codegen);
}

type WiredDevice = PlainDevice | NeoPixelDevice | RawI2cDevice | RawSpiDevice | UartDevice;

function wiredObjects(device: WiredDevice, codegen: Codegen): readonly StaticObject[] {
  switch (device.kind) {
    case "NeoPixel": {
      return neoPixelObjects(device);
    }
    case "I2cDevice":
    case "SpiDevice": {
      return rawObjects(device, codegen);
    }
    case "Uart": {
      return uartObjects(device, codegen);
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
  DigitalOut: "panio_digital_out_init",
  DigitalIn: "panio_digital_in_init",
  SpiDevice: "panio_spi_dev_init",
  Led: "panio_led_init",
  Button: "panio_button_init",
  ST7789: "panio_st7789_attach",
  GC9A01: "panio_gc9a01_attach",
  HX711: "panio_hx711_init",
  LD2410C: "panio_ld2410c_init",
  Uart: "panio_uart_init",
  Motor: "panio_motor_coast",
  RotaryEncoder: "panio_encoder_init",
  Ultrasonic: "panio_ultrasonic_init",
  ST7735S: "panio_st7735s_attach",
  MAX7219: "panio_max7219_attach",
  XPT2046: "panio_xpt2046_attach",
  ShiftOut: "panio_shift_out_init",
  ShiftIn: "panio_shift_in_init",
  ILI9341: "panio_ili9341_attach",
  ILI9486: "panio_ili9486_attach",
  SSD1680: "panio_ssd1680_attach",
  RC522: "panio_rc522_attach",
  Stepper: "panio_stepper_init",
};

/** Radios, which only have an object of their own if the program needs its memory. */
const UNATTACHED: ReadonlySet<DeviceKind> = new Set(["Wifi", "BleCentral"]);

function attachOption(device: Device): readonly string[] {
  if (device.kind === "DigitalOut") {
    return [String(device.initial)];
  }
  return "pull" in device ? [`PANIO_GPIO_PULL_${device.pull.toUpperCase()}`] : [];
}

/** An input that only conditions read still has to wake the board. */
function wakeUp(codegen: Codegen, device: Device): readonly string[] {
  const isUnheard = device.kind === "DigitalIn" && handledEvents(codegen, device).size === 0;
  return isUnheard && codegen.conditions.inputs.has(device)
    ? [`panio_hal_gpio_watch_edge(${device.cName}.pin, PANIO_GPIO_EDGE_BOTH);`]
    : [];
}

function attach(codegen: Codegen, device: Device): readonly string[] {
  if (device.kind === "Ble") {
    return [configureBle(device)];
  }
  const fn = ATTACH[device.kind];
  if (fn === undefined) {
    // Constant dimensions or an idle bus sibling can leave the device unreferenced in C.
    return UNATTACHED.has(device.kind) ? [] : [`(void)&${device.cName};`];
  }
  const args = [`&${device.cName}`, ...attachOption(device)].join(", ");
  labelDriver(codegen, device, fn);
  return [`${use(codegen, fn)}(${args});`, ...wakeUp(codegen, device)];
}

/** Interrupts of an SPI bus go to the core that sets it up first, also for an unused device. */
function setupCore(codegen: Codegen, devices: readonly Device[], device: Device): CoreId {
  const sharing = isSpiDevice(device)
    ? devices.filter((other) => isSpiDevice(other) && other.bus.id === device.bus.id)
    : [device];
  return sharing.some((other) => coreOf(codegen, other) === 1) ? 1 : 0;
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
    init[setupCore(codegen, devices, device)].push(...attach(codegen, device));
  }
  return init;
}

export function emitDevices(codegen: Codegen): CodeUnit {
  const devices = [...codegen.model.devices.values()];
  return {
    statics: devices.flatMap((device) =>
      labelDeviceObjects(codegen, device, objectsOf(codegen, device)),
    ),
    prototypes: [],
    functions: [],
    init: initDevices(codegen, devices),
  };
}
