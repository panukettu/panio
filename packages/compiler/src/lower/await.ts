import {
  type AwaitExpression,
  type CallExpression,
  type Node,
  isCallExpression,
} from "typescript/ast";

import { resolveRef } from "../analysis/refs.ts";
import { isSocketWait } from "../analysis/sockets.ts";
import { isWrite } from "../analysis/streams.ts";
import { listDevice, transferAt } from "../analysis/transfers.ts";
import { unwrap } from "../ast.ts";
import { VOID, resultOf, valueType } from "../ctypes.ts";
import { uartTextFrame } from "../drivers/structs.ts";
import type {
  CType,
  ChannelInstance,
  Device,
  Expr,
  FunctionScope,
  InstanceRef,
  MemberRef,
  MethodSpec,
  ParamSpec,
  StructType,
  UartDevice,
} from "../types.ts";
import { awaitCentral } from "./ble-central.ts";
import { type PreparedCall, callFunction, prepareCall, calledValue } from "./calls.ts";
import { channelOf } from "./channels.ts";
import { awaitUntil } from "./conditions.ts";
import { deviceArgument, deviceSpec, lowerDeviceCall, methodArguments } from "./devices.ts";
import { lowerWait } from "./durations.ts";
import { lowerAs } from "./expressions.ts";
import { inputsOf } from "./functions.ts";
import { awaitCapture, awaitCard } from "./hal-devices.ts";
import { keepList } from "./lists.ts";
import { isAwaitFirst } from "./order.ts";
import { isPromiseCall } from "./promises.ts";
import { awaitAudio, awaitPulses } from "./signals.ts";
import { awaitSocket } from "./sockets.ts";
import { awaitWrite } from "./streams.ts";
import { lowerTextInto } from "./text.ts";
import { awaitTransfer } from "./transfers.ts";
import { awaitUdp } from "./udp.ts";
import { INVALID, fail, temporary, use } from "./values.ts";

export const DONE: Expr = { code: "", type: VOID };

/** Records where the task resumes and returns the matching `case`. */
export function suspensionPoint(scope: FunctionScope, node: Node): string {
  scope.suspensions.push(node);
  const state = scope.suspensions.length;
  scope.lines.push(`f->state = ${state};`);
  return `case ${state}:;`;
}

export function childFrame(scope: FunctionScope, name: string, type: CType): string {
  scope.awaited.set(name, type);
  return `f->await.${name}`;
}

/** Checks `isPending` now and again after every wake until it is false. */
export function awaitWhile(scope: FunctionScope, node: Node, isPending: string): void {
  const resume = suspensionPoint(scope, node);
  scope.lines.push("PANIO_FALLTHROUGH;", resume, `if (${isPending}) return PANIO_POLL_PENDING;`);
}

function awaitSleep(scope: FunctionScope, call: CallExpression): Expr {
  const [duration = call] = call.arguments;
  const ms = lowerWait(scope, duration);
  scope.lines.push(`panio_rt_sleep_ms(ctx->rt, ctx->task_id, ${ms});`);
  const resume = suspensionPoint(scope, call);
  scope.lines.push("return PANIO_POLL_PENDING;", resume);
  return DONE;
}

/** Runs a function that can pause in a frame of its own, inside the frame of the caller. */
function awaitFrame(
  scope: FunctionScope,
  node: Node,
  { unit, args }: PreparedCall,
  frame: StructType,
): Expr {
  const { cName, returns } = unit;
  const child = childFrame(scope, cName, frame);
  const copies = inputsOf(unit).map(
    ({ name }, index) => `${child}.${name} = ${args[index] ?? "0"};`,
  );
  scope.lines.push(...copies, `${child}.state = 0;`);
  awaitWhile(scope, node, `poll_${cName}(&${child}, ctx) == PANIO_POLL_PENDING`);
  return { code: returns.kind === "void" ? "" : `${child}.ret`, type: valueType(returns) };
}

/** A function that never pauses still runs before the rest of the expression around its `await`. */
function runNow(scope: FunctionScope, { code, type }: Expr): Expr {
  if (type.kind === "void") {
    scope.lines.push(`${code};`);
    return DONE;
  }
  const result = temporary(scope, "awaited", type);
  scope.lines.push(`${result} = ${code};`, `(void)${result};`);
  return { code: result, type };
}

export function awaitUnit(scope: FunctionScope, node: Node, prepared: PreparedCall): Expr {
  if (!prepared.unit.suspends) {
    return runNow(scope, calledValue(scope, callFunction(prepared)));
  }
  const { frame } = scope.codegen.functions.get(prepared.unit) ?? {};
  return frame === undefined
    ? INVALID
    : calledValue(scope, awaitFrame(scope, node, prepared, frame));
}

/** avr-gcc misses the other fields of an operation that has a struct literal as one of them. */
function operationField(scope: FunctionScope, { name, type }: ParamSpec, value: string): string {
  if (type.kind !== "struct") {
    return `.${name} = ${value}`;
  }
  const copy = temporary(scope, name, type);
  scope.lines.push(`${copy} = ${value};`);
  return `.${name} = ${copy}`;
}

function awaitOperation(
  scope: FunctionScope,
  call: CallExpression,
  dev: string,
  spec: MethodSpec,
): Expr {
  const { op, fn, params, returns, resultField = "result" } = spec;
  if (op === undefined) {
    return fail(scope, call, "this method does not return a promise");
  }
  const args = methodArguments(scope, call, dev, spec);
  const fields = params.map((param, index) => operationField(scope, param, args[index] ?? "0"));
  const child = childFrame(scope, op.name.replace(/^panio_(?<name>\w+)_t$/u, "$<name>"), op);
  scope.lines.push(`${child} = (${op.name}){${fields.join(", ") || "0"}};`);
  const pollArgs = [...deviceArgument(dev, spec), `&${child}`, "ctx"];
  const poll = `${use(scope.codegen, fn)}(${pollArgs.join(", ")})`;
  awaitWhile(scope, call, `${poll} == PANIO_POLL_PENDING`);
  return { code: returns.kind === "void" ? "" : `${child}.${resultField}`, type: returns };
}

/** The text goes into the device first, because its own `await`s share the frame of the operation. */
function awaitSerial(scope: FunctionScope, call: CallExpression, device: UartDevice): Expr {
  const { codegen } = scope;
  const { structs } = codegen.analysis.project;
  const { cName, txBytes } = device;
  const [text = call] = call.arguments;
  const target = { chars: `${cName}.tx_buf`, capacity: `${txBytes + 1}`, overflow: `${cName}.cut` };
  lowerTextInto(scope, text, target);
  const child = childFrame(scope, `${cName}_text`, uartTextFrame(structs, device));
  const poll = `${use(codegen, "panio_uart_write")}(&${cName}, &${child}.op, ctx)`;
  scope.lines.push(`${child}.op = (panio_uart_text_op_t){.bytes = ${child}.bytes};`);
  awaitWhile(scope, call, `${poll} == PANIO_POLL_PENDING`);
  return { code: `${child}.op.write.result`, type: resultOf(structs, VOID) };
}

function awaitSend(
  scope: FunctionScope,
  call: CallExpression,
  { cName, element }: ChannelInstance,
): Expr {
  const [argument = call] = call.arguments;
  const value = lowerAs(scope, argument, element);
  const slot = childFrame(scope, `send_${cName}`, element);
  scope.lines.push(`${slot} = ${value};`);
  awaitWhile(scope, call, `!${cName}_try_send(&${cName}, ctx, ${slot})`);
  return DONE;
}

function awaitReceive(
  scope: FunctionScope,
  call: CallExpression,
  { cName, element }: ChannelInstance,
): Expr {
  const slot = childFrame(scope, `recv_${cName}`, element);
  awaitWhile(scope, call, `!${cName}_try_recv(&${cName}, ctx, &${slot})`);
  return { code: slot, type: element };
}

function awaitChannel(
  scope: FunctionScope,
  call: CallExpression,
  { node }: InstanceRef,
  name: string,
): Expr {
  const channel = channelOf(scope.codegen, node);
  if (channel === undefined) {
    return INVALID;
  }
  if (name === "send") {
    return awaitSend(scope, call, channel);
  }
  return name === "recv"
    ? awaitReceive(scope, call, channel)
    : fail(scope, call, `\`Channel.${name}\` does not return a promise`);
}

function awaitDevice(
  scope: FunctionScope,
  call: CallExpression,
  owner: InstanceRef,
  name: string,
): Expr | undefined {
  const [device, spec] = deviceSpec(scope, owner, name) ?? [];
  if (device === undefined || spec === undefined) {
    return undefined;
  }
  const { analysis } = scope.codegen;
  const isImmediate = spec.op === undefined && isPromiseCall(analysis, call);
  if (!isImmediate) {
    const result = awaitOperation(scope, call, device.cName, spec);
    return listDevice(analysis, call) ? keepList(scope, call, result) : result;
  }
  scope.lines.push(`${lowerDeviceCall(scope, call, owner, name).code};`);
  return DONE;
}

/** Devices whose operations have their own code. */
function awaitOwn(
  scope: FunctionScope,
  call: CallExpression,
  device: Device,
  name: string,
): Expr | undefined {
  switch (device.kind) {
    case "UdpSocket": {
      return awaitUdp(scope, call, device, name);
    }
    case "SdCard": {
      return awaitCard(scope, call, device, name);
    }
    case "PulsePin": {
      return awaitPulses(scope, call, device, name);
    }
    case "AudioInput":
    case "AudioOutput": {
      return awaitAudio(scope, call, device, name);
    }
    case "BleCentral": {
      return awaitCentral(scope, call, device, name);
    }
    default: {
      return undefined;
    }
  }
}

/** Operations on texts and arrays that a device copies. */
function awaitCopied(
  scope: FunctionScope,
  call: CallExpression,
  device: Device,
  name: string,
): Expr | undefined {
  if (device.kind === "Uart" && name === "write") {
    return awaitSerial(scope, call, device);
  }
  if (device.kind === "Camera" && name === "capture") {
    return awaitCapture(scope, call);
  }
  const own = awaitOwn(scope, call, device, name);
  if (own !== undefined) {
    return own;
  }
  const transfer = transferAt(scope.codegen.analysis, call);
  return transfer && awaitTransfer(scope, transfer, device);
}

function awaitInstance(
  scope: FunctionScope,
  call: CallExpression,
  owner: InstanceRef,
  name: string,
): Expr | undefined {
  if (owner.className === "Channel") {
    return awaitChannel(scope, call, owner, name);
  }
  if (owner.className === "Program" && name === "until") {
    return awaitUntil(scope, call);
  }
  const device = scope.codegen.model.devices.get(owner.node);
  const copied = device && awaitCopied(scope, call, device, name);
  return copied ?? awaitDevice(scope, call, owner, name);
}

function awaitMember(scope: FunctionScope, call: CallExpression, { owner, name }: MemberRef): Expr {
  const awaited = owner.kind === "instance" ? awaitInstance(scope, call, owner, name) : undefined;
  return (
    awaited ?? fail(scope, call, `\`${call.expression.getText()}\` cannot be awaited on the device`)
  );
}

function awaitCallee(scope: FunctionScope, call: CallExpression): Expr {
  const callee = resolveRef(scope.codegen.analysis, call.expression);
  if (callee?.kind === "function") {
    return awaitUnit(scope, call, prepareCall(scope, call, callee.node));
  }
  if (callee?.kind === "member") {
    return awaitMember(scope, call, callee);
  }
  return callee?.kind === "builtin" && callee.name === "sleep"
    ? awaitSleep(scope, call)
    : fail(scope, call, `\`${call.expression.getText()}\` cannot be awaited on the device`);
}

/** Emits the code that waits for `call` and returns where its result is stored. */
export function awaitCall(scope: FunctionScope, call: CallExpression): Expr {
  const { project } = scope.codegen.analysis;
  if (isSocketWait(project, call)) {
    return awaitSocket(scope, call);
  }
  return isWrite(project, call) ? awaitWrite(scope, call) : awaitCallee(scope, call);
}

export function lowerAwait(scope: FunctionScope, node: AwaitExpression): Expr {
  const { analysis } = scope.codegen;
  if (scope.unit?.suspends !== true) {
    const message = "`await` works inside async functions; start one with `program.spawn`";
    analysis.reporter.error(node, "AWAIT_POSITION", message);
    return INVALID;
  }
  if (!isAwaitFirst(analysis, node)) {
    const message =
      "values computed before this `await` would be lost; store its result in a `const` first";
    analysis.reporter.error(node, "AWAIT_POSITION", message);
    return INVALID;
  }
  const call = unwrap(node.expression);
  return isCallExpression(call)
    ? awaitCall(scope, call)
    : fail(scope, node, "only calls can be awaited");
}
