import { BOOL, F32, I32, STRING, U16, U8, VOID, resultOf } from "../ctypes.ts";
import type {
  CanvasInfo,
  Device,
  DeviceKind,
  MethodSpec,
  ParamSpec,
  ScalarType,
  StructRegistry,
  StructType,
} from "../types.ts";
import {
  NEOPIXEL_OP,
  bleStartOp,
  bme280Op,
  bme280Reading,
  httpResponse,
  ssd1306Op,
  st7789Op,
  wifiConnectOp,
  wifiConnection,
  wifiHttpOp,
} from "./structs.ts";

type Methods = Readonly<Record<string, MethodSpec>>;

function params(types: Readonly<Record<string, ScalarType>>): readonly ParamSpec[] {
  return Object.entries(types).map(([name, type]) => ({ name, type }));
}

function method(
  fn: string,
  types: Readonly<Record<string, ScalarType>> = {},
  returns: MethodSpec["returns"] = VOID,
): MethodSpec {
  return { fn, params: params(types), returns };
}

const RGBW: readonly ParamSpec[] = [
  ...params({ r: U8, g: U8, b: U8 }),
  { name: "w", type: U8, fallback: "0" },
];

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

function operation(
  structs: StructRegistry,
  op: StructType,
  fn: string,
  types: Readonly<Record<string, ScalarType>> = {},
): MethodSpec {
  return { ...method(fn, types, resultOf(structs, VOID)), op };
}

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

function radioCall(fn: string, returns: MethodSpec["returns"] = VOID): MethodSpec {
  return { ...method(fn, {}, returns), takesDevice: false };
}

const RSSI: ScalarType = { kind: "scalar", name: "i8" };
const URL: ParamSpec = { name: "url", type: STRING, buffer: "url_buf" };

function wifiMethods(structs: StructRegistry): Methods {
  const http = {
    fn: "panio_wifi_http",
    returns: resultOf(structs, httpResponse(structs)),
    op: wifiHttpOp(structs),
  };
  return {
    connect: {
      fn: "panio_wifi_connect",
      params: [
        { name: "ssid", type: STRING, buffer: "ssid_buf" },
        { name: "password", type: STRING, buffer: "pass_buf", fallback: '""' },
      ],
      returns: resultOf(structs, wifiConnection(structs)),
      op: wifiConnectOp(structs),
    },
    disconnect: radioCall("panio_hal_wifi_disconnect"),
    isConnected: radioCall("panio_hal_wifi_is_connected", BOOL),
    rssi: radioCall("panio_hal_wifi_rssi", RSSI),
    ip: radioCall("panio_hal_wifi_ip", STRING),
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

const DEVICE_METHODS: Readonly<Record<DeviceKind, (structs: StructRegistry) => Methods>> = {
  Led: () => LED_METHODS,
  Button: () => BUTTON_METHODS,
  NeoPixel: () => NEOPIXEL_METHODS,
  SSD1306: ssd1306Methods,
  ST7789: st7789Methods,
  BME280: bme280Methods,
  Wifi: wifiMethods,
  Ble: bleMethods,
};

function own(methods: Methods, name: string): MethodSpec | undefined {
  return Object.hasOwn(methods, name) ? methods[name] : undefined;
}

export function deviceMethod(
  structs: StructRegistry,
  device: Device,
  name: string,
): MethodSpec | undefined {
  if (device.kind === "Led" && name === "setBrightness") {
    const frequency: ParamSpec = { name: "hz", type: U8, fallback: `${device.pwmHz}u` };
    const fn = "panio_led_set_brightness";
    return { fn, params: [...params({ duty: F32 }), frequency], returns: VOID };
  }
  return own(DEVICE_METHODS[device.kind](structs), name);
}

export function canvasOf(device: Device): CanvasInfo | undefined {
  return "width" in device
    ? { width: device.width, height: device.height, mono1: device.kind === "SSD1306" }
    : undefined;
}

/** `text` and `blit` take non-scalar arguments and are lowered separately. */
export function canvasMethod({ mono1 }: CanvasInfo, name: string): MethodSpec | undefined {
  const ink: ParamSpec = { name: "color", type: U16, fallback: mono1 ? "1" : "0xFFFFu" };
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
