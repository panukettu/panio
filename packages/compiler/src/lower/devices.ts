import type { CallExpression, Node } from "typescript/ast";

import { resolveRef } from "../analysis/refs.ts";
import { I32, U16, VOID } from "../ctypes.ts";
import { canvasMethod, canvasOf, deviceMethod } from "../drivers/methods.ts";
import type {
  CanvasInfo,
  Device,
  Expr,
  FunctionScope,
  InstanceRef,
  MethodSpec,
  ParamSpec,
} from "../types.ts";
import { lowerAs } from "./expressions.ts";
import { checkOperandOrder } from "./order.ts";
import { lowerText, lowerTextInto } from "./text.ts";
import { fail, use } from "./values.ts";

/** The buffers of an operation in flight belong to the HAL, so nothing is stored while busy. */
function lowerBuffered(scope: FunctionScope, node: Node, device: string, buffer: string): string {
  const chars = `${device}.${buffer}`;
  const capacity = `${device}.busy ? 0 : sizeof ${chars}`;
  lowerTextInto(scope, node, { chars, capacity, overflow: `${device}.cut` });
  return chars;
}

function lowerParam(
  scope: FunctionScope,
  call: CallExpression,
  device: string,
  { type, name, fallback, buffer }: ParamSpec,
  index: number,
): string {
  const argument = call.arguments[index];
  if (argument === undefined) {
    return fallback ?? fail(scope, call, `\`${name}\` is missing`).code;
  }
  return buffer === undefined
    ? lowerAs(scope, argument, type)
    : lowerBuffered(scope, argument, device, buffer);
}

export function methodArguments(
  scope: FunctionScope,
  call: CallExpression,
  device: string,
  { params }: MethodSpec,
): readonly string[] {
  /* Buffered texts are copied one after the other, before the call. */
  const unordered = [...call.arguments].filter((_, index) => params[index]?.buffer === undefined);
  checkOperandOrder(scope, call, unordered);
  return params.map((param, index) => lowerParam(scope, call, device, param, index));
}

/** The leading `&device` argument, unless the function has none. */
export function deviceArgument(device: string, { takesDevice }: MethodSpec): readonly string[] {
  return takesDevice === false ? [] : [`&${device}`];
}

function deviceAt({ codegen }: FunctionScope, { node }: InstanceRef): Device | undefined {
  return codegen.model.devices.get(node);
}

function unknownMethod(scope: FunctionScope, call: CallExpression): Expr {
  const name = call.expression.getText();
  return fail(scope, call, `\`${name}\` is not a method of a device listed in \`devices\``);
}

export function deviceSpec(
  scope: FunctionScope,
  owner: InstanceRef,
  name: string,
): readonly [Device, MethodSpec] | undefined {
  const device = deviceAt(scope, owner);
  const { structs } = scope.codegen.analysis.project;
  const spec = device && deviceMethod(structs, device, name);
  return device && spec && [device, spec];
}

export function lowerDeviceCall(
  scope: FunctionScope,
  call: CallExpression,
  owner: InstanceRef,
  name: string,
): Expr {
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
  { mono1 }: CanvasInfo,
): Expr {
  const [x = call, y = call, content = call, color] = call.arguments;
  checkOperandOrder(scope, call, [...call.arguments]);
  const left = lowerAs(scope, x, I32);
  const top = lowerAs(scope, y, I32);
  const fallback = mono1 ? "1" : "0xFFFFu";
  const ink = color === undefined ? fallback : lowerAs(scope, color, U16);
  const draw =
    (fn: string) =>
    (chars: string): string =>
      `${use(scope.codegen, fn)}(${[canvas, left, top, chars, ink].join(", ")})`;
  return lowerText(scope, content, {
    flash: draw("panio_canvas_text"),
    ram: draw("panio_canvas_text_ram"),
  });
}

function canvasAt(scope: FunctionScope, node: Node | undefined): string | undefined {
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
