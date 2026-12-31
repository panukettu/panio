import type { HttpServerMethod } from "@0xp/panio/hal";

import {
  BLE_ERROR,
  BOOL,
  CHAR,
  DURATION,
  ERROR,
  F32,
  I16,
  I32,
  SIZE,
  SLICE,
  STRING,
  SYMBOL,
  TCP_ERROR,
  U16,
  U32,
  U8,
  UDP_ERROR,
  VOID,
  WIFI_ERROR,
  arrayPointer,
  headerOf,
  internStruct,
  pointerTo,
  resultOf,
  unionOf,
} from "../ctypes.ts";
import type {
  ArrayType,
  CType,
  Field,
  HttpServerDevice,
  PointerType,
  ScalarType,
  StructRegistry,
  StructType,
  UartDevice,
  UdpSocketDevice,
  WifiDevice,
} from "../types.ts";

/** `init` is copied into the transmit buffer, which must hold it even for narrow panels. */
export const SSD1306_MIN_TX = 27;

export function fieldsOf(types: Readonly<Record<string, CType>>): readonly Field[] {
  return Object.entries(types).map(([name, type]) => ({ name, type }));
}

export function struct(name: string, types: Readonly<Record<string, CType>>): StructType {
  return { kind: "struct", role: "record", name: `panio_${name}_t`, fields: fieldsOf(types) };
}

function pointer(declaration: string): PointerType {
  return { kind: "pointer", declaration };
}

export function bytes(length: number, element: CType = U8): ArrayType {
  return { kind: "array", element, length };
}

export const DATA = pointer("uint8_t *$");
export const BYTES = pointer("const uint8_t *$");
export const CHARS = pointer("char *$");
const RT = pointer("panio_rt_t *$");

export const TRANSFER = { err: ERROR, step: U8, retries: U8 };

export const CANVAS = struct("canvas", { data: DATA, width: I16, height: I16, mono1: BOOL });

export const DIGITAL_OUT = struct("digital_out", { pin: U8, level: BOOL });

export const DIGITAL_IN = struct("digital_in", {
  rt: RT,
  emit: pointer("void (*$)(bool level)"),
  pin: U8,
  active_low: BOOL,
});

export const LED = struct("led", { pin: U8, active_low: BOOL, on: BOOL, pwm_active: BOOL });

export const BUTTON = struct("button", {
  rt: RT,
  emit: pointer("void (*$)(uint8_t event)"),
  last_ms: U32,
  debounce_ms: U16,
  long_press_ms: U16,
  pin: U8,
  task: U8,
  phase: U8,
  active_low: BOOL,
  pressed: BOOL,
  has_event: BOOL,
});

export const NEOPIXEL = struct("neopixel", {
  pixels: DATA,
  count: U16,
  pin: U8,
  order: U8,
  channels: U8,
});

export const SSD1306 = struct("ssd1306", {
  canvas: CANVAS,
  tx: DATA,
  bus: U8,
  address: U8,
  busy: BOOL,
});

export const ST7789 = struct("st7789", {
  canvas: CANVAS,
  freq_hz: U32,
  x_offset: U16,
  y_offset: U16,
  args: bytes(4),
  command: U8,
  bus: U8,
  mode: U8,
  sck: U8,
  mosi: U8,
  cs: U8,
  dc: U8,
  rst: U8,
  bl: U8,
  busy: BOOL,
});

export const GC9A01 = struct("gc9a01", {
  canvas: CANVAS,
  freq_hz: U32,
  args: bytes(4),
  command: U8,
  bus: U8,
  sck: U8,
  mosi: U8,
  cs: U8,
  dc: U8,
  rst: U8,
  busy: BOOL,
});

export const BME280 = struct("bme280", {
  t1: U16,
  t2: I16,
  t3: I16,
  p1: U16,
  p2_9: bytes(8, I16),
  h2: I16,
  h4: I16,
  h5: I16,
  h1: U8,
  h3: U8,
  h6: { kind: "scalar", name: "i8" },
  bus: U8,
  address: U8,
  ready: BOOL,
  tx: bytes(8),
  rx: bytes(33),
});

export const NEOPIXEL_OP = struct("neopixel_op", { started: BOOL, retries: U8 });

export function ssd1306Op(structs: StructRegistry): StructType {
  const result = resultOf(structs, VOID);
  return struct("ssd1306_op", { ...TRANSFER, result, value: U8, on: BOOL });
}

export function st7789Op(structs: StructRegistry): StructType {
  return struct("st7789_op", {
    data: pointer("const uint8_t *$"),
    len: SIZE,
    err: ERROR,
    result: resultOf(structs, VOID),
    step: U8,
    phase: U8,
    settle_ms: U8,
    retries: U8,
  });
}

export function gc9a01Op(structs: StructRegistry): StructType {
  return struct("gc9a01_op", {
    data: BYTES,
    len: U16,
    cursor: U16,
    err: ERROR,
    result: resultOf(structs, VOID),
    step: U8,
    phase: U8,
    settle_ms: U8,
    retries: U8,
    left: U8,
  });
}

export function bme280Reading(structs: StructRegistry): StructType {
  return internStruct(structs, "record", "Bme280Reading", [
    { name: "temperatureC", type: F32 },
    { name: "pressurePa", type: F32 },
    { name: "humidityPct", type: F32 },
  ]);
}

export function bme280Op(structs: StructRegistry): StructType {
  return struct("bme280_op", {
    reading: resultOf(structs, bme280Reading(structs)),
    err: ERROR,
    result: resultOf(structs, VOID),
    step: U8,
  });
}

/* ---- Radios ---- */

/** The longest SSID and WPA key that 802.11 allows. */
const MAX_SSID_BYTES = 32;
const MAX_KEY_BYTES = 64;
const MAX_CONTENT_TYPE_BYTES = 64;

function text(length: number): ArrayType {
  return bytes(length + 1, CHAR);
}

/** `busy` while the HAL uses the buffers; `cut` when a text for the next operation did not fit. */
export function wifiStruct({ rxBytes, txBytes, urlBytes }: WifiDevice): StructType {
  return struct("wifi", {
    rx_buf: text(rxBytes),
    tx_buf: text(txBytes),
    url_buf: text(urlBytes),
    ct_buf: text(MAX_CONTENT_TYPE_BYTES),
    ssid_buf: text(MAX_SSID_BYTES),
    ap_ssid_buf: text(MAX_SSID_BYTES),
    pass_buf: text(MAX_KEY_BYTES),
    busy: BOOL,
    cut: BOOL,
  });
}

const WIFI_CALL = struct("wifi_call", { err: WIFI_ERROR, started: BOOL });

export function wifiConnection(structs: StructRegistry): StructType {
  return internStruct(structs, "record", "WifiConnection", [
    { name: "ip", type: STRING },
    { name: "rssi", type: { kind: "scalar", name: "i8" } },
  ]);
}

export function accessPoint(structs: StructRegistry): StructType {
  return internStruct(structs, "record", "WifiAccessPoint", [
    { name: "ssid", type: STRING },
    { name: "ip", type: STRING },
    { name: "channel", type: U8 },
  ]);
}

export function httpResponse(structs: StructRegistry): StructType {
  return internStruct(structs, "record", "HttpResponse", [
    { name: "body", type: STRING },
    { name: "length", type: U16 },
    { name: "status", type: U16 },
  ]);
}

export function wifiConnectOp(structs: StructRegistry): StructType {
  return struct("wifi_connect_op", {
    result: resultOf(structs, wifiConnection(structs)),
    ssid: STRING,
    password: STRING,
    call: WIFI_CALL,
  });
}

export function wifiStartApOp(structs: StructRegistry): StructType {
  return struct("wifi_start_ap_op", {
    result: resultOf(structs, accessPoint(structs)),
    ssid: STRING,
    password: STRING,
    channel: U8,
    call: WIFI_CALL,
  });
}

export function wifiHttpOp(structs: StructRegistry): StructType {
  return struct("wifi_http_op", {
    result: resultOf(structs, httpResponse(structs)),
    url: STRING,
    body: STRING,
    content_type: STRING,
    call: WIFI_CALL,
  });
}

/* ---- HTTP server ---- */

/** In the order of `panio_http_server_method_t`. */
export const HTTP_METHODS: readonly HttpServerMethod[] = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
];

function pointerToConst(target: StructType): PointerType {
  return { ...pointerTo(target), declaration: `const ${target.name} *$` };
}

const HTTP_REQUEST: StructType = {
  ...struct("http_req", {
    rx_buf: DATA,
    rx_cap: U16,
    rx_len: U16,
    header_len: U16,
    content_length: U16,
    method: ERROR,
    url: SLICE,
    path: SLICE,
    query: SLICE,
    headers: SLICE,
    body: SLICE,
    connection_close: BOOL,
    connection_upgrade: BOOL,
    received: U16,
    err: TCP_ERROR,
  }),
  isExternal: true,
};

const HTTP_SEND: StructType = {
  ...struct("http_send", { data: BYTES, remaining: SIZE, flags: U8, err: TCP_ERROR }),
  isExternal: true,
};

const WS: StructType = {
  ...struct("ws", {
    data: DATA,
    cap: SIZE,
    len: SIZE,
    reply: bytes(127),
    reply_len: U8,
    header: bytes(14),
    used: U8,
    fragment: U8,
    frame_len: SIZE,
    offset: SIZE,
  }),
  isExternal: true,
};

/** Route parameters and decoded query values. */
const HTTP_SCRATCH_BYTES = 512;
const HTTP_HEADER_BYTES = 256;
/** What the frame of a chunk or a WebSocket message adds to its buffer. */
export const RX_FRAMING_BYTES = 16;
export const TX_FRAMING_BYTES = 10;
/** The longest head of a stream and its NUL: status 431, an event stream and full headers. */
const STREAM_HEAD_BYTES = 384;

/** What only some programs keep for each connection. */
export interface HttpExtras {
  readonly hasHeaders: boolean;
  readonly paramCount: number;
  readonly hasSockets: boolean;
  /** Set where binary messages stay in the buffer, which they need a header for. */
  readonly borrowsBytes: boolean;
  readonly frames: readonly Field[];
}

const SOCKET_FIELDS = { ws: WS, ws_pos: U16, ws_size: U16, ws_delivered: BOOL };

function extraFields(extras: HttpExtras) {
  const { hasHeaders, paramCount, hasSockets, borrowsBytes, frames } = extras;
  return {
    ...(hasSockets && SOCKET_FIELDS),
    ...(borrowsBytes && { ws_bin_hdr: headerOf(U8) }),
    ...(hasHeaders && { header_buf: bytes(HTTP_HEADER_BYTES, CHAR) }),
    ...(paramCount > 0 && { params: bytes(paramCount, SLICE) }),
    ...(frames.length > 0 && { route_frame: { kind: "union", fields: frames } as const }),
  };
}

export function httpConnection(
  { rxBufferSize, txBufferSize }: HttpServerDevice,
  extras: HttpExtras,
): StructType {
  return struct("http_conn", {
    req: HTTP_REQUEST,
    send: HTTP_SEND,
    headers: STRING,
    content_type: STRING,
    etag: STRING,
    body: BYTES,
    body_len: SIZE,
    err: TCP_ERROR,
    ...extraFields(extras),
    status: U16,
    scratch_pos: U16,
    query_pos: U16,
    drained: U16,
    slot: U8,
    phase: U8,
    handler: U8,
    drains: U8,
    send_flags: U8,
    active: BOOL,
    is_started: BOOL,
    is_gzip: BOOL,
    is_chunked: BOOL,
    is_live: BOOL,
    send_failed: BOOL,
    cut: BOOL,
    rx_buf: bytes(rxBufferSize + RX_FRAMING_BYTES),
    tx_buf: bytes(Math.max(txBufferSize + TX_FRAMING_BYTES, STREAM_HEAD_BYTES), CHAR),
    scratch: bytes(HTTP_SCRATCH_BYTES, CHAR),
  });
}

export const HTTP_ROUTE = struct("http_route", {
  segments: pointer("const char *const *$"),
  allow: STRING,
  handlers: bytes(HTTP_METHODS.length),
  segment_count: U8,
  param_count: U8,
  /** The handler for WebSockets, or 0. */
  socket: U8,
});

export const HTTP_ASSET = struct("http_asset", {
  segments: pointer("const char *const *$"),
  content_type: STRING,
  etag: STRING,
  data: BYTES,
  len: U32,
  segment_count: U8,
  is_directory: BOOL,
  is_gzip: BOOL,
});

/** What the server serves, all of it in flash but the connections. */
export function httpApp(connection: StructType): StructType {
  return struct("http_app", {
    conns: pointerTo(connection),
    routes: pointerToConst(HTTP_ROUTE),
    assets: pointerToConst(HTTP_ASSET),
    run: pointer(`panio_poll_t (*$)(${connection.name} *conn, const panio_ctx_t *ctx)`),
    poll: pointer("panio_poll_fn_t $"),
    route_count: U16,
    asset_count: U16,
    port: U16,
    rx_cap: U16,
    conn_count: U8,
  });
}

export function httpServer(app: StructType): StructType {
  return struct("http_server", { app: pointerToConst(app), running: BOOL, live_streams: U8 });
}

export function httpStartOp(structs: StructRegistry): StructType {
  return struct("http_start_op", { result: resultOf(structs, VOID) });
}

/** What `write` and `send` keep while a piece of a response goes out. */
export function httpWriteOp(structs: StructRegistry): StructType {
  return struct("http_write_op", {
    result: resultOf(structs, VOID),
    is_split: BOOL,
    is_idle: BOOL,
  });
}

/** What a WebSocket sends after it has looked at what the client has sent. */
export function httpWsSendOp(structs: StructRegistry): StructType {
  return struct("http_ws_send_op", {
    write: httpWriteOp(structs),
    size: U16,
    kind: U8,
    step: U8,
    is_cut: BOOL,
  });
}

/** `WsMessage`, whose text and bytes belong to the connection unless the program has a heap. */
function wsMessage(structs: StructRegistry, text: ScalarType): StructType {
  const variants = [
    { tags: ["text"], data: text },
    { tags: ["binary"], data: arrayPointer(U8) },
  ].map(({ tags, data }) => {
    const fields = fieldsOf({ data, kind: SYMBOL });
    return { tags, record: internStruct(structs, "record", "WsMessage", fields) };
  });
  return unionOf(structs, "union_WsMessage", { tag: "kind", variants });
}

/** What `receive` keeps while it waits for the rest of a message. */
export function httpWsReceiveOp(structs: StructRegistry, text: ScalarType): StructType {
  return struct("http_ws_receive_op", {
    result: resultOf(structs, wsMessage(structs, text)),
    deadline_ms: U32,
    step: U8,
    has_deadline: BOOL,
    has_read: BOOL,
    is_idle: BOOL,
    is_text: BOOL,
  });
}

/* ---- UDP ---- */

/** The longest IPv4 address and its NUL. */
const IP_BYTES = 16;

/** `PANIO_MAX_TASKS` of every board with Wi-Fi. */
const UDP_TASKS = 16;

/** `ip` is the sender of the last packet that each task got, for strings that borrow it. */
export function udpSocket(lendsSenders: boolean): StructType {
  return struct("udp", {
    rx: DATA,
    port: U16,
    max_packet: U16,
    depth: U8,
    slot: U8,
    ...(lendsSenders && { ip: bytes(UDP_TASKS, bytes(IP_BYTES, CHAR)) }),
  });
}

/** `waits` until the HAL has woken the task, which it does once for each call that it accepts. */
const UDP_CALL = struct("udp_call", { err: UDP_ERROR, refused: ERROR, waits: BOOL });

export function udpSendOp(structs: StructRegistry): StructType {
  return struct("udp_send_op", { result: resultOf(structs, VOID), call: UDP_CALL });
}

/** `text` is the type of all strings that the program gets. */
export function udpPacket(structs: StructRegistry, text: ScalarType): StructType {
  const fields = fieldsOf({ ip: text, port: U16, length: U16 });
  return internStruct(structs, "record", "UdpPacket", fields);
}

function udpRecvOp(structs: StructRegistry, text: ScalarType): StructType {
  return struct("udp_recv_op", {
    result: resultOf(structs, udpPacket(structs, text)),
    call: UDP_CALL,
    len: U16,
    port: U16,
    ip: bytes(IP_BYTES, CHAR),
  });
}

/** The operation together with the packet, which is as long as the socket allows. */
export function udpPacketFrame(
  structs: StructRegistry,
  text: ScalarType,
  { cName, maxPacketSize }: UdpSocketDevice,
): StructType {
  const op = udpRecvOp(structs, text);
  return struct(`${cName}_packet`, { op, bytes: bytes(maxPacketSize) });
}

export function bleStartOp(structs: StructRegistry): StructType {
  return struct("ble_start_op", {
    result: resultOf(structs, VOID),
    err: BLE_ERROR,
    started: BOOL,
  });
}

export const BLE_CHAR_DEF: StructType = {
  ...struct("ble_char_def", { service_uuid: STRING, uuid: STRING, props: U8, max_len: U16 }),
  isExternal: true,
};

/* ---- Analog, serial and PWM ---- */

export const ANALOG = struct("analog", { pin: U8, samples: U8 });

export const ANALOG_OP = struct("analog_op", {
  sum: U32,
  sample: U16,
  result: U16,
  ratio: F32,
  done: U8,
  retries: U8,
  err: ERROR,
});

export const UART = struct("uart", {
  rx_buf: DATA,
  line_buf: pointer("char *$"),
  tx_buf: pointer("char *$"),
  baud: U32,
  rx_cap: U16,
  head: U16,
  count: U16,
  bus: U8,
  tx: U8,
  rx: U8,
  tx_busy: BOOL,
  rx_busy: BOOL,
  cut: BOOL,
  discard_line: BOOL,
});

export function uartWriteOp(structs: StructRegistry): StructType {
  return struct("uart_write_op", {
    err: ERROR,
    started: BOOL,
    value: U8,
    result: resultOf(structs, VOID),
  });
}

function uartTextOp(structs: StructRegistry): StructType {
  return struct("uart_text_op", { write: uartWriteOp(structs), bytes: DATA, len: U16 });
}

/** The operation together with its own copy of the text, which is as long as `device` allows. */
export function uartTextFrame(structs: StructRegistry, { cName, txBytes }: UartDevice): StructType {
  return struct(`${cName}_text`, { op: uartTextOp(structs), bytes: bytes(txBytes) });
}

export function uartReadOp(structs: StructRegistry): StructType {
  return struct("uart_read_op", {
    err: ERROR,
    started: BOOL,
    length: U16,
    byte: resultOf(structs, U8),
    line: resultOf(structs, STRING),
  });
}

export const LD2410C = struct("ld2410c", {
  baud: U32,
  bus: U8,
  tx: U8,
  rx: U8,
  frame: bytes(48),
  len: U8,
  busy: BOOL,
});

export function ld2410Reading(structs: StructRegistry): StructType {
  const fields = {
    targetState: U8,
    movingDistanceCm: U16,
    movingEnergy: U8,
    stationaryDistanceCm: U16,
    stationaryEnergy: U8,
    detectionDistanceCm: U16,
  };
  return internStruct(structs, "record", "Ld2410Reading", fieldsOf(fields));
}

export function ld2410cOp(structs: StructRegistry): StructType {
  return struct("ld2410c_op", {
    err: ERROR,
    received: U16,
    started: BOOL,
    result: resultOf(structs, ld2410Reading(structs)),
  });
}

export const SERVO = struct("servo", {
  min_us: U16,
  max_us: U16,
  range_deg: U16,
  pin: U8,
  attached: BOOL,
});

export const MOTOR = struct("motor", {
  freq_hz: U32,
  pwm_pin: U8,
  in1: U8,
  in2: U8,
  inverted: BOOL,
  configured: BOOL,
});

export const BUZZER = struct("buzzer", { generation: U32, duty: U16, pin: U8 });

export const BUZZER_OP = struct("buzzer_op", {
  generation: U32,
  duration_ms: DURATION,
  freq_hz: U16,
  started: BOOL,
});

/* ---- Inputs ---- */

export const ENCODER = struct("encoder", {
  rt: RT,
  emit: pointer("void (*$)(int32_t delta)"),
  position: I32,
  accum: I16,
  steps_per_detent: U8,
  pin_a: U8,
  pin_b: U8,
  state: U8,
  reversed: BOOL,
});

export const ULTRASONIC = struct("ultrasonic", {
  rt: RT,
  max_us: U16,
  rise_us: U16,
  fall_us: U16,
  trigger: U8,
  echo: U8,
  active_task: U8,
  phase: U8,
});

export function ultrasonicOp(structs: StructRegistry): StructType {
  return struct("ultrasonic_op", { result: resultOf(structs, F32) });
}

/* ---- Load cells ---- */

export const HX711 = struct("hx711", {
  scale: F32,
  offset: I32,
  dout: U8,
  sck: U8,
  gain_pulses: U8,
  gain_set: BOOL,
});

export function hx711Op(structs: StructRegistry): StructType {
  return struct("hx711_op", {
    raw: resultOf(structs, I32),
    weight: resultOf(structs, F32),
    result: resultOf(structs, VOID),
    sum: I32,
    err: ERROR,
    polls: U8,
    taken: U8,
    samples: U8,
  });
}

/* ---- Raw buses ---- */

const DEVICE_BUFFERS = { tx_buf: DATA, rx_buf: DATA };

export const I2C_DEV = struct("i2c_dev", {
  ...DEVICE_BUFFERS,
  buf_cap: U16,
  bus: U8,
  address: U8,
  busy: BOOL,
});

export function i2cDevOp(structs: StructRegistry): StructType {
  return struct("i2c_dev_op", {
    tx: BYTES,
    rx: DATA,
    tx_len: U16,
    rx_len: U16,
    ...TRANSFER,
    result: resultOf(structs, VOID),
    tx_flash: BOOL,
  });
}

export function i2cRegOp(structs: StructRegistry): StructType {
  return struct("i2c_reg_op", {
    ...TRANSFER,
    reg: U8,
    value: U8,
    tx: bytes(2),
    byte: resultOf(structs, U8),
    result: resultOf(structs, VOID),
  });
}

export const SPI_DEV = struct("spi_dev", {
  ...DEVICE_BUFFERS,
  freq_hz: U32,
  buf_cap: U16,
  bus: U8,
  mosi: U8,
  miso: U8,
  sck: U8,
  cs: U8,
  mode: U8,
  busy: BOOL,
});

export function spiDevOp(structs: StructRegistry): StructType {
  return struct("spi_dev_op", {
    tx: BYTES,
    rx: DATA,
    len: U16,
    ...TRANSFER,
    result: resultOf(structs, VOID),
    tx_flash: BOOL,
  });
}

/* ---- I2C chips ---- */

export const MPU6050 = struct("mpu6050", {
  bus: U8,
  address: U8,
  accel_sel: U8,
  gyro_sel: U8,
  ready: BOOL,
});

export function mpu6050Reading(structs: StructRegistry): StructType {
  const accel = { accelX: F32, accelY: F32, accelZ: F32 };
  const gyro = { gyroX: F32, gyroY: F32, gyroZ: F32 };
  const fields = fieldsOf({ ...accel, temperatureC: F32, ...gyro });
  return internStruct(structs, "record", "Mpu6050Reading", fields);
}

export function mpu6050Op(structs: StructRegistry): StructType {
  return struct("mpu6050_op", {
    ...TRANSFER,
    tx: bytes(2),
    rx: bytes(14),
    result: resultOf(structs, VOID),
    reading: resultOf(structs, mpu6050Reading(structs)),
  });
}

export const DS3231 = struct("ds3231", { bus: U8, address: U8 });

export const TIME_FIELDS = { year: U16, month: U8, day: U8, hours: U8, minutes: U8, seconds: U8 };

export function ds3231Time(structs: StructRegistry): StructType {
  return internStruct(structs, "record", "Ds3231Time", fieldsOf(TIME_FIELDS));
}

export function ds3231Op(structs: StructRegistry): StructType {
  return struct("ds3231_op", {
    ...TRANSFER,
    ...TIME_FIELDS,
    tx: bytes(8),
    rx: bytes(7),
    result: resultOf(structs, VOID),
    reading: resultOf(structs, ds3231Time(structs)),
  });
}

export const INA219 = struct("ina219", { shunt_ohms: F32, bus: U8, address: U8 });

export function ina219Reading(structs: StructRegistry): StructType {
  const fields = { busVolts: F32, shuntVolts: F32, currentAmps: F32, powerWatts: F32 };
  return internStruct(structs, "record", "Ina219Reading", fieldsOf(fields));
}

export function ina219Op(structs: StructRegistry): StructType {
  return struct("ina219_op", {
    ...TRANSFER,
    tx: bytes(1),
    rx: bytes(2),
    result: resultOf(structs, ina219Reading(structs)),
  });
}

/** Both chips read the shunt and the bus voltage in the same steps. */
const POWER_TRANSFER = { ...TRANSFER, tx: bytes(3), rx: bytes(2) };

export const INA226 = struct("ina226", { shunt_ohms: F32, bus: U8, address: U8, state: U8 });

export function ina226Op(structs: StructRegistry): StructType {
  const result = resultOf(structs, ina219Reading(structs));
  return struct("ina226_op", { ...POWER_TRANSFER, result });
}

export const INA3221 = struct("ina3221", {
  shunt_ohms: bytes(3, F32),
  bus: U8,
  address: U8,
  state: U8,
});

export function ina3221Op(structs: StructRegistry): StructType {
  const result = resultOf(structs, ina219Reading(structs));
  return struct("ina3221_op", { ...POWER_TRANSFER, channel: U8, result });
}

export const MT6701 = struct("mt6701", { bus: U8, address: U8 });

export function mt6701Reading(structs: StructRegistry): StructType {
  const fields = fieldsOf({ raw: U16, degrees: F32 });
  return internStruct(structs, "record", "Mt6701Reading", fields);
}

export function mt6701Op(structs: StructRegistry): StructType {
  const result = resultOf(structs, mt6701Reading(structs));
  return struct("mt6701_op", { ...TRANSFER, tx: bytes(1), rx: bytes(2), result });
}

export const AS5600 = struct("as5600", { bus: U8, address: U8 });

export function as5600Reading(structs: StructRegistry): StructType {
  const magnet = { magnetDetected: BOOL, magnetTooWeak: BOOL, magnetTooStrong: BOOL };
  const fields = fieldsOf({ raw: U16, degrees: F32, ...magnet });
  return internStruct(structs, "record", "As5600Reading", fields);
}

export function as5600Op(structs: StructRegistry): StructType {
  const result = resultOf(structs, as5600Reading(structs));
  return struct("as5600_op", { ...TRANSFER, tx: bytes(1), rx: bytes(3), result });
}

export const ADS1115 = struct("ads1115", { range_mv: U16, bus: U8, address: U8, busy: BOOL });

export function ads1115Op(structs: StructRegistry): StructType {
  return struct("ads1115_op", {
    ...TRANSFER,
    tx: bytes(3),
    rx: bytes(2),
    channel: U8,
    polls: U8,
    result: resultOf(structs, F32),
  });
}

export const PCA9685 = struct("pca9685", {
  freq_hz: U32,
  bus: U8,
  address: U8,
  prescale: U8,
  ready: BOOL,
});

export function pca9685Op(structs: StructRegistry): StructType {
  return struct("pca9685_op", {
    ...TRANSFER,
    tx: bytes(5),
    channel: U8,
    duty: F32,
    us: U16,
    result: resultOf(structs, VOID),
  });
}
