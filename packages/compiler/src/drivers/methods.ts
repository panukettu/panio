import { BOOL, DURATION, F32, I32, I8, STRING, U16, U8, VOID, resultOf } from "../ctypes.ts";
import type {
  CanvasInfo,
  Device,
  HalDevice,
  MethodSpec,
  ParamSpec,
  ProgramDevice,
  ScalarType,
  StructRegistry,
} from "../types.ts";
import { halMethods, isHalDevice } from "./hal-methods.ts";
import { SIGNAL_METHODS } from "./signal-methods.ts";
import { type Methods, method, operation, params } from "./specs.ts";
import {
  ANALOG_OP,
  BUZZER_OP,
  NEOPIXEL_OP,
  TIME_FIELDS,
  ads1115Op,
  as5600Op,
  as5600Reading,
  bleStartOp,
  bme280Op,
  bme280Reading,
  ds3231Op,
  ds3231Time,
  gc9a01Op,
  httpResponse,
  hx711Op,
  i2cRegOp,
  ina219Op,
  ina219Reading,
  ina226Op,
  ina3221Op,
  ld2410Reading,
  ld2410cOp,
  mpu6050Op,
  mpu6050Reading,
  mt6701Op,
  mt6701Reading,
  pca9685Op,
  ssd1306Op,
  st7789Op,
  uartReadOp,
  uartWriteOp,
  ultrasonicOp,
  wifiConnectOp,
  wifiConnection,
  wifiHttpOp,
  wifiStartApOp,
  accessPoint,
  httpStartOp,
} from "./structs.ts";
import { WAVE_METHODS } from "./wave-methods.ts";

const RGBW: readonly ParamSpec[] = [
  ...params({ r: U8, g: U8, b: U8 }),
  { name: "w", type: U8, fallback: "0" },
];

const DIGITAL_OUT_METHODS: Methods = {
  write: method("panio_digital_out_write", { high: BOOL }),
  high: method("panio_digital_out_high"),
  low: method("panio_digital_out_low"),
  toggle: method("panio_digital_out_toggle"),
  value: method("panio_digital_out_value", {}, BOOL),
};

const DIGITAL_IN_METHODS: Methods = {
  read: method("panio_digital_in_read", {}, BOOL),
  active: method("panio_digital_in_active", {}, BOOL),
};

const LED_METHODS: Methods = {
  on: method("panio_led_on"),
  off: method("panio_led_off"),
  toggle: method("panio_led_toggle"),
  set: method("panio_led_set", { on: BOOL }),
  isOn: method("panio_led_is_on", {}, BOOL),
};

const BUTTON_METHODS: Methods = {
  isPressed: method("panio_button_is_pressed", {}, BOOL),
};

const NEOPIXEL_METHODS: Methods = {
  setPixel: {
    fn: "panio_neopixel_set_pixel",
    params: [{ name: "index", type: I32 }, ...RGBW],
    returns: VOID,
  },
  setHsv: method("panio_neopixel_set_hsv", { index: I32, h: F32, s: F32, v: F32 }),
  fill: { fn: "panio_neopixel_fill", params: RGBW, returns: VOID },
  clear: method("panio_neopixel_clear"),
  show: { fn: "panio_neopixel_show", params: [], returns: VOID, op: NEOPIXEL_OP },
};

function ssd1306Methods(structs: StructRegistry): Methods {
  const op = ssd1306Op(structs);
  return {
    init: operation(structs, op, "panio_ssd1306_init"),
    flush: operation(structs, op, "panio_ssd1306_flush"),
    setContrast: operation(structs, op, "panio_ssd1306_set_contrast", { value: U8 }),
    setDisplayOn: operation(structs, op, "panio_ssd1306_set_display_on", { on: BOOL }),
  };
}

function st7789Methods(structs: StructRegistry): Methods {
  const op = st7789Op(structs);
  return {
    init: operation(structs, op, "panio_st7789_init"),
    flush: operation(structs, op, "panio_st7789_flush"),
    setBacklight: method("panio_st7789_set_backlight", { on: BOOL }),
  };
}

function gc9a01Methods(structs: StructRegistry): Methods {
  const op = gc9a01Op(structs);
  return {
    init: operation(structs, op, "panio_gc9a01_init"),
    flush: operation(structs, op, "panio_gc9a01_flush"),
  };
}

/** The transfers of whole arrays are lowered separately. */
function i2cDevMethods(structs: StructRegistry): Methods {
  const op = i2cRegOp(structs);
  return {
    readReg: {
      ...method("panio_i2c_dev_read_reg", { reg: U8 }, resultOf(structs, U8)),
      op,
      resultField: "byte",
    },
    writeReg: operation(structs, op, "panio_i2c_dev_write_reg", { reg: U8, value: U8 }),
  };
}

function bme280Methods(structs: StructRegistry): Methods {
  const op = bme280Op(structs);
  return {
    init: operation(structs, op, "panio_bme280_init"),
    read: {
      fn: "panio_bme280_read",
      params: [],
      returns: resultOf(structs, bme280Reading(structs)),
      op,
      resultField: "reading",
    },
  };
}

const ANALOG_METHODS: Methods = {
  read: { ...method("panio_analog_read", {}, U16), op: ANALOG_OP },
  readRatio: {
    ...method("panio_analog_read_ratio", {}, F32),
    op: ANALOG_OP,
    resultField: "ratio",
  },
};

/** `write` formats its text into the device first and is lowered separately. */
function uartMethods(structs: StructRegistry): Methods {
  const op = uartReadOp(structs);
  return {
    writeByte: operation(structs, uartWriteOp(structs), "panio_uart_write_byte", { value: U8 }),
    readByte: {
      ...method("panio_uart_read_byte", {}, resultOf(structs, U8)),
      op,
      resultField: "byte",
    },
    readLine: {
      ...method("panio_uart_read_line", {}, resultOf(structs, STRING)),
      op,
      resultField: "line",
    },
  };
}

const SERVO_METHODS: Methods = {
  write: method("panio_servo_write", { degrees: F32 }),
  writeUs: method("panio_servo_write_us", { us: U16 }),
  detach: method("panio_servo_detach"),
};

const MOTOR_METHODS: Methods = {
  drive: method("panio_motor_drive", { speed: F32 }),
  brake: method("panio_motor_brake"),
  coast: method("panio_motor_coast"),
};

const BUZZER_METHODS: Methods = {
  tone: method("panio_buzzer_tone", { freq_hz: U16 }),
  off: method("panio_buzzer_off"),
  beep: { ...method("panio_buzzer_beep", { freq_hz: U16, duration_ms: DURATION }), op: BUZZER_OP },
};

const ENCODER_METHODS: Methods = {
  position: method("panio_encoder_position", {}, I32),
  reset: method("panio_encoder_reset"),
};

function ultrasonicMethods(structs: StructRegistry): Methods {
  const returns = resultOf(structs, F32);
  return {
    read: { ...method("panio_ultrasonic_read", {}, returns), op: ultrasonicOp(structs) },
  };
}

function mpu6050Methods(structs: StructRegistry): Methods {
  const op = mpu6050Op(structs);
  const reading = resultOf(structs, mpu6050Reading(structs));
  return {
    init: operation(structs, op, "panio_mpu6050_init"),
    read: { ...method("panio_mpu6050_read", {}, reading), op, resultField: "reading" },
  };
}

function ds3231Methods(structs: StructRegistry): Methods {
  const op = ds3231Op(structs);
  const reading = resultOf(structs, ds3231Time(structs));
  return {
    read: { ...method("panio_ds3231_read", {}, reading), op, resultField: "reading" },
    set: operation(structs, op, "panio_ds3231_set", TIME_FIELDS),
  };
}

function ina219Methods(structs: StructRegistry): Methods {
  const reading = resultOf(structs, ina219Reading(structs));
  return { read: { ...method("panio_ina219_read", {}, reading), op: ina219Op(structs) } };
}

function ina226Methods(structs: StructRegistry): Methods {
  const reading = resultOf(structs, ina219Reading(structs));
  return { read: { ...method("panio_ina226_read", {}, reading), op: ina226Op(structs) } };
}

function ina3221Methods(structs: StructRegistry): Methods {
  const reading = resultOf(structs, ina219Reading(structs));
  const op = ina3221Op(structs);
  return { read: { ...method("panio_ina3221_read", { channel: U8 }, reading), op } };
}

function mt6701Methods(structs: StructRegistry): Methods {
  const reading = resultOf(structs, mt6701Reading(structs));
  return { read: { ...method("panio_mt6701_read", {}, reading), op: mt6701Op(structs) } };
}

function as5600Methods(structs: StructRegistry): Methods {
  const reading = resultOf(structs, as5600Reading(structs));
  return { read: { ...method("panio_as5600_read", {}, reading), op: as5600Op(structs) } };
}

function ld2410cMethods(structs: StructRegistry): Methods {
  const reading = resultOf(structs, ld2410Reading(structs));
  return { read: { ...method("panio_ld2410c_read", {}, reading), op: ld2410cOp(structs) } };
}

function hx711Methods(structs: StructRegistry): Methods {
  const op = hx711Op(structs);
  return {
    read: {
      ...method("panio_hx711_read", {}, resultOf(structs, F32)),
      op,
      resultField: "weight",
    },
    readRaw: {
      ...method("panio_hx711_read_raw", {}, resultOf(structs, I32)),
      op,
      resultField: "raw",
    },
    tare: {
      ...operation(structs, op, "panio_hx711_tare"),
      params: [{ name: "samples", type: U8, fallback: "10" }],
    },
    setScale: method("panio_hx711_set_scale", { scale: F32 }),
    setOffset: method("panio_hx711_set_offset", { offset: I32 }),
  };
}

function ads1115Methods(structs: StructRegistry): Methods {
  const volts = resultOf(structs, F32);
  return {
    read: { ...method("panio_ads1115_read", { channel: U8 }, volts), op: ads1115Op(structs) },
  };
}

function pca9685Methods(structs: StructRegistry): Methods {
  const op = pca9685Op(structs);
  const channel = { channel: U8 };
  return {
    init: operation(structs, op, "panio_pca9685_init"),
    setDuty: operation(structs, op, "panio_pca9685_set_duty", { ...channel, duty: F32 }),
    setPulseUs: operation(structs, op, "panio_pca9685_set_pulse_us", { ...channel, us: U16 }),
  };
}

function radioCall(
  fn: string,
  returns: MethodSpec["returns"] = VOID,
  types: Readonly<Record<string, ScalarType>> = {},
): MethodSpec {
  return { ...method(fn, types, returns), takesDevice: false };
}

const URL: ParamSpec = { name: "url", type: STRING, buffer: "url_buf" };

/** The name and the key of a network, which the HAL reads while it connects. */
function network(buffer: string): readonly ParamSpec[] {
  return [
    { name: "ssid", type: STRING, buffer },
    { name: "password", type: STRING, buffer: "pass_buf", fallback: '""' },
  ];
}

function accessPointMethods(structs: StructRegistry): Methods {
  return {
    startAp: {
      fn: "panio_wifi_start_ap",
      params: [
        ...network("ap_ssid_buf"),
        { name: "channel", type: U8, fallback: "0", isOption: true },
      ],
      returns: resultOf(structs, accessPoint(structs)),
      op: wifiStartApOp(structs),
    },
    stopAp: radioCall("panio_hal_wifi_stop_ap"),
    isApActive: radioCall("panio_hal_wifi_is_ap_active", BOOL),
    apIp: radioCall("panio_hal_wifi_ap_ip", STRING),
  };
}

function wifiMethods(structs: StructRegistry): Methods {
  const http = {
    fn: "panio_wifi_http",
    returns: resultOf(structs, httpResponse(structs)),
    op: wifiHttpOp(structs),
  };
  return {
    connect: {
      fn: "panio_wifi_connect",
      params: network("ssid_buf"),
      returns: resultOf(structs, wifiConnection(structs)),
      op: wifiConnectOp(structs),
    },
    disconnect: radioCall("panio_hal_wifi_disconnect"),
    setPowerSave: radioCall("panio_hal_wifi_set_power_save", VOID, { enabled: BOOL }),
    isConnected: radioCall("panio_hal_wifi_is_connected", BOOL),
    rssi: radioCall("panio_hal_wifi_rssi", I8),
    ip: radioCall("panio_hal_wifi_ip", STRING),
    ...accessPointMethods(structs),
    httpGet: { ...http, params: [URL] },
    httpPost: {
      ...http,
      params: [
        URL,
        { name: "body", type: STRING, buffer: "tx_buf" },
        { name: "content_type", type: STRING, buffer: "ct_buf", fallback: '"text/plain"' },
      ],
    },
  };
}

function bleMethods(structs: StructRegistry): Methods {
  return {
    startAdvertising: {
      ...radioCall("panio_ble_start", resultOf(structs, VOID)),
      op: bleStartOp(structs),
    },
    stopAdvertising: radioCall("panio_hal_ble_stop_adv"),
    isConnected: radioCall("panio_hal_ble_is_connected", BOOL),
  };
}

/** Everything that waits for the other device takes texts or arrays and is lowered separately. */
const CENTRAL_METHODS: Methods = {
  disconnect: radioCall("panio_hal_ble_disconnect_central"),
  isConnected: radioCall("panio_hal_ble_central_is_connected", BOOL),
};

function serverMethods(structs: StructRegistry): Methods {
  return {
    start: operation(structs, httpStartOp(structs), "panio_http_start"),
    stop: method("panio_http_stop"),
    isRunning: method("panio_http_is_running", {}, BOOL),
    port: radioCall("panio_hal_tcp_port", U16),
  };
}

/** `bind`, `send` and `recv` are lowered separately. */
const UDP_METHODS: Methods = {
  close: method("panio_udp_close"),
  isOpen: method("panio_udp_is_open", {}, BOOL),
  port: method("panio_udp_port", {}, U16),
};

const DEVICE_METHODS: Readonly<
  Record<Exclude<ProgramDevice["kind"], HalDevice["kind"]>, (structs: StructRegistry) => Methods>
> = {
  Out: () => DIGITAL_OUT_METHODS,
  In: () => DIGITAL_IN_METHODS,
  I2cDevice: i2cDevMethods,
  SpiDevice: () => ({}),
  Led: () => LED_METHODS,
  Button: () => BUTTON_METHODS,
  NeoPixel: () => NEOPIXEL_METHODS,
  SSD1306: ssd1306Methods,
  ST7789: st7789Methods,
  GC9A01: gc9a01Methods,
  BME280: bme280Methods,
  Analog: () => ANALOG_METHODS,
  Uart: uartMethods,
  Servo: () => SERVO_METHODS,
  Motor: () => MOTOR_METHODS,
  Buzzer: () => BUZZER_METHODS,
  RotaryEncoder: () => ENCODER_METHODS,
  Ultrasonic: ultrasonicMethods,
  MPU6050: mpu6050Methods,
  DS3231: ds3231Methods,
  INA219: ina219Methods,
  INA226: ina226Methods,
  INA3221: ina3221Methods,
  HX711: hx711Methods,
  MT6701: mt6701Methods,
  AS5600: as5600Methods,
  LD2410C: ld2410cMethods,
  ADS1115: ads1115Methods,
  PCA9685: pca9685Methods,
  ...WAVE_METHODS,
  ...SIGNAL_METHODS,
  Wifi: wifiMethods,
  Ble: bleMethods,
  BleCentral: () => CENTRAL_METHODS,
  HttpServer: serverMethods,
  UdpSocket: () => UDP_METHODS,
};

function own(methods: Methods, name: string): MethodSpec | undefined {
  return Object.hasOwn(methods, name) ? methods[name] : undefined;
}

export function deviceMethod(
  structs: StructRegistry,
  device: ProgramDevice,
  name: string,
): MethodSpec | undefined {
  if (device.kind === "Led" && name === "setBrightness") {
    const frequency: ParamSpec = { name: "hz", type: U8, fallback: `${device.pwmHz}u` };
    const fn = "panio_led_set_brightness";
    return { fn, params: [...params({ duty: F32 }), frequency], returns: VOID };
  }
  const methods = isHalDevice(device)
    ? halMethods(structs, device)
    : DEVICE_METHODS[device.kind](structs);
  return own(methods, name);
}

/** Displays of any kind have one. */
export function canvasOf(device: Device): CanvasInfo | undefined {
  return "canvas" in device ? device.canvas : undefined;
}

/** What a canvas draws with when the program names no color. */
export function defaultInk({ format }: CanvasInfo): string {
  return format === "mono1" ? "1" : "0xFFFFu";
}

/** `text` and `blit` take non-scalar arguments and are lowered separately. */
export function canvasMethod(canvas: CanvasInfo, name: string): MethodSpec | undefined {
  const ink: ParamSpec = { name: "color", type: U16, fallback: defaultInk(canvas) };
  const box = params({ x: I32, y: I32, w: I32, h: I32 });
  const methods: Methods = {
    clear: {
      fn: "panio_canvas_clear",
      params: [{ ...ink, fallback: "0" }],
      returns: VOID,
    },
    pixel: {
      fn: "panio_canvas_pixel",
      params: [...params({ x: I32, y: I32 }), ink],
      returns: VOID,
    },
    getPixel: method("panio_canvas_get_pixel", { x: I32, y: I32 }, U16),
    line: {
      fn: "panio_canvas_line",
      params: [...params({ x0: I32, y0: I32, x1: I32, y1: I32 }), ink],
      returns: VOID,
    },
    rect: { fn: "panio_canvas_rect", params: [...box, ink], returns: VOID },
    fillRect: { fn: "panio_canvas_fill_rect", params: [...box, ink], returns: VOID },
    circle: {
      fn: "panio_canvas_circle",
      params: [...params({ cx: I32, cy: I32, r: I32 }), ink],
      returns: VOID,
    },
  };
  return own(methods, name);
}
