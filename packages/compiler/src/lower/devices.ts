import {
  type CallExpression,
  type Node,
  type ObjectLiteralExpression,
  isObjectLiteralExpression,
} from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { namedOption } from "../analysis/radios.ts";
import { entryOf, resolveRef } from "../analysis/refs.ts";
import { transferAt } from "../analysis/transfers.ts";
import { unwrap } from "../ast.ts";
import { I32, U16, VOID, isScalar } from "../ctypes.ts";
import { canvasMethod, canvasOf, defaultInk, deviceMethod } from "../drivers/methods.ts";
import { isAudioDevice } from "../drivers/signal-methods.ts";
import type {
  CanvasInfo,
  Device,
  Expr,
  FunctionScope,
  HttpServerDevice,
  InstanceRef,
  MethodSpec,
  ParamSpec,
  ProgramDevice,
} from "../types.ts";
import { lowerWait } from "./durations.ts";
import { lowerAs } from "./expressions.ts";
import { cameraCall } from "./hal-devices.ts";
import { checkOperandOrder, optionValues } from "./order.ts";
import { isUndefined } from "./presence.ts";
import { openAudio } from "./signals.ts";
import { lowerText, lowerTextInto } from "./text.ts";
import { lowerShift } from "./transfers.ts";
import { lowerBind } from "./udp.ts";
import { fail, use } from "./values.ts";

/** The buffers of an operation in flight belong to the HAL, so nothing is stored while busy. */
function lowerBuffered(scope: FunctionScope, node: Node, device: string, buffer: string): string {
  const chars = `${device}.${buffer}`;
  const capacity = `${device}.busy ? 0 : sizeof ${chars}`;
  lowerTextInto(scope, node, { chars, capacity, overflow: `${device}.cut` });
  return chars;
}

/** Whether an object literal is written right here, so that its values run once. */
export function isWrittenHere(node: Node): boolean {
  return isObjectLiteralExpression(unwrap(node));
}

/** Whether an object literal has parts whose names it does not show. */
export function hasSpread({ properties }: ObjectLiteralExpression): boolean {
  return properties.some((property) => entryOf(property) === undefined);
}

export function isMissing(scope: FunctionScope, node: Node | undefined): node is undefined {
  return node === undefined || isUndefined(scope, node);
}

/** Whether `value` runs once, at the time of the call. */
function isKnownOption({ codegen }: FunctionScope, options: Node, value: Node): boolean {
  return isWrittenHere(options) || evaluate(codegen.analysis, value) !== undefined;
}

/** An option whose name the source knows; one without a value has a fallback. */
export function lowerOption(
  scope: FunctionScope,
  options: Node,
  { type, name, key = name, fallback = "0" }: ParamSpec,
): string {
  const { analysis } = scope.codegen;
  const ref = resolveRef(analysis, options);
  if (ref?.kind !== "record" || hasSpread(ref.node)) {
    return fail(scope, options, "write these options as an object literal").code;
  }
  const value = namedOption(analysis, options, key);
  if (isMissing(scope, value)) {
    return fallback;
  }
  return isKnownOption(scope, options, value)
    ? lowerAs(scope, value, type)
    : fail(scope, value, "write this option in the call").code;
}

function lowerParam(
  scope: FunctionScope,
  call: CallExpression,
  device: string,
  spec: ParamSpec,
  index: number,
): string {
  const { type, name, fallback, buffer } = spec;
  const argument = call.arguments[index];
  if (isMissing(scope, argument)) {
    return fallback ?? fail(scope, call, `\`${name}\` is missing`).code;
  }
  if (spec.isOption === true) {
    return lowerOption(scope, argument, spec);
  }
  if (buffer !== undefined) {
    return lowerBuffered(scope, argument, device, buffer);
  }
  return isScalar(type, "duration") ? lowerWait(scope, argument) : lowerAs(scope, argument, type);
}

export function methodArguments(
  scope: FunctionScope,
  call: CallExpression,
  device: string,
  { params }: MethodSpec,
): readonly string[] {
  /* Buffered texts are copied one after the other, before the call. */
  const unordered = [...call.arguments].filter((_, index) => params[index]?.buffer === undefined);
  const optionsAt = params.findIndex(({ isOption }) => isOption === true);
  const options = call.arguments[optionsAt];
  const operands = unordered.flatMap((node) => (node === options ? optionValues(node) : [node]));
  checkOperandOrder(scope, call, operands);
  return params.map((param, index) =>
    lowerParam(scope, call, device, param, param.isOption === true ? optionsAt : index),
  );
}

/** The leading `&device` argument, unless the function has none. */
export function deviceArgument(device: string, { takesDevice }: MethodSpec): readonly string[] {
  return takesDevice === false ? [] : [`&${device}`];
}

function deviceAt({ codegen }: FunctionScope, { node }: InstanceRef): Device | undefined {
  return codegen.model.devices.get(node);
}

function serverAt({ codegen }: FunctionScope, { node }: InstanceRef): HttpServerDevice | undefined {
  const { server } = codegen.model.http;
  return server?.node === node ? server : undefined;
}

function unknownMethod(scope: FunctionScope, call: CallExpression): Expr {
  const name = call.expression.getText();
  return fail(scope, call, `\`${name}\` is not a method of a device listed in \`devices\``);
}

export function deviceSpec(
  scope: FunctionScope,
  owner: InstanceRef,
  name: string,
): readonly [ProgramDevice, MethodSpec] | undefined {
  const device = deviceAt(scope, owner) ?? serverAt(scope, owner);
  const { structs } = scope.codegen.analysis.project;
  const spec = device && deviceMethod(structs, device, name);
  return device && spec && [device, spec];
}

/** A constant brightness is a duty that the firmware does not have to compute. */
function constantBrightness(
  { codegen }: FunctionScope,
  device: Device,
  { arguments: [value] }: CallExpression,
): Expr | undefined {
  const brightness = value && evaluate(codegen.analysis, value);
  if (device.kind !== "Led" || typeof brightness !== "number" || Number.isNaN(brightness)) {
    return undefined;
  }
  const { cName, activeLow, pwmHz } = device;
  const level = Math.min(1, Math.max(0, brightness));
  const duty = Math.round((activeLow ? 1 - level : level) * 0xff_ff);
  const args = [`&${cName}`, `${duty}u`, `${level > 0}`, `${pwmHz}u`];
  return { code: `${use(codegen, "panio_led_set_duty")}(${args.join(", ")})`, type: VOID };
}

/** Methods that take more than a function of the driver with the same arguments. */
function specialCall(
  scope: FunctionScope,
  call: CallExpression,
  device: Device,
  name: string,
): Expr | undefined {
  if (device.kind === "UdpSocket" && name === "bind") {
    return lowerBind(scope, device);
  }
  if (device.kind === "Camera") {
    return cameraCall(scope, call, device, name);
  }
  if (isAudioDevice(device) && name === "open") {
    return openAudio(scope, device);
  }
  const transfer = transferAt(scope.codegen.analysis, call);
  return transfer?.waits === false ? lowerShift(scope, transfer, device) : undefined;
}

export function lowerDeviceCall(
  scope: FunctionScope,
  call: CallExpression,
  owner: InstanceRef,
  name: string,
): Expr {
  const device = deviceAt(scope, owner);
  const constant =
    device && name === "setBrightness" ? constantBrightness(scope, device, call) : undefined;
  const special = constant ?? (device && specialCall(scope, call, device, name));
  if (special !== undefined) {
    return special;
  }
  const found = deviceSpec(scope, owner, name);
  if (found === undefined) {
    return unknownMethod(scope, call);
  }
  const [{ cName }, spec] = found;
  const args = [...deviceArgument(cName, spec), ...methodArguments(scope, call, cName, spec)];
  return { code: `${use(scope.codegen, spec.fn)}(${args.join(", ")})`, type: spec.returns };
}

/* ---- Canvas ---- */

function lowerCanvasText(
  scope: FunctionScope,
  call: CallExpression,
  canvas: string,
  info: CanvasInfo,
): Expr {
  const [x = call, y = call, content = call, color] = call.arguments;
  checkOperandOrder(scope, call, [...call.arguments]);
  const left = lowerAs(scope, x, I32);
  const top = lowerAs(scope, y, I32);
  const ink = color === undefined ? defaultInk(info) : lowerAs(scope, color, U16);
  const draw =
    (fn: string) =>
    (chars: string): string =>
      `${use(scope.codegen, fn)}(${[canvas, left, top, chars, ink].join(", ")})`;
  return lowerText(scope, content, {
    flash: draw("panio_canvas_text"),
    ram: draw("panio_canvas_text_ram"),
  });
}

export function canvasAt(scope: FunctionScope, node: Node | undefined): string | undefined {
  const ref = node && resolveRef(scope.codegen.analysis, node);
  const isCanvas = ref?.kind === "member" && ref.name === "canvas" && ref.owner.kind === "instance";
  const device = isCanvas ? deviceAt(scope, ref.owner) : undefined;
  return device && `&${device.cName}.canvas`;
}

function lowerBlit(scope: FunctionScope, call: CallExpression, canvas: string): Expr {
  const [content, x = call, y = call] = call.arguments;
  const source = canvasAt(scope, content);
  if (source === undefined) {
    return fail(scope, call, "the source must be the `canvas` of another display");
  }
  const args = [canvas, source, lowerAs(scope, x, I32), lowerAs(scope, y, I32)];
  return { code: `${use(scope.codegen, "panio_canvas_blit")}(${args.join(", ")})`, type: VOID };
}

function lowerShape(
  scope: FunctionScope,
  call: CallExpression,
  canvas: string,
  spec: MethodSpec,
): Expr {
  const args = [canvas, ...methodArguments(scope, call, canvas, spec)];
  return { code: `${use(scope.codegen, spec.fn)}(${args.join(", ")})`, type: spec.returns };
}

export function lowerCanvasCall(
  scope: FunctionScope,
  call: CallExpression,
  owner: InstanceRef,
  name: string,
): Expr {
  const device = deviceAt(scope, owner);
  const info = device && canvasOf(device);
  if (device === undefined || info === undefined) {
    return unknownMethod(scope, call);
  }
  const canvas = `&${device.cName}.canvas`;
  if (name === "text") {
    return lowerCanvasText(scope, call, canvas, info);
  }
  if (name === "blit") {
    return lowerBlit(scope, call, canvas);
  }
  const spec = canvasMethod(info, name);
  return spec === undefined ? unknownMethod(scope, call) : lowerShape(scope, call, canvas, spec);
}
