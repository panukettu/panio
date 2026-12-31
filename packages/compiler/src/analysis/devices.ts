import type { NeoPixelOrder } from "@0xp/panio/hal";
import type { NewExpression, Node } from "tsrs/ast";

import type { Analysis, Constant, Device, PinPull, ProgramDevice } from "../types.ts";
import {
  buildAds1115,
  buildGc9a01,
  buildIna3221,
  buildLd2410c,
  buildMpu6050,
  buildPca9685,
  buildRawI2c,
  buildRawSpi,
  buildSsd1306,
  buildSt7789,
  buildUart,
  plainChip,
  powerMonitor,
} from "./bus-devices.ts";
import { buildCamera, buildSdCard, buildStepper, isSdMmc } from "./hal-devices.ts";
import {
  type DeviceContext,
  argument,
  boolOption,
  checkedInt,
  choice,
  constant,
  deviceBase,
  floatOption,
  hzOption,
  intOption,
  literalAt,
  numberChoice,
  option,
} from "./options.ts";
import { buildBle, buildBleCentral, buildHttpServer, buildUdpSocket, buildWifi } from "./radios.ts";
import {
  buildAudioInput,
  buildAudioOutput,
  buildDShot,
  buildOok,
  buildPulse,
  pulseLine,
} from "./signal-devices.ts";
import { WAVE_BUILDERS } from "./wave-devices.ts";
import { claim } from "./wiring.ts";

type DeviceBuilder = (context: DeviceContext) => ProgramDevice | undefined;

const MAX_U16 = 0xff_ff;
const MAX_I32 = 0x7f_ff_ff_ff;
const SERVO_PERIOD_US = 20_000;
/** An echo takes 58 us per cm and is timed with 16 bits. */
const MAX_DISTANCE_CM = Math.floor(MAX_U16 / 58);
const PULLS: readonly PinPull[] = ["none", "up", "down"];
/** Clock pulses after a sample that select each gain. */
const HX711_PULSES: Readonly<Record<number, number>> = { 128: 1, 32: 2, 64: 3 };

function initialLevel(context: DeviceContext): boolean {
  const arg = argument(context, 1);
  if (arg === undefined) {
    return false;
  }
  const value = constant(context, arg);
  if (typeof value === "boolean") {
    return value;
  }
  if (value !== undefined) {
    context.analysis.reporter.error(arg, "DEVICE_OPTION", "`initial` must be `HIGH` or `LOW`");
  }
  return false;
}

const PULL_VALUES = new Map<Constant, PinPull>([
  [true, "up"],
  [false, "down"],
  ["none", "none"],
]);

function inputPull(context: DeviceContext): PinPull {
  const arg = argument(context, 1);
  const value = arg && constant(context, arg);
  const pull = value === undefined ? undefined : PULL_VALUES.get(value);
  if (arg !== undefined && value !== undefined && pull === undefined) {
    const message = "`pull` must be `HIGH`, `LOW` or `NONE`";
    context.analysis.reporter.error(arg, "DEVICE_OPTION", message);
  }
  return pull ?? "none";
}

function buildOut(context: DeviceContext): Device | undefined {
  const pin = claim(context, argument(context, 0), "output");
  return (
    pin && {
      ...deviceBase(context, [pin]),
      kind: "Out",
      pin: pin.pin.id,
      initial: initialLevel(context),
    }
  );
}

function buildIn(context: DeviceContext): Device | undefined {
  const pin = claim(context, argument(context, 0), "input");
  return (
    pin && {
      ...deviceBase(context, [pin]),
      kind: "In",
      pin: pin.pin.id,
      pull: inputPull(context),
    }
  );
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

function buildAnalog(context: DeviceContext): Device | undefined {
  const pin = claim(context, argument(context, 0), "adc");
  return (
    pin && {
      ...deviceBase(context, [pin]),
      kind: "Analog",
      pin: pin.pin.id,
      samples: intOption(context, { key: "samples", min: 1, max: 64 }),
    }
  );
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

/** Only the options: `in1` and `in2` carry the duty instead of a pin of its own. */
function isTwoPinMotor(className: string, node: NewExpression): boolean {
  return className === "Motor" && node.arguments?.length === 1;
}

function buildMotor(context: DeviceContext): Device | undefined {
  const isTwoPin = isTwoPinMotor("Motor", context.node);
  const pwm = isTwoPin ? undefined : claim(context, argument(context, 0), "pwm");
  const role = isTwoPin ? "pwm" : "output";
  const in1 = claim(context, option(context, "in1"), role);
  const in2 = claim(context, option(context, "in2"), role);
  if (!in1 || !in2 || !(pwm || isTwoPin)) {
    return undefined;
  }
  return {
    ...deviceBase(context, [pwm, in1, in2]),
    kind: "Motor",
    ...(pwm && { pwm: pwm.pin.id }),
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

function buildHx711(context: DeviceContext): Device | undefined {
  const dout = claim(context, argument(context, 0), "input");
  const sck = claim(context, argument(context, 1), "output");
  const gain = numberChoice(context, { key: "gain", values: [128, 64, 32], fallback: 128 });
  const scale = {
    key: "scale",
    fallback: 1,
    range: "a finite number other than 0",
    isValid: (value: number) => value !== 0 && Number.isFinite(value),
  };
  return (
    dout &&
    sck && {
      ...deviceBase(context, [dout, sck]),
      kind: "HX711",
      dout: dout.pin.id,
      sck: sck.pin.id,
      gainPulses: HX711_PULSES[gain] ?? 1,
      scale: floatOption(context, scale),
      offset: intOption(context, { key: "offset", fallback: 0, min: -MAX_I32 - 1, max: MAX_I32 }),
    }
  );
}

const BUILDERS: Readonly<Record<string, DeviceBuilder>> = {
  Out: buildOut,
  In: buildIn,
  I2cDevice: buildRawI2c,
  SpiDevice: buildRawSpi,
  Led: buildLed,
  Button: buildButton,
  NeoPixel: buildNeoPixel,
  SSD1306: buildSsd1306,
  ST7789: buildSt7789,
  GC9A01: buildGc9a01,
  BME280: plainChip("BME280", 0x76),
  Analog: buildAnalog,
  Uart: buildUart,
  Servo: buildServo,
  Motor: buildMotor,
  Buzzer: buildBuzzer,
  RotaryEncoder: buildEncoder,
  Ultrasonic: buildUltrasonic,
  MPU6050: buildMpu6050,
  DS3231: plainChip("DS3231", 0x68),
  INA219: powerMonitor("INA219"),
  INA226: powerMonitor("INA226"),
  INA3221: buildIna3221,
  HX711: buildHx711,
  MT6701: plainChip("MT6701", 0x06),
  AS5600: plainChip("AS5600", 0x36),
  LD2410C: buildLd2410c,
  ADS1115: buildAds1115,
  PCA9685: buildPca9685,
  ...WAVE_BUILDERS,
  Stepper: buildStepper,
  Camera: buildCamera,
  SdCard: buildSdCard,
  Pulse: buildPulse,
  DShot: buildDShot,
  IrNec: pulseLine("IrNec"),
  DHT11: pulseLine("DHT11"),
  DS18B20: pulseLine("DS18B20"),
  Ook433: buildOok,
  AudioInput: buildAudioInput,
  AudioOutput: buildAudioOutput,
  Wifi: buildWifi,
  HttpServer: buildHttpServer,
  UdpSocket: buildUdpSocket,
  Ble: buildBle,
  BleCentral: buildBleCentral,
};

/** Where the options are for classes that take more than one argument before them. */
const OPTIONS_INDEX: Readonly<Record<string, number>> = {
  NeoPixel: 2,
  RotaryEncoder: 2,
  Ultrasonic: 2,
  HX711: 2,
  ShiftOut: 2,
  ShiftIn: 3,
  Stepper: 2,
  Camera: 0,
};

const POSITIONAL_OPTIONS = new Set(["DShot", "Out", "In"]);

function optionsArgument(className: string, node: NewExpression): Node | undefined {
  if (POSITIONAL_OPTIONS.has(className)) {
    return undefined;
  }
  const isOptionsOnly = isTwoPinMotor(className, node) || (className === "SdCard" && isSdMmc(node));
  const index = isOptionsOnly ? 0 : (OPTIONS_INDEX[className] ?? 1);
  return node.arguments?.[index];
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
