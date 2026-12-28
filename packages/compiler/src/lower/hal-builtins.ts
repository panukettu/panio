import type { CallExpression, Node } from "typescript/ast";

import { arraySource, arrayStorage } from "../analysis/arrays.ts";
import { wakePin } from "../analysis/hal-devices.ts";
import { namedOption } from "../analysis/radios.ts";
import { resolveRef } from "../analysis/refs.ts";
import { arraysFor } from "../analysis/usage.ts";
import { DURATION, I32, SYMBOL, VOID, resultOf } from "../ctypes.ts";
import { jpegSize } from "../drivers/hal-structs.ts";
import type { ArrayView, Expr, FunctionScope, ParamSpec } from "../types.ts";
import { canvasAt, lowerOption } from "./devices.ts";
import { lengthOf } from "./elements.ts";
import { checkOperandOrder, optionValues } from "./order.ts";
import { isUndefined } from "./presence.ts";
import { sentArray, dataOf } from "./transfers.ts";
import { INVALID, fail, symbolName, temporary, use } from "./values.ts";

function optionOf(
  scope: FunctionScope,
  options: Node | undefined,
  spec: ParamSpec & Required<Pick<ParamSpec, "fallback">>,
): string {
  return options === undefined || isUndefined(scope, options)
    ? spec.fallback
    : lowerOption(scope, options, spec);
}

/* ---- Deep sleep ---- */

export function lowerWakeReason({ codegen }: FunctionScope): Expr {
  return { code: `${use(codegen, "panio_wake_reason")}()`, type: SYMBOL };
}

function lowerWakePin(scope: FunctionScope, options: Node | undefined): string {
  const { analysis } = scope.codegen;
  const node = options && namedOption(analysis, options, "pin");
  const pin = node === undefined || isUndefined(scope, node) ? undefined : wakePin(analysis, node);
  return pin === undefined ? "PANIO_PIN_NONE" : String(pin.id);
}

export function lowerDeepSleep(
  scope: FunctionScope,
  call: CallExpression,
  [options]: readonly Node[],
): Expr {
  const { codegen } = scope;
  checkOperandOrder(scope, call, options ? optionValues(options) : []);
  const fallback = symbolName(codegen, "high");
  const args = [
    optionOf(scope, options, { name: "after", type: DURATION, fallback: "0" }),
    lowerWakePin(scope, options),
    optionOf(scope, options, { name: "level", type: SYMBOL, fallback }),
  ];
  return { code: `${use(codegen, "panio_deep_sleep")}(${args.join(", ")})`, type: VOID };
}

/* ---- JPEG ---- */

/** The decoder reads its bytes from RAM, and flash of an AVR has addresses of its own. */
function jpegBytes(scope: FunctionScope, node: Node): ArrayView | undefined {
  const { analysis } = scope.codegen;
  const bytes = sentArray(scope, node);
  const source = arraySource(resolveRef(analysis, node));
  const arrays = source === undefined ? [] : arraysFor(analysis.bindings, source);
  const isInFlash = arrays.some((array) => arrayStorage(analysis, array) === "flash");
  if (analysis.project.board.hal === "avr" && isInFlash) {
    const message =
      "a constant array is in flash on an AVR, where the decoder cannot read it; receive the picture into an array of `program.state`";
    analysis.reporter.error(node, "UNSUPPORTED", message);
    return undefined;
  }
  return bytes;
}

function jpegPlace(scope: FunctionScope, options: Node | undefined): string {
  const fallback = symbolName(scope.codegen, "threshold");
  const fields = [
    { name: "x", type: I32, fallback: "0" },
    { name: "y", type: I32, fallback: "0" },
    { name: "scale_shift", key: "scaleShift", type: I32, fallback: "0" },
    { name: "mono_threshold", key: "monoThreshold", type: I32, fallback: "128" },
    { name: "dither", type: SYMBOL, fallback },
  ].map((spec) => `.${spec.name} = ${optionOf(scope, options, spec)}`);
  return `(panio_jpeg_place_t){${fields.join(", ")}}`;
}

/** Draws `picture`, which is the C arguments up to the place on the canvas. */
function drawJpeg(scope: FunctionScope, picture: readonly string[], place: string): Expr {
  const { codegen, lines } = scope;
  const { structs } = codegen.analysis.project;
  const type = resultOf(structs, jpegSize(structs));
  const drawn = temporary(scope, "drawn", type);
  const args = [...picture, place, `&${drawn}.value.width`, `&${drawn}.value.height`];
  lines.push(
    `${drawn} = (${type.name}){.error = ${symbolName(codegen, "invalid")}};`,
    `${drawn}.ok = ${use(codegen, "panio_canvas_jpeg")}(${args.join(", ")});`,
  );
  return { code: drawn, type };
}

export function lowerJpeg(
  scope: FunctionScope,
  node: CallExpression,
  [jpeg = node, target = node, options]: readonly Node[],
): Expr {
  const canvas = canvasAt(scope, target);
  if (canvas === undefined) {
    return fail(scope, target, "a picture can only be drawn on the `canvas` of a display");
  }
  checkOperandOrder(scope, node, [jpeg, target, ...(options ? optionValues(options) : [])]);
  const bytes = jpegBytes(scope, jpeg);
  if (bytes === undefined) {
    return INVALID;
  }
  const picture = [canvas, dataOf(bytes), lengthOf(bytes)];
  return drawJpeg(scope, picture, jpegPlace(scope, options));
}
