import type { CallExpression, Node } from "typescript/ast";

import { BOOL, I16, U16, U32 } from "../ctypes.ts";
import { audioOp, pulseRxOp, pulseTxOp } from "../drivers/signal-structs.ts";
import { labelDriver } from "../labels.ts";
import type {
  ArrayView,
  AudioDevice,
  Expr,
  FunctionScope,
  ParamSpec,
  PulsePinDevice,
} from "../types.ts";
import { childFrame } from "./await.ts";
import { isMissing, lowerOption } from "./devices.ts";
import { lengthOf } from "./elements.ts";
import { lowerAs } from "./expressions.ts";
import {
  awaitDriver,
  checkedCall,
  finishReceiving,
  finishSending,
  receivedBy,
  receivingData,
  resultType,
  sendingData,
} from "./hal-calls.ts";
import { checkOperandOrder, optionValues } from "./order.ts";
import { filledArray, sentArray } from "./transfers.ts";
import { INVALID, use } from "./values.ts";

/* ---- Pulses ---- */

const CAPTURE: readonly ParamSpec[] = [
  { name: "idle_ticks", key: "idleTicks", type: U16 },
  { name: "timeout_ms", key: "timeoutMs", type: U32 },
];

function sentFields(scope: FunctionScope, call: CallExpression, view: ArrayView): string[] {
  return [`.tx = ${sendingData(scope, call, view)}`, `.tx_len = ${lengthOf(view)}`];
}

function awaitPulseTx(scope: FunctionScope, call: CallExpression, { cName }: PulsePinDevice): Expr {
  const type = pulseTxOp(scope.codegen.analysis.project.structs);
  const view = sentArray(scope, call.arguments[0] ?? call, U16);
  if (view === undefined) {
    return INVALID;
  }
  const op = childFrame(scope, "pulse_tx", type);
  scope.lines.push(`${op} = (${type.name}){${sentFields(scope, call, view).join(", ")}};`);
  awaitDriver(scope, call, "panio_pulse_tx", [`&${cName}`, `&${op}`]);
  finishSending(scope, view, `${op}.tx`);
  return { code: `${op}.result`, type: resultType(type) };
}

interface Listening {
  readonly args: readonly Node[];
  readonly pulses?: Node;
}

/** The driver that captures, and the C fields for how. */
interface Capture {
  readonly cName: string;
  readonly settings: readonly string[];
}

/** The level that the line has before a capture. */
function levelBefore(
  scope: FunctionScope,
  { idleLevel }: PulsePinDevice,
  idle: Node | undefined,
): string {
  return isMissing(scope, idle) ? String(idleLevel) : lowerAs(scope, idle, BOOL);
}

interface CaptureArrays {
  readonly filled: ArrayView;
  /** What the line gets before it listens. */
  readonly sent?: ArrayView;
}

function awaitCaptured(
  scope: FunctionScope,
  call: CallExpression,
  { filled, sent }: CaptureArrays,
  { cName, settings }: Capture,
): Expr {
  const type = pulseRxOp(scope.codegen.analysis.project.structs);
  const op = childFrame(scope, "pulse_rx", type);
  const data = [`.data = ${receivingData(scope, call, filled)}`, `.cap = ${lengthOf(filled)}`];
  const tx = sent === undefined ? [] : sentFields(scope, call, sent);
  const fields = [`.has_tx = ${sent !== undefined}`, ...tx, ...data, ...settings];
  scope.lines.push(`${op} = (${type.name}){${fields.join(", ")}};`);
  awaitDriver(scope, call, "panio_pulse_rx", [`&${cName}`, `&${op}`]);
  finishReceiving(scope, filled, receivedBy(op, "value"));
  if (sent !== undefined) {
    finishSending(scope, sent, `${op}.tx`);
  }
  return { code: `${op}.result`, type: resultType(type) };
}

/** `args` come behind the pulses, which the line gets before it listens. */
function awaitPulseRx(
  scope: FunctionScope,
  call: CallExpression,
  device: PulsePinDevice,
  { args, pulses }: Listening,
): Expr {
  const [config = call, into = call, idle] = args;
  const sent = pulses && sentArray(scope, pulses, U16);
  const options = CAPTURE.map((spec) => `.${spec.name} = ${lowerOption(scope, config, spec)}`);
  const filled = filledArray(scope, into, U16);
  const settings = [...options, `.idle_level = ${levelBefore(scope, device, idle)}`];
  if (filled === undefined || (pulses !== undefined && sent === undefined)) {
    return INVALID;
  }
  const arrays = { filled, ...(sent && { sent }) };
  return awaitCaptured(scope, call, arrays, { cName: device.cName, settings });
}

export function awaitPulses(
  scope: FunctionScope,
  call: CallExpression,
  device: PulsePinDevice,
  name: string,
): Expr | undefined {
  checkOperandOrder(scope, call, [...call.arguments].flatMap(optionValues));
  switch (name) {
    case "tx": {
      labelDriver(scope.codegen, device, "panio_pulse_tx");
      return awaitPulseTx(scope, call, device);
    }
    case "rx": {
      labelDriver(scope.codegen, device, "panio_pulse_rx");
      return awaitPulseRx(scope, call, device, { args: call.arguments });
    }
    case "txRx": {
      labelDriver(scope.codegen, device, "panio_pulse_rx");
      const [pulses = call, ...args] = call.arguments;
      return awaitPulseRx(scope, call, device, { pulses, args });
    }
    default: {
      return undefined;
    }
  }
}

/* ---- Audio ---- */

/** `open` gives a `Result` without waiting. */
export function openAudio(scope: FunctionScope, device: AudioDevice): Expr {
  const open = use(scope.codegen, "panio_audio_open");
  labelDriver(scope.codegen, device, open);
  return checkedCall(scope, (error) => `${open}(&${device.cName}, ${error})`);
}

function awaitRecording(scope: FunctionScope, call: CallExpression, cName: string): Expr {
  const type = audioOp(scope.codegen.analysis.project.structs);
  const view = filledArray(scope, call.arguments[0] ?? call, I16);
  if (view === undefined) {
    return INVALID;
  }
  const op = childFrame(scope, "audio", type);
  const length = lengthOf(view);
  const fields = `.data = ${receivingData(scope, call, view)}, .len = ${length}`;
  scope.lines.push(`${op} = (${type.name}){${fields}};`);
  awaitDriver(scope, call, "panio_audio_read", [`&${cName}`, `&${op}`]);
  finishReceiving(scope, view, receivedBy(op));
  return { code: `${op}.result`, type: resultType(type) };
}

function awaitPlayback(scope: FunctionScope, call: CallExpression, cName: string): Expr {
  const type = audioOp(scope.codegen.analysis.project.structs);
  const view = sentArray(scope, call.arguments[0] ?? call, I16);
  if (view === undefined) {
    return INVALID;
  }
  const op = childFrame(scope, "audio", type);
  const fields = `.tx = ${sendingData(scope, call, view)}, .len = ${lengthOf(view)}`;
  scope.lines.push(`${op} = (${type.name}){${fields}};`);
  awaitDriver(scope, call, "panio_audio_write", [`&${cName}`, `&${op}`]);
  finishSending(scope, view, `${op}.tx`);
  return { code: `${op}.result`, type: resultType(type) };
}

export function awaitAudio(
  scope: FunctionScope,
  call: CallExpression,
  device: AudioDevice,
  name: string,
): Expr | undefined {
  if (name !== "read" && name !== "write") {
    return undefined;
  }
  const input = device.kind === "AudioInput";
  labelDriver(scope.codegen, device, input ? "panio_audio_read" : "panio_audio_write");
  return input
    ? awaitRecording(scope, call, device.cName)
    : awaitPlayback(scope, call, device.cName);
}
