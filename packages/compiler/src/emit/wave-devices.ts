import type { WaveDevice } from "../drivers/wave-methods.ts";
import {
  AP33772S,
  AT24C32,
  BM8563,
  BMP085,
  DS1307,
  ILI9341,
  ILI9486,
  IP236X,
  MAX7219,
  MAX_PDOS,
  MLX90393,
  MMC5603,
  MPU9AXIS,
  RC522,
  REGS,
  SHIFT_IN,
  SHIFT_OUT,
  SSD1680,
  ST7735S,
  SW2303,
  XPT2046,
  fixedPdo,
  fusb302,
} from "../drivers/wave-structs.ts";
import type {
  At24c32Device,
  CanvasInfo,
  Codegen,
  Fusb302Device,
  Ip236xDevice,
  Max7219Device,
  PlainChipDevice,
  Rc522Device,
  ShiftInDevice,
  ShiftOutDevice,
  StaticObject,
  StructType,
  Xpt2046Device,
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

/* ---- Displays ---- */

type WavePanel = Extract<WaveDevice, { readonly canvas: CanvasInfo }>;

/** What a panel has besides its canvas, its bus and its pins. */
function panelState(device: WavePanel): DeviceState {
  switch (device.kind) {
    case "ST7735S": {
      const { xOffset, yOffset, bgr } = device;
      return [ST7735S, { x_offset: xOffset, y_offset: yOffset, bgr }];
    }
    case "ILI9341": {
      return [ILI9341, {}];
    }
    case "ILI9486": {
      return [ILI9486, { shift16: device.busMode === "shift16" }];
    }
    default: {
      return [SSD1680, { busy_pin: device.busyPin }];
    }
  }
}

/** Some panels get their pixels in another form than the canvas has. */
function panelBuffers(device: WavePanel): readonly StaticObject[] {
  const { width } = device.canvas;
  if (device.kind === "ILI9486" && device.busMode === "spi8") {
    return [buffer(device, "tx", 3 * width, "transmit buffer")];
  }
  return device.kind === "SSD1680"
    ? [buffer(device, "tx", 8 * Math.ceil(width / 8), "transmit buffer")]
    : [];
}

function panelObjects(device: WavePanel): readonly StaticObject[] {
  const { bus, canvas, frequencyHz, wiring } = device;
  const { sck, mosi, dc, cs = NO_PIN, rst = NO_PIN } = wiring;
  const pixels = framebuffer(device, canvas);
  const buffers = panelBuffers(device);
  const [type, own] = panelState(device);
  const values = {
    canvas: canvasValue(canvas, pixels),
    ...Object.fromEntries(buffers.map(({ name }) => ["tx", name])),
    freq_hz: `${frequencyHz}u`,
    bus: bus.id,
    sck,
    mosi,
    cs,
    dc,
    rst,
    ...own,
  };
  return [pixels, ...buffers, deviceObject(device, type, values)];
}

function max7219Objects(device: Max7219Device): readonly StaticObject[] {
  const { bus, cascaded, frequencyHz, intensity, wiring } = device;
  const { sck, mosi, cs = NO_PIN } = wiring;
  const rows = buffer(device, "rows", 8 * cascaded, "rows");
  const tx = buffer(device, "tx", 2 * cascaded, "transmit buffer");
  const pins = { bus: bus.id, sck, mosi, cs };
  const buffers = { rows: rows.name, tx: tx.name, freq_hz: `${frequencyHz}u` };
  return [rows, tx, deviceObject(device, MAX7219, { ...buffers, cascaded, intensity, ...pins })];
}

/* ---- Other SPI chips ---- */

function duplexValues({ bus, frequencyHz, wiring }: Rc522Device | Xpt2046Device): Values {
  const { sck, mosi, miso = NO_PIN, cs = NO_PIN } = wiring;
  return { freq_hz: `${frequencyHz}u`, bus: bus.id, sck, mosi, miso, cs };
}

function duplexState(device: Rc522Device | Xpt2046Device): DeviceState {
  const values = duplexValues(device);
  if (device.kind === "RC522") {
    return [RC522, { ...values, rst: device.rst ?? NO_PIN }];
  }
  const { irq = NO_PIN, pressureThreshold } = device;
  return [XPT2046, { ...values, threshold: pressureThreshold, irq }];
}

/* ---- I2C chips ---- */

const PLAIN_CHIPS: Readonly<Record<PlainChipDevice["kind"], StructType>> = {
  DS1307,
  BM8563,
  MMC5603,
  MLX90393,
  MPU6500: REGS,
  MPU6886: REGS,
  MPU9250: MPU9AXIS,
  MPU9255: MPU9AXIS,
  FT6336U: REGS,
  ADXL345: REGS,
  QMC5883L: REGS,
  ITG3205: REGS,
  BMP085,
  AP33772S,
  SW2303,
};

/** Some sensors keep more than their registers, whose state is a struct of its own then. */
function plainChipState({ kind, i2c }: PlainChipDevice): DeviceState {
  const type = PLAIN_CHIPS[kind];
  const values = i2cValues(i2c);
  const isNested = type.fields.some(({ name }) => name === "regs");
  return [type, isNested ? { regs: initializer(values) } : values];
}

/** As the driver numbers them. */
const CHARGERS: Readonly<Record<Ip236xDevice["kind"], number>> = {
  IP2368: 0,
  IP2366: 1,
  IP2363: 2,
  IP2369: 3,
};

function chargerState({ i2c, intPin, kind }: Ip236xDevice): DeviceState {
  return [IP236X, { ...i2cValues(i2c), int_pin: intPin ?? NO_PIN, chip: CHARGERS[kind] }];
}

function isCharger(device: WaveDevice): device is Ip236xDevice {
  return Object.hasOwn(CHARGERS, device.kind);
}

function at24c32Objects(device: At24c32Device): readonly StaticObject[] {
  const { bufferBytes, i2c } = device;
  const bytes = buffer(device, "buf", bufferBytes + 2, "transfer buffer");
  const values = { buf: bytes.name, buf_cap: bufferBytes, ...i2cValues(i2c) };
  return [bytes, deviceObject(device, AT24C32, values)];
}

/** Only a program that reads the capabilities needs room for them. */
function fusb302Objects(device: Fusb302Device, codegen: Codegen): readonly StaticObject[] {
  const { structs } = codegen.analysis.project;
  const values = i2cValues(device.i2c);
  if (!codegen.snippets.has("panio_fusb302_read_capabilities")) {
    return [deviceObject(device, fusb302(structs), values)];
  }
  const pdos = buffer(device, "pdos", MAX_PDOS, "capabilities", fixedPdo(structs));
  const header = `{${pdos.name}, 0, ${MAX_PDOS}, 0, PANIO_ARR_UNWATCHED}`;
  return [pdos, deviceObject(device, fusb302(structs), { pdos: header, ...values })];
}

/* ---- Shift registers ---- */

function shiftState(device: ShiftInDevice | ShiftOutDevice): DeviceState {
  const { data, clock, bitOrder } = device;
  const values = { data, clock, lsb_first: bitOrder === "lsb" };
  return device.kind === "ShiftIn"
    ? [SHIFT_IN, { ...values, load: device.load }]
    : [SHIFT_OUT, { ...values, latch: device.latch ?? NO_PIN }];
}

/* ---- Devices ---- */

/** Devices that need nothing but their own state. */
type PlainDevice = Exclude<WaveDevice, WavePanel | At24c32Device | Fusb302Device | Max7219Device>;

function stateOf(device: PlainDevice): DeviceState {
  if ("wiring" in device) {
    return duplexState(device);
  }
  if ("clock" in device) {
    return shiftState(device);
  }
  return isCharger(device) ? chargerState(device) : plainChipState(device);
}

export function waveObjects(device: WaveDevice, codegen: Codegen): readonly StaticObject[] {
  if ("canvas" in device) {
    return panelObjects(device);
  }
  switch (device.kind) {
    case "MAX7219": {
      return max7219Objects(device);
    }
    case "AT24C32": {
      return at24c32Objects(device);
    }
    case "FUSB302": {
      return fusb302Objects(device, codegen);
    }
    default: {
      return [deviceObject(device, ...stateOf(device))];
    }
  }
}
