import {
  type CallExpression,
  type Node,
  SyntaxKind,
  type TemplateExpression,
  isBinaryExpression,
  isCallExpression,
  isPropertyAccessExpression,
  isTemplateExpression,
} from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { unwrap } from "../ast.ts";
import { F32, STRING, VOID, intOf, isMaybe, isNumeric, isScalar } from "../ctypes.ts";
import type { Expr, FunctionScope, TextPart, TextSink, TextTarget } from "../types.ts";
import { lowerExpression } from "./expressions.ts";
import { commonNumber } from "./numbers.ts";
import { failMissing } from "./optionals.ts";
import {
  INVALID,
  capture,
  cast,
  coerce,
  constantExpr,
  fail,
  stringLiteral,
  use,
} from "./values.ts";

const MAX_DECIMALS = 6;

/** Bytes of the stack buffer for texts without a length of their own, including the NUL. */
const STACK_TEXT_BYTES = 64;

function flashPart(text: string): readonly TextPart[] {
  const args = `PANIO_STR(${stringLiteral(text)})`;
  return text === "" ? [] : [{ helper: "panio_text_flash", args, isConstant: true }];
}

function valuePart(scope: FunctionScope, node: Node, expr: Expr): TextPart {
  const { type, code } = expr;
  if (isScalar(type, "string") || isScalar(type, "symbol")) {
    return { helper: "panio_text_flash", args: coerce(scope, node, expr, STRING) };
  }
  if (isScalar(type, "bool")) {
    return { helper: "panio_text_bool", args: code };
  }
  if (isScalar(type, "f32")) {
    return { helper: "panio_text_f32", args: `${code}, 3, true` };
  }
  if (intOf(type) === undefined && expr !== INVALID) {
    fail(scope, node, "only strings, numbers and booleans can be formatted");
  }
  const size = commonNumber([expr]);
  return { helper: `panio_text_${size.name}`, args: cast(expr, size) };
}

/** The constant `digits` of `toFixed(digits)`, if the text helper supports it. */
function digitsOf(scope: FunctionScope, argument: Node | undefined): number | undefined {
  const digits = argument === undefined ? 0 : evaluate(scope.codegen.analysis, argument);
  const isValid = typeof digits === "number" && digits >= 0 && digits <= MAX_DECIMALS;
  return isValid ? digits : undefined;
}

function toFixedPart(scope: FunctionScope, node: Node): TextPart | undefined {
  if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression)) {
    return undefined;
  }
  const { name, expression } = node.expression;
  if (name.text !== "toFixed") {
    return undefined;
  }
  const digits = digitsOf(scope, node.arguments[0]);
  const value = lowerExpression(scope, expression);
  if (digits === undefined || !isNumeric(value.type)) {
    fail(scope, node, `\`toFixed\` takes a constant number of digits in 0..${MAX_DECIMALS}`);
  }
  return { helper: "panio_text_f32", args: `${cast(value, F32)}, ${digits ?? 0}, false` };
}

/** Whether `+` concatenates here, judged by syntax: some operand is written as a string. */
function isTextual(scope: FunctionScope, node: Node): boolean {
  const target = unwrap(node);
  if (isBinaryExpression(target) && target.operatorToken.kind === SyntaxKind.PlusToken) {
    return isTextual(scope, target.left) || isTextual(scope, target.right);
  }
  const isConstant = typeof evaluate(scope.codegen.analysis, target) === "string";
  return isConstant || isTemplateExpression(target);
}

/** JavaScript would print `undefined` where the device has no text for it. */
function isUnchecked(scope: FunctionScope, node: Node): boolean {
  const { ofNode } = scope.codegen.analysis.project.facts;
  return isMaybe(ofNode.get(node));
}

function templateParts(scope: FunctionScope, node: TemplateExpression): readonly TextPart[] {
  const spans = node.templateSpans.flatMap(({ expression, literal }) => [
    ...textParts(scope, expression),
    ...flashPart(literal.text),
  ]);
  return [...flashPart(node.head.text), ...spans];
}

function missingPart(scope: FunctionScope, node: Node): TextPart {
  return valuePart(scope, node, failMissing(scope, node));
}

/** A value that the device computes, and the lines it needs. */
function devicePart(scope: FunctionScope, node: Node): TextPart {
  const { setup, value } = capture(
    scope,
    () => toFixedPart(scope, node) ?? valuePart(scope, node, lowerExpression(scope, node)),
  );
  return setup.length === 0 ? value : { ...value, setup };
}

function textParts(scope: FunctionScope, node: Node): readonly TextPart[] {
  const target = unwrap(node);
  const constant = evaluate(scope.codegen.analysis, target);
  if (typeof constant === "string") {
    return flashPart(constant);
  }
  if (constant !== undefined) {
    return [{ ...valuePart(scope, target, constantExpr(scope, constant)), isConstant: true }];
  }
  if (isTemplateExpression(target)) {
    return templateParts(scope, target);
  }
  if (isBinaryExpression(target) && isTextual(scope, target)) {
    return [target.left, target.right].flatMap((side) => textParts(scope, side));
  }
  return [isUnchecked(scope, node) ? missingPart(scope, target) : devicePart(scope, target)];
}

/**
 * The parts of a text. Lines that the first value needs run before the text begins, where they can
 * `await`; the others run between the values, in the order of JavaScript.
 */
function lowerParts(scope: FunctionScope, node: Node): readonly TextPart[] {
  const parts = textParts(scope, node);
  const first = parts.find(({ isConstant }) => isConstant !== true);
  scope.lines.push(...(first?.setup ?? []));
  return parts.map((part) => (part === first ? { helper: part.helper, args: part.args } : part));
}

function format(
  { codegen }: FunctionScope,
  parts: readonly TextPart[],
  { chars, capacity }: Omit<TextTarget, "overflow">,
): readonly string[] {
  const appends = parts.flatMap(({ helper, args, setup = [] }) => [
    ...setup,
    `${use(codegen, helper)}(&text, ${args});`,
  ]);
  const begin = `${use(codegen, "panio_text_begin")}(&text, ${chars}, ${capacity});`;
  return ["panio_text_t text;", begin, ...appends];
}

/** Copies a text into static memory, where it survives an `await`. */
export function lowerTextInto(scope: FunctionScope, node: Node, target: TextTarget): void {
  const lines = format(scope, lowerParts(scope, node), target);
  scope.lines.push("{", ...lines, `if (text.cut) ${target.overflow} = true;`, "}");
}

/** Strings that are not static are formatted into a stack buffer around the call. */
export function lowerText(
  scope: FunctionScope,
  node: Node,
  sink: TextSink,
  capacity = STACK_TEXT_BYTES,
): Expr {
  const parts = lowerParts(scope, node);
  const [first] = parts;
  if (parts.length === 1 && first?.helper === "panio_text_flash") {
    return { code: sink.flash(first.args), type: VOID };
  }
  scope.lines.push(
    "{",
    `char chars[${capacity}];`,
    ...format(scope, parts, { chars: "chars", capacity: "sizeof chars" }),
    `${sink.ram("chars")};`,
    "}",
  );
  return { code: "", type: VOID };
}

export function lowerLog(
  scope: FunctionScope,
  node: CallExpression,
  [message = node]: readonly Node[],
): Expr {
  const constant = evaluate(scope.codegen.analysis, message);
  if (typeof constant === "string") {
    return { code: `PANIO_LOG_LIT(${stringLiteral(constant)})`, type: VOID };
  }
  return lowerText(scope, message, {
    flash: (chars) => `PANIO_LOG_FLASH(${chars})`,
    ram: (chars) => `panio_hal_uart_log(${chars})`,
  });
}
