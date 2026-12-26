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
import { F32, STRING, VOID, intOf, isNumeric, isScalar } from "../ctypes.ts";
import type { Expr, FunctionScope, TextPart, TextSink, TextTarget } from "../types.ts";
import { lowerExpression } from "./expressions.ts";
import { commonNumber } from "./numbers.ts";
import { failMissing, isOptional } from "./optionals.ts";
import { INVALID, cast, coerce, fail, stringLiteral, use } from "./values.ts";

const MAX_DECIMALS = 6;

/** Bytes of the stack buffer for texts without a length of their own, including the NUL. */
const STACK_TEXT_BYTES = 64;

function flashPart(text: string): readonly TextPart[] {
  const args = `PANIO_STR(${stringLiteral(text)})`;
  return text === "" ? [] : [{ helper: "panio_text_flash", args }];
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
  return isOptional(ofNode.get(node));
}

function templateParts(scope: FunctionScope, node: TemplateExpression): readonly TextPart[] {
  const spans = node.templateSpans.flatMap(({ expression, literal }) => [
    ...textParts(scope, expression),
    ...flashPart(literal.text),
  ]);
  return [...flashPart(node.head.text), ...spans];
}

function textParts(scope: FunctionScope, node: Node): readonly TextPart[] {
  const target = unwrap(node);
  const constant = evaluate(scope.codegen.analysis, target);
  if (typeof constant === "string") {
    return flashPart(constant);
  }
  if (isTemplateExpression(target)) {
    return templateParts(scope, target);
  }
  if (isBinaryExpression(target) && isTextual(scope, target)) {
    return [target.left, target.right].flatMap((side) => textParts(scope, side));
  }
  if (isUnchecked(scope, node)) {
    return [valuePart(scope, target, failMissing(scope, target))];
  }
  return [toFixedPart(scope, target) ?? valuePart(scope, target, lowerExpression(scope, target))];
}

function format(
  { codegen }: FunctionScope,
  parts: readonly TextPart[],
  { chars, capacity }: Omit<TextTarget, "overflow">,
): readonly string[] {
  const appends = parts.map(({ helper, args }) => `${use(codegen, helper)}(&text, ${args});`);
  const begin = `${use(codegen, "panio_text_begin")}(&text, ${chars}, ${capacity});`;
  return ["panio_text_t text;", begin, ...appends];
}

/** Copies a text into static memory, where it survives an `await`. */
export function lowerTextInto(scope: FunctionScope, node: Node, target: TextTarget): void {
  const lines = format(scope, textParts(scope, node), target);
  scope.lines.push("{", ...lines, `if (text.cut) ${target.overflow} = true;`, "}");
}

/** Strings that are not static are formatted into a stack buffer around the call. */
export function lowerText(
  scope: FunctionScope,
  node: Node,
  sink: TextSink,
  capacity = STACK_TEXT_BYTES,
): Expr {
  const parts = textParts(scope, node);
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
