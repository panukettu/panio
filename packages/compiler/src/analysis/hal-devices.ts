import type { PinDefinition } from "@0xp/panio/hal";
import { type CallExpression, type Node, isSpreadElement } from "typescript/ast";

import type { BoardManifest } from "#boards";

import { arrayElements } from "../ast.ts";
import type {
  Analysis,
  CameraDevice,
  CameraPins,
  Device,
  PinClaim,
  PinRole,
  SdCardDevice,
  StepperDevice,
} from "../types.ts";
import { evaluate } from "./constants.ts";
import {
  type DeviceContext,
  MAX_HZ,
  argument,
  boolOption,
  choice,
  deviceBase,
  hzOption,
  intOption,
  option,
} from "./options.ts";
import { isReadable } from "./pins.ts";
import { isUndefinedName, resolveRef } from "./refs.ts";
import { claim, pinAt, spiWiring } from "./wiring.ts";

const MAX_STEPS_PER_S = 100_000;
const MAX_U32 = 0xff_ff_ff_ff;

const FRAME_SIZES = [
  "160x120",
  "320x240",
  "400x296",
  "480x320",
  "640x480",
  "800x600",
  "1024x768",
  "1280x720",
  "1280x1024",
  "1600x1200",
];

const CAMERA_MCUS = new Set(["esp32", "esp32s3"]);

/** The ESP32 has its SDMMC peripheral on these pins only; the ESP32-S3 can route it to any. */
const ESP32_SDMMC = { cmd: 15, clk: 14, d0: 2 };

/** `PANIO_STEPPER_MAX_SLOTS`, and the one port or slot that the HAL drives. */
const MAX_DEVICES: Readonly<Partial<Record<Device["kind"], number>>> = {
  Stepper: 4,
  Camera: 1,
  SdCard: 1,
};

/* ---- Motors ---- */

export function buildStepper(context: DeviceContext): StepperDevice | undefined {
  const step = claim(context, argument(context, 0), "output");
  const dir = claim(context, argument(context, 1), "output");
  const enable = claim(context, option(context, "enable"), "output");
  const speed = { key: "maxSpeed", fallback: 1000, min: 1, max: MAX_STEPS_PER_S };
  return (
    step &&
    dir && {
      ...deviceBase(context, [step, dir, enable]),
      kind: "Stepper",
      step: step.pin.id,
      dir: dir.pin.id,
      ...(enable && { enable: enable.pin.id }),
      invertDir: boolOption(context, "invertDir", false),
      invertEnable: boolOption(context, "invertEnable", false),
      stepsPerRev: intOption(context, { key: "stepsPerRev", fallback: 200, min: 1, max: MAX_U32 }),
      maxSpeed: intOption(context, speed),
      acceleration: intOption(context, { key: "acceleration", min: 0, max: MAX_U32 }),
    }
  );
}

/* ---- Cameras ---- */

const DATA_PINS = 8;

type FrameSettings = Pick<CameraDevice, "width" | "height" | "format" | "usePsram">;

function dataPins(context: DeviceContext): readonly PinClaim[] {
  const node = option(context, "data");
  const ref = node && resolveRef(context.analysis, node);
  const pins = ref?.kind === "array" ? arrayElements(ref.node) : [];
  if (node !== undefined && (pins.length !== DATA_PINS || pins.some(isSpreadElement))) {
    const message = `\`data\` must list the ${DATA_PINS} pins, from Y2 to Y9`;
    context.analysis.reporter.error(node, "NOT_CONSTANT", message);
    return [];
  }
  return pins.flatMap((pin) => claim(context, pin, "input") ?? []);
}

interface CameraWiring {
  readonly port: CameraPins;
  readonly pins: readonly PinClaim[];
}

function cameraPin(context: DeviceContext, key: keyof CameraPins, role: PinRole) {
  return claim(context, option(context, key), role);
}

/** The driver uses the two lines of the sensor's bus as open-drain outputs. */
function signalPins(context: DeviceContext) {
  const xclk = cameraPin(context, "xclk", "output");
  const siod = cameraPin(context, "siod", "output");
  const sioc = cameraPin(context, "sioc", "output");
  const vsync = cameraPin(context, "vsync", "input");
  const href = cameraPin(context, "href", "input");
  const pclk = cameraPin(context, "pclk", "input");
  return xclk && siod && sioc && vsync && href && pclk
    ? { xclk, siod, sioc, vsync, href, pclk }
    : undefined;
}

function cameraWiring(context: DeviceContext): CameraWiring | undefined {
  const signals = signalPins(context);
  const pwdn = cameraPin(context, "pwdn", "output");
  const reset = cameraPin(context, "reset", "output");
  const data = dataPins(context);
  if (signals === undefined || data.length !== DATA_PINS) {
    return undefined;
  }
  const { xclk, siod, sioc, vsync, href, pclk } = signals;
  const port = {
    xclk: xclk.pin.id,
    siod: siod.pin.id,
    sioc: sioc.pin.id,
    vsync: vsync.pin.id,
    href: href.pin.id,
    pclk: pclk.pin.id,
    ...(pwdn && { pwdn: pwdn.pin.id }),
    ...(reset && { reset: reset.pin.id }),
    data: data.map(({ pin }) => pin.id),
  };
  const claims = [...Object.values(signals), pwdn, reset, ...data];
  return { port, pins: claims.filter((pin) => pin !== undefined) };
}

function checkFrameSize(context: DeviceContext, width: number, height: number): void {
  const node = option(context, "width") ?? option(context, "height");
  if (node !== undefined && !FRAME_SIZES.includes(`${width}x${height}`)) {
    const message = `the sensors have no ${width}x${height} frames; use one of ${FRAME_SIZES.join(", ")}`;
    context.analysis.reporter.error(node, "DEVICE_OPTION", message);
  }
}

/** What the driver takes for its frames: it guesses the size of a JPEG, and has two with PSRAM. */
export function frameBytes({ width, height, format, usePsram }: FrameSettings): number {
  const pixels = width * height;
  const sizes = { jpeg: Math.floor(pixels / 5), rgb565: pixels * 2, gray8: pixels };
  return sizes[format] * (usePsram ? 2 : 1);
}

function checkPsram(context: DeviceContext, settings: FrameSettings): void {
  const { name, psramBytes = 0 } = context.analysis.project.board;
  const node = option(context, "usePsram");
  const bytes = frameBytes(settings);
  if (node !== undefined && settings.usePsram && bytes > psramBytes) {
    const message =
      psramBytes === 0
        ? `${name} has no PSRAM; leave out \`usePsram\` to keep frames in SRAM`
        : `two frames need ${bytes} bytes, but the PSRAM of the ${name} has ${psramBytes}`;
    context.analysis.reporter.error(node, "DEVICE_OPTION", message);
  }
}

export function buildCamera(context: DeviceContext): CameraDevice | undefined {
  const wiring = cameraWiring(context);
  const side = { min: 1, max: 1600 };
  const width = intOption(context, { ...side, key: "width", fallback: 320 });
  const height = intOption(context, { ...side, key: "height", fallback: 240 });
  const format = choice(context, "format", ["jpeg", "rgb565", "gray8"]) ?? "jpeg";
  const usePsram = boolOption(context, "usePsram", false);
  checkFrameSize(context, width, height);
  checkPsram(context, { width, height, format, usePsram });
  return (
    wiring && {
      ...deviceBase(context, wiring.pins),
      kind: "Camera",
      port: wiring.port,
      width,
      height,
      format,
      jpegQuality: intOption(context, { key: "jpegQuality", fallback: 12, min: 0, max: 63 }),
      xclkHz: intOption(context, { key: "xclkHz", fallback: 20_000_000, min: 1, max: MAX_HZ }),
      usePsram,
    }
  );
}

/* ---- Cards ---- */

/** Only the options: the card is on the SDMMC peripheral instead of an SPI bus. */
export function isSdMmc(node: DeviceContext["node"]): boolean {
  return node.arguments?.length === 1;
}

function buildSdMmc(context: DeviceContext): SdCardDevice | undefined {
  const cmd = claim(context, option(context, "cmd"), "output");
  const clk = claim(context, option(context, "clk"), "output");
  const d0 = claim(context, option(context, "d0"), "output");
  return (
    cmd &&
    clk &&
    d0 && {
      ...deviceBase(context, [cmd, clk, d0]),
      kind: "SdCard",
      cmd: cmd.pin.id,
      clk: clk.pin.id,
      d0: d0.pin.id,
      frequencyHz: hzOption(context, "frequency", 20_000_000),
    }
  );
}

/** Like other SPI devices, a card can have any pin as its `cs`. */
export function buildSdCard(context: DeviceContext): SdCardDevice | undefined {
  if (isSdMmc(context.node)) {
    return buildSdMmc(context);
  }
  const spi = spiWiring(context, "output");
  const { miso, cs } = spi?.wiring ?? {};
  return spi === undefined || miso === undefined || cs === undefined
    ? undefined
    : {
        ...deviceBase(context, spi.pins),
        kind: "SdCard",
        bus: spi.bus,
        wiring: { ...spi.wiring, miso, cs },
        frequencyHz: hzOption(context, "frequency", 12_000_000),
      };
}

/** The buffer for a text has a byte more than that, and a length of 16 bits. */
export const MAX_TEXT_BYTES = 65_533;

/** The most that a call of `readText` reads; `undefined` if the source does not tell. */
export function textLimit(analysis: Analysis, call: CallExpression): number | undefined {
  const [, node] = call.arguments;
  const isOmitted = node === undefined || isUndefinedName(analysis, node);
  const limit = isOmitted ? 512 : evaluate(analysis, node);
  const isValid = typeof limit === "number" && Number.isInteger(limit);
  return isValid && limit >= 0 && limit <= MAX_TEXT_BYTES ? limit : undefined;
}

/* ---- Deep sleep ---- */

/** The first and last pins of the ranges that stay powered while the chip sleeps. */
const WAKE_PINS: Readonly<Partial<Record<BoardManifest["mcu"], readonly (readonly number[])[]>>> = {
  esp32: [
    [0, 0],
    [2, 2],
    [4, 4],
    [12, 15],
    [25, 27],
    [32, 39],
  ],
  esp32s3: [[0, 21]],
  esp32c3: [[0, 5]],
  esp32c5: [[0, 6]],
  esp32c6: [[0, 7]],
};

/** The pin that ends a deep sleep; the firmware would crash with one that cannot. */
export function wakePin(analysis: Analysis, node: Node): PinDefinition | undefined {
  const { board } = analysis.project;
  const pin = pinAt(analysis, node);
  const ranges = WAKE_PINS[board.mcu];
  const isAwake = ranges?.some(([first = 0, last = 0]) => pin && pin.id >= first && pin.id <= last);
  if (pin !== undefined && (isAwake === false || !isReadable(analysis, pin))) {
    analysis.reporter.error(node, "PIN_CAPABILITY", `${pin.name} cannot wake up the ${board.name}`);
  }
  return pin;
}

/* ---- Checks ---- */

function checkCount({ reporter }: Analysis, devices: readonly Device[]): void {
  for (const [kind, group] of Map.groupBy(devices, (device) => device.kind)) {
    const max = MAX_DEVICES[kind] ?? Infinity;
    const extra = group[max];
    if (extra !== undefined) {
      const message = `the firmware can drive at most ${max} \`${kind}\``;
      reporter.error(extra.node, "LIMIT_EXCEEDED", message);
    }
  }
}

function checkCameraBus(analysis: Analysis, devices: readonly Device[]): void {
  const user = devices.find((device) => "i2c" in device && device.i2c.bus.id === 1);
  if (user !== undefined) {
    const message = `\`${user.name}\` uses i2c1, which the camera needs for its sensor; use i2c0`;
    analysis.reporter.error(user.node, "PIN_CONFLICT", message);
  }
}

function checkCamera(analysis: Analysis, { node }: CameraDevice, devices: readonly Device[]): void {
  const { board } = analysis.project;
  if (CAMERA_MCUS.has(board.mcu)) {
    checkCameraBus(analysis, devices);
  } else {
    const message = `${board.name} has no camera port; \`Camera\` needs an ESP32 or ESP32-S3`;
    analysis.reporter.error(node, "UNSUPPORTED", message);
  }
}

function checkSdMmcPins({ project, reporter }: Analysis, { pins }: SdCardDevice): void {
  const keys = ["cmd", "clk", "d0"] as const;
  const wrong = pins.find(({ pin }, index) => pin.id !== ESP32_SDMMC[keys[index] ?? "cmd"]);
  if (project.board.mcu === "esp32" && wrong !== undefined) {
    const { cmd, clk, d0 } = ESP32_SDMMC;
    const message = `an ESP32 has SDMMC on fixed pins: \`cmd\` ${cmd}, \`clk\` ${clk} and \`d0\` ${d0}`;
    reporter.error(wrong.node, "BUS_PIN", message);
  }
}

function checkSdCard(analysis: Analysis, device: SdCardDevice): void {
  const { hal, mcu, name } = analysis.project.board;
  if (hal === "avr") {
    const message = `${name} has too little memory for the file system of an \`SdCard\``;
    analysis.reporter.error(device.node, "UNSUPPORTED", message);
  } else if ("cmd" in device && mcu !== "esp32" && mcu !== "esp32s3") {
    const message = `${name} has no SDMMC peripheral; put the card on an SPI bus`;
    analysis.reporter.error(device.node, "UNSUPPORTED", message);
  } else if ("cmd" in device) {
    checkSdMmcPins(analysis, device);
  }
}

/** Checks what the driver in the HAL cannot do on this board. */
export function checkHalDevices(analysis: Analysis, devices: readonly Device[]): void {
  checkCount(analysis, devices);
  for (const device of devices) {
    if (device.kind === "Camera") {
      checkCamera(analysis, device, devices);
    } else if (device.kind === "SdCard") {
      checkSdCard(analysis, device);
    }
  }
}
