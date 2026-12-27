import type { NeoPixelOrder, PinDefinition } from "@0xp/panio/hal";
import type { NewExpression, Node } from "typescript/ast";

import type {
  Analysis,
  BusRef,
  Device,
  I2cSettings,
  PinClaim,
  PinPull,
  PinRole,
  ProgramDevice,
} from "../types.ts";
import {
  type DeviceContext,
  argument,
  boolOption,
  checkedInt,
  choice,
  deviceBase,
  floatOption,
  hzOption,
  intOption,
  literalAt,
  numberChoice,
  option,
} from "./options.ts";
import { buildBle, buildHttpServer, buildWifi } from "./radios.ts";
import { resolveRef } from "./refs.ts";

type DeviceBuilder = (context: DeviceContext) => ProgramDevice | undefined;

const MAX_U16 = 0xff_ff;
const MAX_BAUD = 5_000_000;
const SERVO_PERIOD_US = 20_000;
/** An echo takes 58 us per cm and is timed with 16 bits. */
const MAX_DISTANCE_CM = Math.floor(MAX_U16 / 58);
const PULLS: readonly PinPull[] = ["none", "up", "down"];

/** In the order of their register values. */
const ACCEL_RANGES_G = [2, 4, 8, 16];
const GYRO_RANGES_DPS = [250, 500, 1000, 2000];
const ADC_RANGES_MV = [256, 512, 1024, 2048, 4096, 6144];

function pinAt({ analysis }: DeviceContext, node: Node | undefined): PinDefinition | undefined {
  const ref = node && resolveRef(analysis, node);
  if (node !== undefined && ref?.kind !== "pin") {
    const message = "pins must be written as `board.pins.<name>` so they can be checked";
    analysis.reporter.error(node, "NOT_CONSTANT", message);
  }
  return ref?.kind === "pin" ? ref.pin : undefined;
}

function busAt(context: DeviceContext): BusRef | undefined {
  const node = argument(context, 0);
  const ref = node && resolveRef(context.analysis, node);
  if (node !== undefined && ref?.kind !== "bus") {
    const message = "the bus must be written as `board.<bus>`, e.g. `board.i2c0`";
    context.analysis.reporter.error(node, "NOT_CONSTANT", message);
  }
  return ref?.kind === "bus" ? ref : undefined;
}

function claim(
  context: DeviceContext,
  node: Node | undefined,
  role: PinRole,
  bus?: BusRef,
): PinClaim | undefined {
  const pin = pinAt(context, node);
  return node && pin && { pin, role, node, ...(bus && { bus }) };
}

function buildLed(context: DeviceContext): Device | undefined {
  const pin = claim(context, argument(context, 0), "output");
  return (
    pin && {
      ...deviceBase(context, [pin]),
      kind: "Led",
      pin: pin.pin.id,
      activeLow: boolOption(context, "activeLow", false),
      pwmHz: hzOption(context, "pwmFrequency", 1000),
    }
  );
}

function buildButton(context: DeviceContext): Device | undefined {
  const pin = claim(context, argument(context, 0), "input");
  const pull = choice(context, "pull", PULLS) ?? "none";
  const limits = { min: 0, max: MAX_U16 };
  return (
    pin && {
      ...deviceBase(context, [pin]),
      kind: "Button",
      pin: pin.pin.id,
      pull,
      debounceMs: intOption(context, { ...limits, key: "debounceMs", fallback: 25 }),
      longPressMs: intOption(context, { ...limits, key: "longPressMs", fallback: 500, min: 1 }),
      activeLow: boolOption(context, "activeLow", pull === "up"),
    }
  );
}

function neoPixelOrder(context: DeviceContext): NeoPixelOrder {
  const order = choice(context, "order", ["rgb", "grb", "rgbw", "grbw"]) ?? "grb";
  if (!boolOption(context, "rgbw", false)) {
    return order;
  }
  return order.startsWith("g") ? "grbw" : "rgbw";
}

function buildNeoPixel(context: DeviceContext): Device | undefined {
  const pin = claim(context, argument(context, 0), "neopixel");
  const order = neoPixelOrder(context);
  const max = Math.floor(MAX_U16 / order.length);
  return (
    pin && {
      ...deviceBase(context, [pin]),
      kind: "NeoPixel",
      pin: pin.pin.id,
      count: checkedInt(context, argument(context, 1), { key: "count", min: 1, max }),
      order,
    }
  );
}

interface I2cWiring {
  readonly i2c: I2cSettings;
  readonly pins: readonly PinClaim[];
}

function i2cWiring(context: DeviceContext, defaultAddress: number): I2cWiring | undefined {
  const bus = busAt(context);
  const sda = claim(context, option(context, "sda"), "i2c_sda", bus);
  const scl = claim(context, option(context, "scl"), "i2c_scl", bus);
  if (!bus || !sda || !scl) {
    return undefined;
  }
  const i2c = {
    bus,
    sda: sda.pin.id,
    scl: scl.pin.id,
    address: intOption(context, { key: "address", fallback: defaultAddress, min: 0, max: 0x7f }),
    frequencyHz: hzOption(context, "frequency", 400_000),
  };
  return { i2c, pins: [sda, scl] };
}

function buildSsd1306(context: DeviceContext): Device | undefined {
  const wiring = i2cWiring(context, 0x3c);
  return (
    wiring && {
      ...deviceBase(context, wiring.pins),
      kind: "SSD1306",
      i2c: wiring.i2c,
      width: intOption(context, { key: "width", min: 1, max: 128 }),
      height: intOption(context, { key: "height", min: 1, max: 64 }),
    }
  );
}

function buildBme280(context: DeviceContext): Device | undefined {
  const wiring = i2cWiring(context, 0x76);
  return wiring && { ...deviceBase(context, wiring.pins), kind: "BME280", i2c: wiring.i2c };
}

function buildAnalog(context: DeviceContext): Device | undefined {
  const pin = claim(context, argument(context, 0), "adc");
  return (
    pin && {
      ...deviceBase(context, [pin]),
      kind: "AnalogInput",
      pin: pin.pin.id,
      samples: intOption(context, { key: "samples", min: 1, max: 64 }),
    }
  );
}

function buildUart(context: DeviceContext): Device | undefined {
  const bus = busAt(context);
  const tx = claim(context, option(context, "tx"), "uart_tx", bus);
  const rx = claim(context, option(context, "rx"), "uart_rx", bus);
  const buffer = { min: 1, max: MAX_U16 - 1 };
  if (!bus || !tx || !rx) {
    return undefined;
  }
  return {
    ...deviceBase(context, [tx, rx]),
    kind: "Uart",
    bus,
    tx: tx.pin.id,
    rx: rx.pin.id,
    baud: intOption(context, { key: "baud", fallback: 9600, min: 1, max: MAX_BAUD }),
    rxBytes: intOption(context, { ...buffer, key: "rxBufferSize", fallback: 64 }),
    txBytes: intOption(context, { ...buffer, key: "txBufferSize", fallback: 32 }),
  };
}

function buildServo(context: DeviceContext): Device | undefined {
  const pin = claim(context, argument(context, 0), "pwm");
  const pulse = { min: 0, max: SERVO_PERIOD_US };
  return (
    pin && {
      ...deviceBase(context, [pin]),
      kind: "Servo",
      pin: pin.pin.id,
      minUs: intOption(context, { ...pulse, key: "minUs", fallback: 500 }),
      maxUs: intOption(context, { ...pulse, key: "maxUs", fallback: 2500 }),
      rangeDeg: intOption(context, { key: "rangeDeg", fallback: 180, min: 1, max: MAX_U16 }),
    }
  );
}

function buildMotor(context: DeviceContext): Device | undefined {
  const pwm = claim(context, argument(context, 0), "pwm");
  const in1 = claim(context, option(context, "in1"), "output");
  const in2 = claim(context, option(context, "in2"), "output");
  if (!pwm || !in1 || !in2) {
    return undefined;
  }
  return {
    ...deviceBase(context, [pwm, in1, in2]),
    kind: "Motor",
    pwm: pwm.pin.id,
    in1: in1.pin.id,
    in2: in2.pin.id,
    pwmHz: hzOption(context, "pwmFrequency", 1000),
    inverted: boolOption(context, "inverted", false),
  };
}

function buildBuzzer(context: DeviceContext): Device | undefined {
  const pin = claim(context, argument(context, 0), "pwm");
  const volume = {
    key: "volume",
    fallback: 1,
    range: "a number in 0..1",
    isValid: (value: number) => value >= 0 && value <= 1,
  };
  return (
    pin && {
      ...deviceBase(context, [pin]),
      kind: "Buzzer",
      pin: pin.pin.id,
      volume: floatOption(context, volume),
    }
  );
}

function buildEncoder(context: DeviceContext): Device | undefined {
  const pinA = claim(context, argument(context, 0), "input");
  const pinB = claim(context, argument(context, 1), "input");
  return (
    pinA &&
    pinB && {
      ...deviceBase(context, [pinA, pinB]),
      kind: "RotaryEncoder",
      pinA: pinA.pin.id,
      pinB: pinB.pin.id,
      pull: choice(context, "pull", PULLS) ?? "up",
      stepsPerDetent: intOption(context, { key: "stepsPerDetent", fallback: 4, min: 1, max: 255 }),
      reversed: boolOption(context, "reversed", false),
    }
  );
}

function buildUltrasonic(context: DeviceContext): Device | undefined {
  const trigger = claim(context, argument(context, 0), "output");
  const echo = claim(context, argument(context, 1), "input");
  const distance = { key: "maxDistanceCm", fallback: 400, min: 1, max: MAX_DISTANCE_CM };
  return (
    trigger &&
    echo && {
      ...deviceBase(context, [trigger, echo]),
      kind: "Ultrasonic",
      trigger: trigger.pin.id,
      echo: echo.pin.id,
      maxDistanceCm: intOption(context, distance),
    }
  );
}

function buildMpu6050(context: DeviceContext): Device | undefined {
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

function buildDs3231(context: DeviceContext): Device | undefined {
  const wiring = i2cWiring(context, 0x68);
  return wiring && { ...deviceBase(context, wiring.pins), kind: "DS3231", i2c: wiring.i2c };
}

function buildIna219(context: DeviceContext): Device | undefined {
  const wiring = i2cWiring(context, 0x40);
  const shunt = {
    key: "shuntOhms",
    fallback: 0.1,
    range: "a finite number above 0",
    isValid: (value: number) => value > 0 && Number.isFinite(value),
  };
  return (
    wiring && {
      ...deviceBase(context, wiring.pins),
      kind: "INA219",
      i2c: wiring.i2c,
      shuntOhms: floatOption(context, shunt),
    }
  );
}

function buildAds1115(context: DeviceContext): Device | undefined {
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

function buildPca9685(context: DeviceContext): Device | undefined {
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

function wired(
  key: "cs" | "rst" | "bl",
  pin: PinClaim | undefined,
): Readonly<Record<string, number>> {
  return pin === undefined ? {} : { [key]: pin.pin.id };
}

function buildSt7789(context: DeviceContext): Device | undefined {
  const bus = busAt(context);
  const sck = claim(context, option(context, "sck"), "spi_sck", bus);
  const mosi = claim(context, option(context, "mosi"), "spi_mosi", bus);
  const dc = claim(context, option(context, "dc"), "output");
  const cs = claim(context, option(context, "cs"), "spi_cs", bus);
  const rst = claim(context, option(context, "rst"), "output");
  const bl = claim(context, option(context, "bl"), "output");
  if (!bus || !sck || !mosi || !dc) {
    return undefined;
  }
  const required = { sck: sck.pin.id, mosi: mosi.pin.id, dc: dc.pin.id };
  const wiring = { ...required, ...wired("cs", cs), ...wired("rst", rst), ...wired("bl", bl) };
  return {
    ...deviceBase(context, [sck, mosi, dc, cs, rst, bl]),
    ...panelOptions(context),
    kind: "ST7789",
    bus,
    wiring,
  };
}

function panelOptions(context: DeviceContext) {
  const offset = { min: 0, max: MAX_U16 };
  return {
    width: intOption(context, { key: "width", min: 1, max: 0x7f_ff }),
    height: intOption(context, { key: "height", min: 1, max: 0x7f_ff }),
    frequencyHz: hzOption(context, "frequency", 40_000_000),
    mode: intOption(context, { key: "mode", fallback: 3, min: 0, max: 3 }),
    xOffset: intOption(context, { ...offset, key: "xOffset" }),
    yOffset: intOption(context, { ...offset, key: "yOffset" }),
  };
}

const BUILDERS: Readonly<Record<string, DeviceBuilder>> = {
  Led: buildLed,
  Button: buildButton,
  NeoPixel: buildNeoPixel,
  SSD1306: buildSsd1306,
  ST7789: buildSt7789,
  BME280: buildBme280,
  AnalogInput: buildAnalog,
  Uart: buildUart,
  Servo: buildServo,
  Motor: buildMotor,
  Buzzer: buildBuzzer,
  RotaryEncoder: buildEncoder,
  Ultrasonic: buildUltrasonic,
  MPU6050: buildMpu6050,
  DS3231: buildDs3231,
  INA219: buildIna219,
  ADS1115: buildAds1115,
  PCA9685: buildPca9685,
  Wifi: buildWifi,
  HttpServer: buildHttpServer,
  Ble: buildBle,
};

/** Classes that take a second pin or a count before their options. */
const OPTIONS_THIRD: ReadonlySet<string> = new Set(["NeoPixel", "RotaryEncoder", "Ultrasonic"]);

function optionsArgument(className: string, node: NewExpression): Node | undefined {
  return node.arguments?.[OPTIONS_THIRD.has(className) ? 2 : 1];
}

export function buildDevice(
  analysis: Analysis,
  name: string,
  className: string,
  node: NewExpression,
): ProgramDevice | undefined {
  const builder = BUILDERS[className];
  if (builder === undefined) {
    const message = `\`${className}\` is not a device from @0xp/panio/std`;
    analysis.reporter.error(node, "PROGRAM_SHAPE", message);
  }
  const literal = optionsArgument(className, node);
  const options = literal && literalAt(analysis, literal, `options of \`${name}\``);
  return builder?.({ analysis, name, node, options });
}
