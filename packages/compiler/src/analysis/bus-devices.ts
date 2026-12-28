import type { Device, PinClaim, PlainChipDevice } from "../types.ts";
import {
  type DeviceContext,
  type FloatRule,
  MAX_HZ,
  deviceBase,
  floatOption,
  hzOption,
  intOption,
  numberChoice,
  option,
} from "./options.ts";
import { busAt, claim, i2cWiring, spiWiring, wired } from "./wiring.ts";

const MAX_U16 = 0xff_ff;
const MAX_BAUD = 5_000_000;
const MAX_PANEL_SIDE = 0x7f_ff;
const GC9A01_SIDE = 240;

/** In the order of their register values. */
const ACCEL_RANGES_G = [2, 4, 8, 16];
const GYRO_RANGES_DPS = [250, 500, 1000, 2000];
const ADC_RANGES_MV = [256, 512, 1024, 2048, 4096, 6144];

/* ---- Raw access ---- */

function bufferBytes(context: DeviceContext): number {
  return intOption(context, { key: "bufferSize", fallback: 32, min: 1, max: MAX_U16 });
}

function rawFrequency(context: DeviceContext, fallback: number): number {
  return intOption(context, { key: "frequencyHz", fallback, min: 1, max: MAX_HZ });
}

export function buildRawI2c(context: DeviceContext): Device | undefined {
  const wiring = i2cWiring(context, 0, rawFrequency(context, 100_000));
  return (
    wiring && {
      ...deviceBase(context, wiring.pins),
      kind: "I2cDevice",
      i2c: wiring.i2c,
      bufferBytes: bufferBytes(context),
    }
  );
}

export function buildRawSpi(context: DeviceContext): Device | undefined {
  const spi = spiWiring(context, "output");
  return (
    spi && {
      ...deviceBase(context, spi.pins),
      kind: "SpiDevice",
      bus: spi.bus,
      wiring: spi.wiring,
      frequencyHz: rawFrequency(context, 1_000_000),
      mode: intOption(context, { key: "mode", fallback: 0, min: 0, max: 3 }),
      bufferBytes: bufferBytes(context),
    }
  );
}

/* ---- Displays ---- */

export function buildSsd1306(context: DeviceContext): Device | undefined {
  const wiring = i2cWiring(context, 0x3c);
  return (
    wiring && {
      ...deviceBase(context, wiring.pins),
      kind: "SSD1306",
      i2c: wiring.i2c,
      canvas: {
        width: intOption(context, { key: "width", min: 1, max: 128 }),
        height: intOption(context, { key: "height", min: 1, max: 64 }),
        format: "mono1",
      },
    }
  );
}

/** The bus and the control pins of a panel. */
export function panelWiring(context: DeviceContext, hasBacklight: boolean) {
  const spi = spiWiring(context, "spi_cs");
  const dc = claim(context, option(context, "dc"), "output");
  const rst = claim(context, option(context, "rst"), "output");
  const bl = hasBacklight ? claim(context, option(context, "bl"), "output") : undefined;
  if (!spi || !dc) {
    return undefined;
  }
  const claims: readonly (PinClaim | undefined)[] = [...spi.pins, dc, rst, bl];
  const wiring = { ...spi.wiring, dc: dc.pin.id, ...wired("rst", rst), ...wired("bl", bl) };
  return { ...deviceBase(context, claims), bus: spi.bus, wiring };
}

export function buildSt7789(context: DeviceContext): Device | undefined {
  const panel = panelWiring(context, true);
  const offset = { min: 0, max: MAX_U16 };
  return (
    panel && {
      ...panel,
      kind: "ST7789",
      canvas: {
        width: intOption(context, { key: "width", min: 1, max: MAX_PANEL_SIDE }),
        height: intOption(context, { key: "height", min: 1, max: MAX_PANEL_SIDE }),
        format: "rgb565",
      },
      frequencyHz: hzOption(context, "frequency", 40_000_000),
      mode: intOption(context, { key: "mode", fallback: 3, min: 0, max: 3 }),
      xOffset: intOption(context, { ...offset, key: "xOffset" }),
      yOffset: intOption(context, { ...offset, key: "yOffset" }),
    }
  );
}

export function buildGc9a01(context: DeviceContext): Device | undefined {
  const panel = panelWiring(context, false);
  const side = { fallback: GC9A01_SIDE, min: 1, max: GC9A01_SIDE };
  return (
    panel && {
      ...panel,
      kind: "GC9A01",
      canvas: {
        width: intOption(context, { ...side, key: "width" }),
        height: intOption(context, { ...side, key: "height" }),
        format: "rgb565",
      },
      frequencyHz: hzOption(context, "frequency", 40_000_000),
    }
  );
}

/* ---- Serial ---- */

function serialWiring(context: DeviceContext) {
  const bus = busAt(context);
  const tx = claim(context, option(context, "tx"), "uart_tx", bus);
  const rx = claim(context, option(context, "rx"), "uart_rx", bus);
  return bus && tx && rx && { ...deviceBase(context, [tx, rx]), bus, tx: tx.pin.id, rx: rx.pin.id };
}

function baudOption(context: DeviceContext, fallback: number): number {
  return intOption(context, { key: "baud", fallback, min: 1, max: MAX_BAUD });
}

export function buildUart(context: DeviceContext): Device | undefined {
  const serial = serialWiring(context);
  const buffer = { min: 1, max: MAX_U16 - 1 };
  return (
    serial && {
      ...serial,
      kind: "Uart",
      baud: baudOption(context, 9600),
      rxBytes: intOption(context, { ...buffer, key: "rxBufferSize", fallback: 64 }),
      txBytes: intOption(context, { ...buffer, key: "txBufferSize", fallback: 32 }),
    }
  );
}

export function buildLd2410c(context: DeviceContext): Device | undefined {
  const serial = serialWiring(context);
  return serial && { ...serial, kind: "LD2410C", baud: baudOption(context, 256_000) };
}

/* ---- I2C chips ---- */

type PlainChip = "BME280" | "DS3231" | "MT6701" | "AS5600" | PlainChipDevice["kind"];

/** A chip without options of its own. */
export function plainChip(kind: PlainChip, address: number, frequencyHz = 400_000) {
  return (context: DeviceContext): Device | undefined => {
    const wiring = i2cWiring(context, address, hzOption(context, "frequency", frequencyHz));
    return wiring && { ...deviceBase(context, wiring.pins), kind, i2c: wiring.i2c };
  };
}

export function buildMpu6050(context: DeviceContext): Device | undefined {
  const wiring = i2cWiring(context, 0x68);
  const accel = { key: "accelRangeG", values: ACCEL_RANGES_G, fallback: 2 };
  const gyro = { key: "gyroRangeDps", values: GYRO_RANGES_DPS, fallback: 250 };
  return (
    wiring && {
      ...deviceBase(context, wiring.pins),
      kind: "MPU6050",
      i2c: wiring.i2c,
      accelSelect: ACCEL_RANGES_G.indexOf(numberChoice(context, accel)),
      gyroSelect: GYRO_RANGES_DPS.indexOf(numberChoice(context, gyro)),
    }
  );
}

function shuntRule(key: string, fallback: number): FloatRule {
  return {
    key,
    fallback,
    range: "a finite number above 0",
    isValid: (value) => value > 0 && Number.isFinite(value),
  };
}

export function powerMonitor(kind: "INA219" | "INA226") {
  return (context: DeviceContext): Device | undefined => {
    const wiring = i2cWiring(context, 0x40);
    return (
      wiring && {
        ...deviceBase(context, wiring.pins),
        kind,
        i2c: wiring.i2c,
        shuntOhms: floatOption(context, shuntRule("shuntOhms", 0.1)),
      }
    );
  };
}

export function buildIna3221(context: DeviceContext): Device | undefined {
  const wiring = i2cWiring(context, 0x40);
  const shared = floatOption(context, shuntRule("shuntOhms", 0.1));
  const keys = ["shunt1Ohms", "shunt2Ohms", "shunt3Ohms"];
  return (
    wiring && {
      ...deviceBase(context, wiring.pins),
      kind: "INA3221",
      i2c: wiring.i2c,
      shuntOhms: keys.map((key) => floatOption(context, shuntRule(key, shared))),
    }
  );
}

export function buildAds1115(context: DeviceContext): Device | undefined {
  const wiring = i2cWiring(context, 0x48);
  return (
    wiring && {
      ...deviceBase(context, wiring.pins),
      kind: "ADS1115",
      i2c: wiring.i2c,
      rangeMv: numberChoice(context, { key: "rangeMv", values: ADC_RANGES_MV, fallback: 4096 }),
    }
  );
}

export function buildPca9685(context: DeviceContext): Device | undefined {
  const wiring = i2cWiring(context, 0x40);
  return (
    wiring && {
      ...deviceBase(context, wiring.pins),
      kind: "PCA9685",
      i2c: wiring.i2c,
      pwmHz: hzOption(context, "pwmFrequency", 50),
    }
  );
}
