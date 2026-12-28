import type { PinDefinition } from "@0xp/panio/hal";
import {
  type CallExpression,
  type Node,
  isCallExpression,
  isPropertyAccessExpression,
} from "typescript/ast";

import { isAudioDevice, isSignalDevice } from "../drivers/signal-methods.ts";
import type {
  Analysis,
  AudioDevice,
  DShotDevice,
  Device,
  OokDevice,
  PinClaim,
  PinRole,
  PulseLineDevice,
  PulsePinDevice,
  SignalDevice,
} from "../types.ts";
import {
  type DeviceContext,
  argument,
  boolOption,
  checkedInt,
  choice,
  constant,
  deviceBase,
  intOption,
  option,
} from "./options.ts";
import { isReadable } from "./pins.ts";
import { projectNodes } from "./resizes.ts";
import { calledDevice } from "./transfers.ts";
import { claim } from "./wiring.ts";

const MAX_U32 = 0xff_ff_ff_ff;
/** A pulse has 15 bits for its length. */
const MAX_TICKS = 0x7f_ff;

/** Bits per second. */
const DSHOT_HZ: Readonly<Record<string, number>> = {
  DShot150: 150_000,
  DShot300: 300_000,
  DShot600: 600_000,
};

/** `0` and `1`: the slots that both HALs have. */
const LAST_AUDIO_SLOT = 1;

/* ---- Pulses ---- */

const SENDING_METHODS = new Set(["tx", "txRx", "send"]);

function isSending({ expression }: CallExpression): boolean {
  return isPropertyAccessExpression(expression) && SENDING_METHODS.has(expression.name.text);
}

/** Whether the program sends anything through the device, for which the pin has to be an output. */
function sends({ analysis, node }: DeviceContext): boolean {
  return projectNodes(analysis)
    .filter(isCallExpression)
    .some((call) => isSending(call) && calledDevice(analysis, call)?.node === node);
}

function linePin(context: DeviceContext, role: PinRole): PinClaim | undefined {
  return claim(context, argument(context, 0), role);
}

function directionOf(context: DeviceContext): PinRole {
  return sends(context) ? "output" : "input";
}

export function buildPulsePin(context: DeviceContext): PulsePinDevice | undefined {
  const pin = linePin(context, directionOf(context));
  const hz = { max: MAX_U32 };
  return (
    pin && {
      ...deviceBase(context, [pin]),
      kind: "PulsePin",
      pin: pin.pin.id,
      tickHz: intOption(context, { ...hz, key: "tickHz", min: 1, fallback: 1_000_000 }),
      carrierHz: intOption(context, { ...hz, key: "carrierHz", min: 0 }),
      idleLevel: boolOption(context, "idleLevel", false),
    }
  );
}

export function buildDShot(context: DeviceContext): DShotDevice | undefined {
  const pin = linePin(context, "output");
  const speed = constant(context, argument(context, 1)) ?? "DShot600";
  const rateHz = typeof speed === "string" ? DSHOT_HZ[speed] : undefined;
  return (
    pin && {
      ...deviceBase(context, [pin]),
      kind: "DShot",
      pin: pin.pin.id,
      rateHz: rateHz ?? 0,
    }
  );
}

/** The sensors answer on the line that the program pulls low. */
export function pulseLine(kind: PulseLineDevice["kind"]) {
  return (context: DeviceContext): PulseLineDevice | undefined => {
    const pin = linePin(context, kind === "IrNec" ? directionOf(context) : "output");
    return pin && { ...deviceBase(context, [pin]), kind, pin: pin.pin.id };
  };
}

type OokTimes = Pick<OokDevice, "shortUs" | "longUs" | "syncLowUs">;

/** The receiver tells the two widths apart, and the pause of a sync from both. */
function checkTimes(context: DeviceContext, { shortUs, longUs, syncLowUs }: OokTimes): void {
  const { reporter } = context.analysis;
  const width = option(context, "shortUs") ?? option(context, "longUs");
  const sync = option(context, "syncLowUs") ?? width;
  if (width !== undefined && shortUs >= longUs) {
    reporter.error(width, "DEVICE_OPTION", "`shortUs` must be less than `longUs`");
  } else if (sync !== undefined && syncLowUs !== 0 && syncLowUs <= longUs * 1.5) {
    const message = "`syncLowUs` must be 0 or more than 1.5 times `longUs`";
    reporter.error(sync, "DEVICE_OPTION", message);
  }
}

export function buildOok(context: DeviceContext): OokDevice | undefined {
  const pin = linePin(context, directionOf(context));
  const width = { min: 1, max: MAX_TICKS };
  const times = {
    shortUs: intOption(context, { ...width, key: "shortUs", fallback: 350 }),
    longUs: intOption(context, { ...width, key: "longUs", fallback: 1050 }),
    syncLowUs: intOption(context, { ...width, key: "syncLowUs", min: 0, fallback: 10_850 }),
  };
  checkTimes(context, times);
  return pin && { ...deviceBase(context, [pin]), kind: "Ook433", pin: pin.pin.id, ...times };
}

/* ---- Audio ---- */

interface AudioPins {
  readonly clk: PinClaim;
  readonly ws: PinClaim | undefined;
  readonly data: PinClaim;
}

function audioPins(context: DeviceContext, mode: AudioDevice["mode"]): AudioPins | undefined {
  const clk = claim(context, option(context, "clkPin"), "output");
  const ws = mode === "pdm_rx" ? undefined : claim(context, option(context, "wsPin"), "output");
  const data = claim(context, option(context, "dataPin"), mode === "i2s_tx" ? "output" : "input");
  if (
    mode !== "pdm_rx" &&
    context.options !== undefined &&
    option(context, "wsPin") === undefined
  ) {
    const message = "I2S needs a `wsPin` for its word select";
    context.analysis.reporter.error(context.options, "DEVICE_OPTION", message);
  }
  return clk && data && { clk, ws, data };
}

function buildAudio(
  context: DeviceContext,
  kind: AudioDevice["kind"],
  mode: AudioDevice["mode"],
): AudioDevice | undefined {
  const pins = audioPins(context, mode);
  const slot = { key: "slot", min: 0, max: LAST_AUDIO_SLOT };
  const channels = { key: "channels", min: 1, max: mode === "pdm_rx" ? 1 : 2 };
  return (
    pins && {
      ...deviceBase(context, [pins.clk, pins.ws, pins.data]),
      kind,
      slot: checkedInt(context, argument(context, 0), slot),
      mode,
      sampleRateHz: intOption(context, { key: "sampleRateHz", min: 1, max: MAX_U32 }),
      channels: intOption(context, channels),
      clk: pins.clk.pin.id,
      ...(pins.ws && { ws: pins.ws.pin.id }),
      data: pins.data.pin.id,
    }
  );
}

export function buildAudioInput(context: DeviceContext): AudioDevice | undefined {
  const mode = choice(context, "mode", ["i2s_rx", "pdm_rx"]) ?? "i2s_rx";
  return buildAudio(context, "AudioInput", mode);
}

export function buildAudioOutput(context: DeviceContext): AudioDevice | undefined {
  return buildAudio(context, "AudioOutput", "i2s_tx");
}

/* ---- Checks ---- */

function checkSlots({ reporter }: Analysis, devices: readonly Device[]): void {
  for (const [slot, [first, ...others]] of Map.groupBy(
    devices.filter(isAudioDevice),
    (device) => device.slot,
  )) {
    for (const { node } of others) {
      const message = `\`${first?.name}\` already uses audio slot ${slot}`;
      reporter.error(node, "PIN_CONFLICT", message);
    }
  }
}

/** Whether only the radio chip can drive a pin, which the hardware for signals cannot. */
function isRemote(analysis: Analysis, pin: PinDefinition): boolean {
  return pin.id !== analysis.project.board.powerHoldPin && !isReadable(analysis, pin);
}

function checkSignal(analysis: Analysis, { kind, name, node, pins }: SignalDevice): void {
  const { board } = analysis.project;
  const remote: { readonly pin: PinDefinition; readonly node: Node } | undefined = pins.find(
    ({ pin, role }) => role === "output" && isRemote(analysis, pin),
  );
  if (board.hal === "avr") {
    const message = `${board.name} has no hardware for \`${kind}\``;
    analysis.reporter.error(node, "UNSUPPORTED", message);
  } else if (remote !== undefined) {
    const message = `${remote.pin.name} is a pin of the radio chip, which is too slow for \`${name}\``;
    analysis.reporter.error(remote.node, "PIN_CAPABILITY", message);
  }
}

export function checkSignalDevices(analysis: Analysis, devices: readonly Device[]): void {
  checkSlots(analysis, devices);
  for (const device of devices.filter(isSignalDevice)) {
    checkSignal(analysis, device);
  }
}
