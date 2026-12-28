import type {
  At24c32Device,
  BitOrder,
  CanvasInfo,
  Device,
  Ili9486BusMode,
  Ip236xDevice,
  PixelFormat,
  PlainChipDevice,
} from "../types.ts";
import { panelWiring, plainChip } from "./bus-devices.ts";
import {
  type DeviceContext,
  argument,
  boolOption,
  choice,
  deviceBase,
  hzOption,
  intOption,
  option,
} from "./options.ts";
import { claim, i2cWiring, spiWiring, wired } from "./wiring.ts";

const MAX_U16 = 0xff_ff;
const SLOW_I2C_HZ = 100_000;

/** The pixels in the RAM of an ST7735S, of which a panel shows a part. */
const ST7735S_COLUMNS = 132;
const ST7735S_ROWS = 162;

const BIT_ORDERS: readonly BitOrder[] = ["msb", "lsb"];
const BUS_MODES: readonly Ili9486BusMode[] = ["shift16", "spi8"];

/* ---- Displays ---- */

/** The size of a panel, which is also that of the largest canvas for it. */
interface PanelSize {
  readonly width: number;
  readonly height: number;
  readonly format: PixelFormat;
}

function panelCanvas(context: DeviceContext, { width, height, format }: PanelSize): CanvasInfo {
  return {
    width: intOption(context, { key: "width", fallback: width, min: 1, max: width }),
    height: intOption(context, { key: "height", fallback: height, min: 1, max: height }),
    format,
  };
}

interface OffsetRule {
  readonly key: "xOffset" | "yOffset";
  /** Pixels of the canvas in this direction. */
  readonly size: number;
  /** Pixels in the RAM of the chip. */
  readonly limit: number;
}

function panelOffset(context: DeviceContext, { key, size, limit }: OffsetRule): number {
  return intOption(context, { key, fallback: 0, min: 0, max: limit - size });
}

function st7735sCanvas(context: DeviceContext): CanvasInfo {
  const width = { key: "width", fallback: 128, min: 1, max: ST7735S_COLUMNS };
  const height = { key: "height", fallback: 160, min: 1, max: ST7735S_ROWS };
  return {
    width: intOption(context, width),
    height: intOption(context, height),
    format: "rgb565",
  };
}

function buildSt7735s(context: DeviceContext): Device | undefined {
  const panel = panelWiring(context, false);
  const canvas = st7735sCanvas(context);
  const x = { key: "xOffset", size: canvas.width, limit: ST7735S_COLUMNS } as const;
  const y = { key: "yOffset", size: canvas.height, limit: ST7735S_ROWS } as const;
  return (
    panel && {
      ...panel,
      kind: "ST7735S",
      canvas,
      frequencyHz: hzOption(context, "frequency", 15_000_000),
      xOffset: panelOffset(context, x),
      yOffset: panelOffset(context, y),
      bgr: boolOption(context, "bgr", false),
    }
  );
}

function buildIli9341(context: DeviceContext): Device | undefined {
  const panel = panelWiring(context, false);
  return (
    panel && {
      ...panel,
      kind: "ILI9341",
      canvas: panelCanvas(context, { width: 240, height: 320, format: "rgb565" }),
      frequencyHz: hzOption(context, "frequency", 10_000_000),
    }
  );
}

function buildIli9486(context: DeviceContext): Device | undefined {
  const panel = panelWiring(context, false);
  return (
    panel && {
      ...panel,
      kind: "ILI9486",
      canvas: panelCanvas(context, { width: 320, height: 480, format: "rgb565" }),
      frequencyHz: hzOption(context, "frequency", 15_000_000),
      busMode: choice(context, "busMode", BUS_MODES) ?? "shift16",
    }
  );
}

function buildSsd1680(context: DeviceContext): Device | undefined {
  const panel = panelWiring(context, false);
  const busy = claim(context, option(context, "busy"), "input");
  return (
    panel &&
    busy && {
      ...panel,
      pins: [...panel.pins, busy],
      kind: "SSD1680",
      busyPin: busy.pin.id,
      canvas: panelCanvas(context, { width: 128, height: 296, format: "mono1" }),
      frequencyHz: hzOption(context, "frequency", 4_000_000),
    }
  );
}

function buildMax7219(context: DeviceContext): Device | undefined {
  const spi = spiWiring(context, "output");
  return (
    spi && {
      ...deviceBase(context, spi.pins),
      kind: "MAX7219",
      bus: spi.bus,
      wiring: spi.wiring,
      frequencyHz: hzOption(context, "frequency", 10_000_000),
      cascaded: intOption(context, { key: "cascaded", fallback: 1, min: 1, max: 8 }),
      intensity: intOption(context, { key: "intensity", fallback: 4, min: 0, max: 15 }),
    }
  );
}

/* ---- Other SPI chips ---- */

function buildXpt2046(context: DeviceContext): Device | undefined {
  const spi = spiWiring(context, "output");
  const irq = claim(context, option(context, "irq"), "input");
  const threshold = { key: "pressureThreshold", fallback: 400, min: 0, max: MAX_U16 };
  return (
    spi && {
      ...deviceBase(context, [...spi.pins, irq]),
      kind: "XPT2046",
      bus: spi.bus,
      wiring: spi.wiring,
      ...(irq && { irq: irq.pin.id }),
      frequencyHz: hzOption(context, "frequency", 2_000_000),
      pressureThreshold: intOption(context, threshold),
    }
  );
}

function buildRc522(context: DeviceContext): Device | undefined {
  const spi = spiWiring(context, "spi_cs");
  const rst = claim(context, option(context, "rst"), "output");
  return (
    spi && {
      ...deviceBase(context, [...spi.pins, rst]),
      kind: "RC522",
      bus: spi.bus,
      wiring: spi.wiring,
      ...wired("rst", rst),
      frequencyHz: hzOption(context, "frequency", 4_000_000),
    }
  );
}

/* ---- I2C chips ---- */

function slowChip(kind: PlainChipDevice["kind"], address: number) {
  return plainChip(kind, address, SLOW_I2C_HZ);
}

function buildAt24c32(context: DeviceContext): Device | undefined {
  const wiring = i2cWiring(context, 0x50, hzOption(context, "frequency", SLOW_I2C_HZ));
  const buffer = { key: "bufferSize", fallback: 32, min: 1, max: MAX_U16 - 2 };
  const device: At24c32Device | undefined = wiring && {
    ...deviceBase(context, wiring.pins),
    kind: "AT24C32",
    i2c: wiring.i2c,
    bufferBytes: intOption(context, buffer),
  };
  return device;
}

function buildFusb302(context: DeviceContext): Device | undefined {
  const wiring = i2cWiring(context, 0x22, hzOption(context, "frequency", SLOW_I2C_HZ));
  return wiring && { ...deviceBase(context, wiring.pins), kind: "FUSB302", i2c: wiring.i2c };
}

function charger(kind: Ip236xDevice["kind"]) {
  return (context: DeviceContext): Device | undefined => {
    const wiring = i2cWiring(context, 0x75, hzOption(context, "frequency", SLOW_I2C_HZ));
    const intPin = claim(context, option(context, "intPin"), "input");
    return (
      wiring && {
        ...deviceBase(context, [...wiring.pins, intPin]),
        kind,
        i2c: wiring.i2c,
        ...(intPin && { intPin: intPin.pin.id }),
      }
    );
  };
}

/* ---- Shift registers ---- */

function buildShiftOut(context: DeviceContext): Device | undefined {
  const data = claim(context, argument(context, 0), "output");
  const clock = claim(context, argument(context, 1), "output");
  const latch = claim(context, option(context, "latch"), "output");
  return (
    data &&
    clock && {
      ...deviceBase(context, [data, clock, latch]),
      kind: "ShiftOut",
      data: data.pin.id,
      clock: clock.pin.id,
      ...(latch && { latch: latch.pin.id }),
      bitOrder: choice(context, "bitOrder", BIT_ORDERS) ?? "msb",
    }
  );
}

function buildShiftIn(context: DeviceContext): Device | undefined {
  const data = claim(context, argument(context, 0), "input");
  const clock = claim(context, argument(context, 1), "output");
  const load = claim(context, argument(context, 2), "output");
  return (
    data &&
    clock &&
    load && {
      ...deviceBase(context, [data, clock, load]),
      kind: "ShiftIn",
      data: data.pin.id,
      clock: clock.pin.id,
      load: load.pin.id,
      bitOrder: choice(context, "bitOrder", BIT_ORDERS) ?? "msb",
    }
  );
}

export const WAVE_BUILDERS = {
  ST7735S: buildSt7735s,
  MAX7219: buildMax7219,
  XPT2046: buildXpt2046,
  DS1307: slowChip("DS1307", 0x68),
  BM8563: plainChip("BM8563", 0x51),
  AT24C32: buildAt24c32,
  MMC5603: plainChip("MMC5603", 0x30),
  MLX90393: plainChip("MLX90393", 0x0c),
  ShiftOut: buildShiftOut,
  ShiftIn: buildShiftIn,
  ILI9341: buildIli9341,
  ILI9486: buildIli9486,
  SSD1680: buildSsd1680,
  MPU6500: plainChip("MPU6500", 0x68),
  MPU6886: plainChip("MPU6886", 0x68),
  MPU9250: plainChip("MPU9250", 0x68),
  MPU9255: plainChip("MPU9255", 0x68),
  FT6336U: plainChip("FT6336U", 0x38),
  ADXL345: plainChip("ADXL345", 0x53),
  QMC5883L: plainChip("QMC5883L", 0x0d),
  ITG3205: plainChip("ITG3205", 0x68),
  BMP085: plainChip("BMP085", 0x77),
  RC522: buildRc522,
  AP33772S: slowChip("AP33772S", 0x52),
  FUSB302: buildFusb302,
  IP2368: charger("IP2368"),
  IP2366: charger("IP2366"),
  IP2363: charger("IP2363"),
  IP2369: charger("IP2369"),
  SW2303: slowChip("SW2303", 0x3c),
};
