import {
  type CallExpression,
  type Node,
  type TemplateExpression,
  isBinaryExpression,
  isCallExpression,
  isPropertyAccessExpression,
  isTemplateExpression,
} from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { isConcatenation, isJoin } from "../analysis/texts.ts";
import { unwrap } from "../ast.ts";
import {
  F32,
  STRING,
  VOID,
  intOf,
  isFlagged,
  isMaybe,
  isNumeric,
  isScalar,
  isSlice,
  isString,
  TEXT,
  declare,
  valueType,
} from "../ctypes.ts";
import type {
  Analysis,
  Expr,
  FunctionScope,
  TextPart,
  TextSink,
  TextTarget,
  Codegen,
  TextList,
  TextValue,
  Constant,
} from "../types.ts";
import { lengthOf, readElement } from "./elements.ts";
import { lowerExpression, lowerAs } from "./expressions.ts";
import { appendArray, heapPlace } from "./items.ts";
import { defineOwned, moveValue, storeValue } from "./managed.ts";
import { methodCall, type MethodCall } from "./methods.ts";
import { commonNumber } from "./numbers.ts";
import { failMissing, mayBeMissing, optionalValue } from "./optionals.ts";
import { type LateEffects, lateEffects } from "./order.ts";
import { defineNew } from "./pointers.ts";
import { isUndefined } from "./presence.ts";
import {
  INVALID,
  borrowedText,
  capture,
  cast,
  coerce,
  constantExpr,
  fail,
  stringLiteral,
  use,
  localName,
} from "./values.ts";

const MAX_DECIMALS = 6;

/** Bytes of the stack buffer for texts without a length of their own, including the NUL. */
const STACK_TEXT_BYTES = 64;

/** Adds a string that knows whether it is in flash. */
const STRING_HELPER = "panio_text_string";

const SLICE_HELPER = "panio_text_slice";

export function flashPart(text: string): readonly TextValue[] {
  const args = `PANIO_STR(${stringLiteral(text)})`;
  return text === "" ? [] : [{ kind: "value", helper: "panio_text_flash", args, isConstant: true }];
}

function numberPart(expr: Expr): TextValue {
  if (isScalar(expr.type, "f32")) {
    return { kind: "value", helper: "panio_text_f32", args: `${expr.code}, 3, true` };
  }
  const size = commonNumber([expr]);
  return { kind: "value", helper: `panio_text_${size.name}`, args: cast(expr, size) };
}

/** Where strings do not say where they are, all of them can be read like flash. */
function stringPart({ codegen }: FunctionScope, { type, code }: Expr): TextValue {
  if (isFlagged(type)) {
    return { kind: "value", helper: STRING_HELPER, args: code };
  }
  if (isSlice(type)) {
    return { kind: "value", helper: SLICE_HELPER, args: code };
  }
  return isFlagged(codegen.analysis.project.facts.text)
    ? { kind: "value", helper: STRING_HELPER, args: borrowedText(codegen, code) }
    : { kind: "value", helper: "panio_text_flash", args: code };
}

export function valuePart(scope: FunctionScope, node: Node, expr: Expr): TextValue {
  const { type, code } = expr;
  if (isString(type)) {
    return stringPart(scope, expr);
  }
  if (isScalar(type, "symbol")) {
    const args = coerce(scope, node, expr, STRING);
    return { kind: "value", helper: "panio_text_flash", args };
  }
  if (isScalar(type, "bool")) {
    return { kind: "value", helper: "panio_text_bool", args: code };
  }
  if (intOf(type) === undefined && !isScalar(type, "f32") && expr !== INVALID) {
    fail(scope, node, "only strings, numbers and booleans can be formatted");
  }
  return numberPart(expr);
}

/** The constant `digits` of `toFixed(digits)`, if the text helper supports it. */
function digitsOf(scope: FunctionScope, argument: Node | undefined): number | undefined {
  const digits = argument === undefined ? 0 : evaluate(scope.codegen.analysis, argument);
  const isValid = typeof digits === "number" && digits >= 0 && digits <= MAX_DECIMALS;
  return isValid ? digits : undefined;
}

/** A value that stays the same whatever runs before it is used. */
function storedValue(scope: FunctionScope, node: Node): Expr {
  const value = lowerExpression(scope, node);
  if (value === INVALID || value.constant !== undefined) {
    return value;
  }
  const type = valueType(value.type);
  const code = storeValue(scope, "part", { node, type, value: value.code });
  return { ...value, code };
}

/** Reads a value of a text, whose parts are used one by one or, if `late` is set, all at the end. */
function readPart(scope: FunctionScope, node: Node, late?: LateEffects): Expr {
  return late === undefined ? lowerExpression(scope, node) : storedValue(scope, node);
}

function toFixedPart(scope: FunctionScope, node: Node, late?: LateEffects): TextValue | undefined {
  if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression)) {
    return undefined;
  }
  const { name, expression } = node.expression;
  if (name.text !== "toFixed") {
    return undefined;
  }
  const digits = digitsOf(scope, node.arguments[0]);
  const value = readPart(scope, expression, late);
  if (digits === undefined || !isNumeric(value.type)) {
    fail(scope, node, `\`toFixed\` takes a constant number of digits in 0..${MAX_DECIMALS}`);
  }
  return {
    kind: "value",
    helper: "panio_text_f32",
    args: `${cast(value, F32)}, ${digits ?? 0}, false`,
  };
}

/** JavaScript would print `undefined` where the device has no text for it. */
function isUnchecked(scope: FunctionScope, node: Node): boolean {
  const { ofNode } = scope.codegen.analysis.project.facts;
  return isMaybe(ofNode.get(node));
}

function templateParts(
  scope: FunctionScope,
  node: TemplateExpression,
  late?: LateEffects,
): readonly TextPart[] {
  const spans = node.templateSpans.flatMap(({ expression, literal }) => [
    ...textParts(scope, expression, late),
    ...flashPart(literal.text),
  ]);
  return [...flashPart(node.head.text), ...spans];
}

function missingPart(scope: FunctionScope, node: Node): TextValue {
  return valuePart(scope, node, failMissing(scope, node));
}

/** A value that the device computes, and the lines it needs. */
function devicePart(scope: FunctionScope, node: Node, late?: LateEffects): TextPart {
  const { setup, value } = capture(
    scope,
    () => toFixedPart(scope, node, late) ?? valuePart(scope, node, readPart(scope, node, late)),
  );
  return setup.length === 0 ? value : { ...value, setup };
}

function separatorCode(scope: FunctionScope, node: Node): string {
  const { text } = scope.codegen.analysis.project.facts;
  if (!mayBeMissing(scope, node)) {
    return lowerAs(scope, node, text);
  }
  const { value, isPresent } = optionalValue(scope, node);
  const code = coerce(scope, node, value, text);
  return isPresent === undefined
    ? code
    : `(${isPresent} ? ${code} : ${constantExpr(scope, ",").code})`;
}

/** What goes between the elements; its code runs once, before the first one is read. */
function separatorPart(
  scope: FunctionScope,
  node: Node | undefined,
): Pick<TextList, "separator" | "setup"> {
  if (node === undefined || isUndefined(scope, node)) {
    return { separator: flashPart(",")[0] };
  }
  const constant = evaluate(scope.codegen.analysis, node);
  if (typeof constant === "string") {
    return { separator: flashPart(constant)[0] };
  }
  const { setup, value } = capture(scope, () => {
    const { text } = scope.codegen.analysis.project.facts;
    const separator = storeValue(scope, "separator", {
      node,
      type: text,
      value: separatorCode(scope, node),
    });
    return valuePart(scope, node, { code: separator, type: text });
  });
  return { separator: value, setup };
}

/** The elements of `xs.join(separator)`. */
export function listPart(scope: FunctionScope, { call, array }: MethodCall): TextList {
  const index = localName(scope, "index");
  const separator = separatorPart(scope, call.arguments[0]);
  const element = valuePart(scope, call, readElement(scope, array, index));
  return { kind: "list", index, count: lengthOf(array), element, ...separator };
}

/** The elements as they are now, for a text that is used after something can change them. */
function copyList(scope: FunctionScope, method: MethodCall): MethodCall {
  const { heap, reporter } = scope.codegen.analysis;
  const { call, array } = method;
  if (heap === undefined) {
    const message =
      "a later part of this text can change the array that is joined here; store that part in a `const` first";
    reporter.error(call, "EVALUATION_ORDER", message);
    return method;
  }
  const copy = defineNew(scope, call, array);
  appendArray(scope, call, copy, array);
  return { ...method, array: copy };
}

function joinPart(scope: FunctionScope, node: CallExpression, late?: LateEffects): TextPart {
  const isChanged = late?.changed.includes(node) === true;
  const { setup, value } = capture(scope, () => {
    const method = methodCall(scope, node);
    return method && listPart(scope, isChanged ? copyList(scope, method) : method);
  });
  return value === undefined
    ? { kind: "value", helper: "panio_text_flash", args: INVALID.code }
    : { ...value, setup: [...setup, ...(value.setup ?? [])] };
}

function constantParts(scope: FunctionScope, node: Node, constant: Constant): readonly TextValue[] {
  return typeof constant === "string"
    ? flashPart(constant)
    : [{ ...valuePart(scope, node, constantExpr(scope, constant)), isConstant: true }];
}

export function textParts(
  scope: FunctionScope,
  node: Node,
  late?: LateEffects,
): readonly TextPart[] {
  const target = unwrap(node);
  const constant = evaluate(scope.codegen.analysis, target);
  if (constant !== undefined) {
    return constantParts(scope, target, constant);
  }
  if (isTemplateExpression(target)) {
    return templateParts(scope, target, late);
  }
  if (isBinaryExpression(target) && isConcatenation(scope.codegen.analysis, target)) {
    return [target.left, target.right].flatMap((side) => textParts(scope, side, late));
  }
  if (isCallExpression(target) && isJoin(scope.codegen.analysis, target)) {
    return [joinPart(scope, target, late)];
  }
  return [isUnchecked(scope, node) ? missingPart(scope, target) : devicePart(scope, target, late)];
}

/**
 * The parts of a text. Lines that the first value needs run before the text begins, where they can
 * `await`; the others run between the values, in the order of JavaScript.
 */
export function lowerParts(scope: FunctionScope, node: Node): readonly TextPart[] {
  const parts = textParts(scope, node);
  const first = parts.find(({ isConstant }) => isConstant !== true);
  scope.lines.push(...(first?.setup ?? []));
  return parts.map((part) => (part === first ? { ...part, setup: [] } : part));
}

/** Runs `add` for every element, and for the separator in front of all but the first. */
function listLines(
  { index, count, separator, element }: TextList,
  add: (part: TextValue) => readonly string[],
): readonly string[] {
  const between = separator ? [`if (${index} > 0) {`, ...add(separator), "}"] : [];
  return [
    `for (uint16_t ${index} = 0; ${index} < ${count}; ${index}++) {`,
    ...between,
    ...add(element),
    "}",
  ];
}

/** Adds a part to the text that is being formatted. */
export function appendPart(codegen: Codegen, part: TextPart): readonly string[] {
  const append = ({ helper, args }: TextValue): readonly string[] => [
    `${use(codegen, helper)}(&text, ${args});`,
  ];
  const lines = part.kind === "list" ? listLines(part, append) : append(part);
  return [...(part.setup ?? []), ...lines];
}

export function formatText(codegen: Codegen, parts: readonly TextPart[]): readonly string[] {
  return parts.flatMap((part) => appendPart(codegen, part));
}

/** Adds a text behind a label to the one that is being formatted, and runs `end` to finish it. */
export function labeledText(
  codegen: Codegen,
  label: string,
  parts: readonly TextPart[],
  end: string,
): readonly string[] {
  return [
    `${use(codegen, "panio_text_flash")}(&text, ${stringLiteral(label)});`,
    "{",
    "const uint16_t start = text.len;",
    ...formatText(codegen, parts),
    end,
    "}",
  ];
}

function format(
  { codegen }: FunctionScope,
  parts: readonly TextPart[],
  { chars, capacity }: Omit<TextTarget, "overflow">,
): readonly string[] {
  const begin = `${use(codegen, "panio_text_begin")}(&text, ${chars}, ${capacity});`;
  return ["panio_text_t text;", begin, ...formatText(codegen, parts)];
}

/** Builds a string on the heap, which is as long as it has to be. */
export function buildText(scope: FunctionScope, node: Node, parts: readonly TextPart[]): Expr {
  const { codegen } = scope;
  const made = defineOwned(scope, "statement", { name: "text", type: TEXT, isCounted: true });
  const finish = `${use(codegen, "panio_text_finish")}(&text)`;
  scope.lines.push(
    "{",
    "panio_text_t text;",
    `${use(codegen, "panio_text_build")}(&text, ${heapPlace(codegen, node)});`,
    ...parts.flatMap((part) => appendPart(codegen, part)),
    `${moveValue(codegen, made, TEXT, finish)};`,
    "}",
  );
  return { code: made, type: TEXT };
}

/** A template, or strings that are added up, for a place that keeps the result. */
export function lowerBuilt(scope: FunctionScope, node: Node): Expr {
  return buildText(scope, node, lowerParts(scope, node));
}

/** Copies a text into static memory, where it survives an `await`. */
export function lowerTextInto(scope: FunctionScope, node: Node, target: TextTarget): void {
  formatInto(scope, lowerParts(scope, node), target);
}

export function formatInto(
  scope: FunctionScope,
  parts: readonly TextPart[],
  target: TextTarget,
): void {
  const { length, overflow } = target;
  const lines = format(scope, parts, target);
  const end = length === undefined ? [] : [`${length} = text.len;`];
  scope.lines.push("{", ...lines, `if (text.cut) ${overflow} = true;`, ...end, "}");
}

/** Strings that are not static are formatted into a stack buffer around the call. */
export function lowerText(
  scope: FunctionScope,
  node: Node,
  sink: TextSink,
  capacity = STACK_TEXT_BYTES,
): Expr {
  return printParts(scope, lowerParts(scope, node), sink, capacity);
}

const WHOLE_HELPERS: ReadonlySet<string> = new Set(["panio_text_flash", STRING_HELPER]);

/** A string that is there already needs no buffer. */
function printWhole(
  { codegen, lines: before }: FunctionScope,
  { helper, args: string, setup = [] }: TextValue,
  sink: TextSink,
): Expr {
  before.push(...setup);
  if (helper !== STRING_HELPER) {
    return { code: sink.flash(string), type: VOID };
  }
  const isInRam = `${use(codegen, "panio_string_in_ram")}(text.flags)`;
  const lines = [
    `const ${declare(TEXT, "text")} = ${string};`,
    `if (${isInRam}) { ${sink.ram("text.chars")}; } else { ${sink.flash("text.chars")}; }`,
  ];
  return { code: `{ ${lines.join(" ")} }`, type: VOID };
}

export function printParts(
  scope: FunctionScope,
  parts: readonly TextPart[],
  sink: TextSink,
  capacity: number,
): Expr {
  const [first, ...others] = parts;
  if (first?.kind === "value" && others.length === 0 && WHOLE_HELPERS.has(first.helper)) {
    return printWhole(scope, first, sink);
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

const LOG: TextSink = {
  flash: (chars) => `PANIO_LOG_FLASH(${chars})`,
  ram: (chars) => `panio_hal_uart_log(${chars})`,
};

/** What a text is made of, in the order in which it runs. */
function operandsOf(analysis: Analysis, node: Node): readonly Node[] {
  const target = unwrap(node);
  if (evaluate(analysis, target) !== undefined) {
    return [];
  }
  if (isTemplateExpression(target)) {
    return target.templateSpans.flatMap(({ expression }) => operandsOf(analysis, expression));
  }
  return isBinaryExpression(target) && isConcatenation(analysis, target)
    ? [target.left, target.right].flatMap((side) => operandsOf(analysis, side))
    : [target];
}

function isLong(part: TextPart): boolean {
  return part.kind === "list" || part.helper === STRING_HELPER;
}

/** Evaluates everything before the first piece of the text goes out. */
export function storedParts(
  scope: FunctionScope,
  node: Node,
  late = lateEffects(scope, operandsOf(scope.codegen.analysis, node)),
): readonly TextPart[] {
  const parts = textParts(scope, node, late);
  scope.lines.push(...parts.flatMap(({ setup }) => setup ?? []));
  return parts.map((part) => ({ ...part, setup: [] }));
}

/** What would show if the parts of a text that goes out in pieces ran between those. */
function lateParts(scope: FunctionScope, node: Node): LateEffects | undefined {
  const { analysis } = scope.codegen;
  const { ofNode } = analysis.project.facts;
  const operands = operandsOf(analysis, node);
  const isInPieces = operands.some((operand) => {
    const fact = ofNode.get(operand);
    return isJoin(analysis, operand) || (fact !== undefined && isFlagged(fact));
  });
  const late = isInPieces ? lateEffects(scope, operands) : undefined;
  return late?.isVisible === true ? late : undefined;
}

function logShort(scope: FunctionScope, parts: readonly TextPart[]): void {
  if (parts.length > 0) {
    const { code } = printParts(scope, parts, LOG, STACK_TEXT_BYTES);
    scope.lines.push(...(code === "" ? [] : [`${code};`]));
  }
}

function logLong(scope: FunctionScope, part: TextPart): void {
  const { codegen, lines } = scope;
  lines.push(...(part.setup ?? []));
  if (part.kind === "value") {
    lines.push(`${use(codegen, "panio_string_log")}(${part.args});`);
    return;
  }
  const add = (item: TextValue): readonly string[] =>
    capture(scope, () => logParts(scope, [item])).setup;
  lines.push(...listLines(part, add));
}

/** Logs what can be longer than the buffer in pieces, and everything between that at once. */
function logParts(scope: FunctionScope, parts: readonly TextPart[]): void {
  const start = parts.findIndex(isLong);
  const end = start === -1 ? parts.length : start;
  logShort(scope, parts.slice(0, end));
  const long = parts[end];
  if (long !== undefined) {
    logLong(scope, long);
    logParts(scope, parts.slice(end + 1));
  }
}

function onlySlice([part, ...others]: readonly TextPart[]): string | undefined {
  const isSliceOnly = others.length === 0 && part?.kind === "value" && part.helper === SLICE_HELPER;
  return isSliceOnly ? part.args : undefined;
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
  const late = lateParts(scope, message);
  const parts = late ? storedParts(scope, message, late) : lowerParts(scope, message);
  const slice = onlySlice(parts);
  if (slice !== undefined) {
    return { code: `${use(scope.codegen, "panio_slice_log")}(${slice})`, type: VOID };
  }
  if (parts.some(isLong)) {
    logParts(scope, parts);
    return { code: "", type: VOID };
  }
  return printParts(scope, parts, LOG, STACK_TEXT_BYTES);
}
