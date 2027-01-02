import {
  type CallExpression,
  type ConditionalExpression,
  type Node,
  SyntaxKind,
  type TemplateExpression,
  isBinaryExpression,
  isCallExpression,
  isConditionalExpression,
  isObjectLiteralExpression,
  isPropertyAccessExpression,
  isSpreadElement,
  isTemplateExpression,
  isVoidExpression,
} from "tsrs/ast";

import { arraySource } from "../analysis/arrays.ts";
import { evaluate, isValidCodePoint } from "../analysis/constants.ts";
import { resolveRef } from "../analysis/refs.ts";
import {
  isBuiltText,
  isConcatenation,
  isGlobalStringCall,
  isJoin,
  isNumberFact,
  isText,
  runsFunction,
  stringFactoryMethod,
  textOperands,
} from "../analysis/texts.ts";
import { descendants, isComma, isOptionalChain, unwrap } from "../ast.ts";
import {
  BOOL,
  F32,
  STRING,
  U16,
  VOID,
  intOf,
  isFlagged,
  isManaged,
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
  Captured,
  Expr,
  FunctionScope,
  OptionalExpr,
  TextChoice,
  TextPart,
  TextSink,
  TextTarget,
  Codegen,
  TextList,
  TextValue,
  Constant,
  ScalarType,
} from "../types.ts";
import { lowerEffect } from "./assignments.ts";
import { lengthOf, readElement } from "./elements.ts";
import { lowerCondition, lowerExpression, lowerAs } from "./expressions.ts";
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
  chooseCode,
  coerce,
  constantExpr,
  fail,
  group,
  stringLiteral,
  temporary,
  ungroup,
  use,
  localName,
} from "./values.ts";

const MAX_DECIMALS = 6;

/** Bytes of the stack buffer for texts without a length of their own, including the NUL. */
const STACK_TEXT_BYTES = 64;

/** The largest stack buffer for a message of `log`, including the NUL. */
const LOG_BYTES = { avr: STACK_TEXT_BYTES, rp2: 256, esp32: 256 };

/** The longest text of each number; `panio_text_f32` prints up to `-FLT_MAX` (sign + 39 digits). */
const NUMBER_BYTES: Partial<Record<ScalarType["name"], number>> = {
  u32: 10,
  i32: 11,
  i33: 11,
  i64: 20,
};
const WHOLE_FLOAT_BYTES = 40;

/** Adds a string that knows whether it is in flash. */
const STRING_HELPER = "panio_text_string";

const SLICE_HELPER = "panio_text_slice";

export function flashPart(text: string): readonly TextValue[] {
  if (text === "") {
    return [];
  }
  const literal = `PANIO_STR(${stringLiteral(text)})`;
  const { length: bytes } = new TextEncoder().encode(text);
  const hasNul = text.includes("\0");
  const helper = hasNul ? "panio_text_flash_n" : "panio_text_flash";
  const args = hasNul ? `${literal}, ${bytes}u` : literal;
  return [{ kind: "value", helper, args, isConstant: true, bytes }];
}

function floatPart(code: string, decimals: number, isTrimmed: boolean): TextValue {
  const bytes = WHOLE_FLOAT_BYTES + (decimals === 0 ? 0 : 1 + decimals);
  const args = `${code}, ${decimals}, ${isTrimmed}`;
  return { kind: "value", helper: "panio_text_f32", args, bytes };
}

function radixBytes(name: ScalarType["name"], radix: number): number | undefined {
  if (radix === 10) {
    return NUMBER_BYTES[name];
  }
  if (name === "u32") {
    return Math.ceil(32 / Math.log2(radix));
  }
  if (name === "i32" || name === "i33") {
    return Math.ceil(32 / Math.log2(radix)) + 1;
  }
  return name === "i64" ? Math.ceil(64 / Math.log2(radix)) + 1 : undefined;
}

function numberPart(expr: Expr, radix = 10): TextValue {
  if (isScalar(expr.type, "f32")) {
    return floatPart(expr.code, 3, true);
  }
  const size = commonNumber([expr]);
  const bytes = radixBytes(size.name, radix);
  const value = cast(expr, size);
  const helper = radix === 10 ? `panio_text_${size.name}` : `panio_text_radix_${size.name}`;
  const args = radix === 10 ? value : `${value}, ${radix}u`;
  return {
    kind: "value",
    helper,
    args,
    ...(bytes !== undefined && { bytes }),
  };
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
    return { kind: "value", helper: "panio_text_flash", args, bytes: "symbol" };
  }
  if (isScalar(type, "bool")) {
    return { kind: "value", helper: "panio_text_bool", args: code, bytes: "false".length };
  }
  if (intOf(type) === undefined && !isScalar(type, "f32") && expr !== INVALID) {
    fail(scope, node, "only strings, numbers and booleans can be formatted");
  }
  return numberPart(expr);
}

/** The constant `digits` of `toFixed(digits)`, if the text helper supports it. */
function digitsOf(scope: FunctionScope, argument: Node | undefined): number | undefined {
  if (argument === undefined || isUndefined(scope, argument)) {
    return 0;
  }
  const digits = evaluate(scope.codegen.analysis, argument);
  const isValid =
    typeof digits === "number" && Number.isInteger(digits) && digits >= 0 && digits <= MAX_DECIMALS;
  return isValid ? digits : undefined;
}

function radixOf(scope: FunctionScope, node: CallExpression): number | undefined {
  const [argument] = node.arguments;
  if (argument === undefined || isUndefined(scope, argument)) {
    return 10;
  }
  const radix = evaluate(scope.codegen.analysis, argument);
  if (typeof radix === "number") {
    if (Number.isInteger(radix) && radix >= 2 && radix <= 36) {
      return radix;
    }
    scope.codegen.analysis.reporter.error(
      argument,
      "NUMBER_RANGE",
      "`toString` radix must be an integer in 2..36",
    );
    return undefined;
  }
  fail(scope, argument, "`toString` takes a constant integer radix in 2..36");
  return undefined;
}

/** A value for later. With a heap, a string that a device keeps is copied if it can change. */
function lateValue(scope: FunctionScope, node: Node, { changed }: LateEffects): Expr {
  const { text } = scope.codegen.analysis.project.facts;
  const value = lowerExpression(scope, node);
  const isKept = isScalar(value.type, "string") && isManaged(text) && changed.includes(node);
  return isKept ? { code: coerce(scope, node, value, text), type: text } : value;
}

/** A value that stays the same whatever runs before it is used. */
function storedValue(scope: FunctionScope, node: Node, late: LateEffects): Expr {
  const value = lateValue(scope, node, late);
  if (value === INVALID || value.constant !== undefined) {
    return value;
  }
  const type = valueType(value.type);
  const code = storeValue(scope, "part", { node, type, value: value.code });
  return { ...value, code };
}

/** Reads a value of a text, whose parts are used one by one or, if `late` is set, all at the end. */
function readPart(scope: FunctionScope, node: Node, late?: LateEffects): Expr {
  return late === undefined ? lowerExpression(scope, node) : storedValue(scope, node, late);
}

function intFixedPart(expr: Expr, digits: number): TextValue {
  if (digits === 0) {
    return numberPart(expr);
  }
  const size = commonNumber([expr]);
  const whole = NUMBER_BYTES[size.name];
  return {
    kind: "value",
    helper: `panio_text_${size.name}_fixed`,
    args: `${cast(expr, size)}, ${digits}u`,
    ...(whole !== undefined && { bytes: whole + 1 + digits }),
  };
}

function toFixedValue(scope: FunctionScope, node: CallExpression, value: Expr): TextValue {
  if (value === INVALID) {
    return floatPart(INVALID.code, 0, false);
  }
  const digits = digitsOf(scope, node.arguments[0]);
  if (digits === undefined || !isNumeric(value.type)) {
    fail(scope, node, `\`toFixed\` takes a constant number of digits in 0..${MAX_DECIMALS}`);
    return floatPart(INVALID.code, 0, false);
  }
  return intOf(value.type) !== undefined
    ? intFixedPart(value, digits)
    : floatPart(cast(value, F32), digits, false);
}

function numberToStringValue(scope: FunctionScope, node: CallExpression, value: Expr): TextValue {
  const radix = radixOf(scope, node);
  if (radix === undefined) {
    return numberPart(value);
  }
  if (radix !== 10 && isScalar(value.type, "f32")) {
    fail(scope, node, "`toString` with a non-10 radix is only supported on integers");
    return numberPart(value);
  }
  return numberPart(value, radix);
}

interface FormatTarget {
  readonly method: "toFixed" | "toString";
  readonly receiver: Node;
}

function formatTarget(node: CallExpression): FormatTarget | undefined {
  const { expression } = node;
  if (!isPropertyAccessExpression(expression) || isOptionalChain(expression)) {
    return undefined;
  }
  const { text } = expression.name;
  return text === "toFixed" || text === "toString"
    ? { method: text, receiver: expression.expression }
    : undefined;
}

function toStringPart(
  scope: FunctionScope,
  node: CallExpression,
  receiver: Node,
  late?: LateEffects,
): TextValue | undefined {
  const fact = scope.codegen.analysis.project.facts.ofNode.get(receiver);
  if (!isNumberFact(fact) && !isScalar(fact ?? VOID, "bool")) {
    return undefined;
  }
  const value = readPart(scope, receiver, late);
  if (value === INVALID || isScalar(value.type, "bool")) {
    return valuePart(scope, node, value);
  }
  return numberToStringValue(scope, node, value);
}

function formatPart(scope: FunctionScope, node: Node, late?: LateEffects): TextValue | undefined {
  if (!isCallExpression(node)) {
    return undefined;
  }
  const target = formatTarget(node);
  if (target === undefined) {
    return undefined;
  }
  return target.method === "toFixed"
    ? toFixedValue(scope, node, readPart(scope, target.receiver, late))
    : toStringPart(scope, node, target.receiver, late);
}

function lowerBoolToString(scope: FunctionScope, value: Expr): Expr {
  const yes = constantExpr(scope, "true");
  const no = constantExpr(scope, "false");
  return { code: `(${group(value.code)} ? ${yes.code} : ${no.code})`, type: yes.type };
}

function lowerNumberBuild(
  scope: FunctionScope,
  node: CallExpression,
  receiver: Node,
  format: (scope: FunctionScope, call: CallExpression, value: Expr) => TextValue,
): Expr {
  const value = lowerExpression(scope, receiver);
  return value === INVALID ? INVALID : buildText(scope, node, [format(scope, node, value)]);
}

function lowerToStringCall(
  scope: FunctionScope,
  node: CallExpression,
  receiver: Node,
): Expr | undefined {
  const fact = scope.codegen.analysis.project.facts.ofNode.get(receiver);
  if (isNumberFact(fact)) {
    return lowerNumberBuild(scope, node, receiver, numberToStringValue);
  }
  if (isScalar(fact ?? VOID, "bool")) {
    const value = lowerExpression(scope, receiver);
    return value === INVALID ? INVALID : lowerBoolToString(scope, value);
  }
  return isText(fact) ? lowerExpression(scope, receiver) : undefined;
}

const STRING_ARG_ERROR = "`String` only supports strings, numbers, booleans and `undefined`";

function isStaticNonText(analysis: Analysis, node: Node): boolean {
  const target = unwrap(node);
  const ref = resolveRef(analysis, target);
  return (
    (ref?.kind === "record" && isObjectLiteralExpression(target)) || arraySource(ref) !== undefined
  );
}

function toUint16Code(scope: FunctionScope, arg: Node, expr: Expr): string {
  if (expr === INVALID) {
    return "0u";
  }
  if (!isNumeric(expr.type)) {
    fail(scope, arg, "`String.fromCharCode` only accepts numbers");
    return "0u";
  }
  if (typeof expr.constant === "number") {
    const masked = Number.isFinite(expr.constant) ? Math.trunc(expr.constant) & 0xff_ff : 0;
    return `${masked}u`;
  }
  return isScalar(expr.type, "f32")
    ? `${use(scope.codegen, "panio_to_u16_f32")}(${expr.code})`
    : `(uint16_t)${group(expr.code)}`;
}

function lowerCharCodeUnit(
  scope: FunctionScope,
  arg: Node,
  storeTemp: boolean,
  late?: LateEffects,
): string | undefined {
  if (isSpreadElement(arg)) {
    fail(scope, arg, "spread arguments are not supported in `String.fromCharCode`");
    return undefined;
  }
  const expr = readPart(scope, arg, late);
  const unit = toUint16Code(scope, arg, expr);
  if (!storeTemp || expr.constant !== undefined) {
    return unit;
  }
  const tmp = temporary(scope, "code", U16);
  scope.lines.push(`${tmp} = ${unit};`);
  return tmp;
}

function fromCharCodeParts(
  scope: FunctionScope,
  node: CallExpression,
  late?: LateEffects,
): readonly TextPart[] {
  const args = [...node.arguments];
  if (args.length === 0) {
    return [];
  }
  const { setup, value: codes } = capture(scope, () =>
    args.map((arg) => lowerCharCodeUnit(scope, arg, args.length > 1, late)),
  );
  if (codes.includes(undefined)) {
    return [];
  }
  const part: TextValue =
    codes.length === 1
      ? {
          kind: "value",
          helper: "panio_text_codepoint",
          args: `(uint32_t)${codes[0] ?? "0u"}`,
          bytes: 3,
        }
      : {
          kind: "value",
          helper: "panio_text_char_codes",
          args: `(const uint16_t[]){${codes.join(", ")}}, ${codes.length}u`,
          bytes: codes.length * 3,
        };
  return [setup.length === 0 ? part : { ...part, setup }];
}

function constantCodePointValue(scope: FunctionScope, arg: Node, value: number): TextValue {
  if (!isValidCodePoint(value)) {
    scope.codegen.analysis.reporter.error(
      arg,
      "NUMBER_RANGE",
      "`String.fromCodePoint` code point must be an integer in 0..0x10FFFF",
    );
  }
  const code = isValidCodePoint(value) ? `UINT32_C(${value})` : "0xFFFDu";
  return { kind: "value", helper: "panio_text_codepoint", args: code, bytes: 4 };
}

function codePointTextValue(scope: FunctionScope, arg: Node, expr: Expr): TextValue {
  if (expr === INVALID) {
    return { kind: "value", helper: "panio_text_codepoint", args: "0u", bytes: 4 };
  }
  if (!isNumeric(expr.type)) {
    fail(scope, arg, "`String.fromCodePoint` only accepts numbers");
    return { kind: "value", helper: "panio_text_codepoint", args: "0u", bytes: 4 };
  }
  if (typeof expr.constant === "number") {
    return constantCodePointValue(scope, arg, expr.constant);
  }
  if (isScalar(expr.type, "f32")) {
    return { kind: "value", helper: "panio_text_codepoint_f32", args: expr.code, bytes: 4 };
  }
  const helper =
    isScalar(expr.type, "i33") || isScalar(expr.type, "i64")
      ? "panio_text_codepoint_i64"
      : "panio_text_codepoint";
  const args = helper === "panio_text_codepoint" ? `(uint32_t)${group(expr.code)}` : expr.code;
  return { kind: "value", helper, args, bytes: 4 };
}

function codePointPart(scope: FunctionScope, arg: Node, late?: LateEffects): TextPart | undefined {
  if (isSpreadElement(arg)) {
    fail(scope, arg, "spread arguments are not supported in `String.fromCodePoint`");
    return undefined;
  }
  const { setup, value } = capture(scope, () =>
    codePointTextValue(scope, arg, readPart(scope, arg, late)),
  );
  return setup.length === 0 ? value : { ...value, setup };
}

function fromCodePointParts(
  scope: FunctionScope,
  node: CallExpression,
  late?: LateEffects,
): readonly TextPart[] {
  return [...node.arguments]
    .map((arg) => codePointPart(scope, arg, late))
    .filter((part) => part !== undefined);
}

function stringFactoryParts(
  scope: FunctionScope,
  node: CallExpression,
  method: "fromCharCode" | "fromCodePoint",
  late?: LateEffects,
): readonly TextPart[] {
  return method === "fromCharCode"
    ? fromCharCodeParts(scope, node, late)
    : fromCodePointParts(scope, node, late);
}

export function lowerStringStaticCall(
  scope: FunctionScope,
  call: CallExpression,
  name: string,
): Expr | undefined {
  if (name !== "fromCharCode" && name !== "fromCodePoint") {
    return undefined;
  }
  if (call.arguments.length === 0) {
    return constantExpr(scope, "");
  }
  return buildText(scope, call, stringFactoryParts(scope, call, name));
}

function withSetup(parts: readonly TextPart[], setup: readonly string[]): readonly TextPart[] {
  if (setup.length === 0) {
    return parts;
  }
  const [first, ...rest] = parts;
  return first === undefined
    ? []
    : [{ ...first, setup: [...setup, ...(first.setup ?? [])] }, ...rest];
}

function lowerOptionalTextValue(
  scope: FunctionScope,
  node: Node,
  arg: Node,
  isPresent: string,
  value: Expr,
): Expr {
  const undef = constantExpr(scope, "undefined");
  if (isScalar(value.type, "bool")) {
    const boolCode = lowerBoolToString(scope, value).code;
    return { code: `(${isPresent} ? ${boolCode} : ${undef.code})`, type: undef.type };
  }
  if (isString(value.type) || isScalar(value.type, "symbol")) {
    const present = coerce(scope, arg, value, undef.type);
    return { code: `(${isPresent} ? ${present} : ${undef.code})`, type: undef.type };
  }
  return fail(scope, node, STRING_ARG_ERROR);
}

function optionalNumberChoice(
  scope: FunctionScope,
  node: Node,
  isPresent: string,
  value: Expr,
  late?: LateEffects,
): TextChoice {
  const undef = flashPart("undefined");
  if (late === undefined) {
    return {
      kind: "choice",
      condition: isPresent,
      whenTrue: [valuePart(scope, node, value)],
      whenFalse: undef,
    };
  }
  const has = temporary(scope, "has", BOOL);
  const val = temporary(scope, "part", valueType(value.type));
  scope.lines.push(`${has} = ${isPresent};`, `if (${has}) ${val} = ${value.code};`);
  return {
    kind: "choice",
    condition: has,
    whenTrue: [valuePart(scope, node, { code: val, type: value.type })],
    whenFalse: undef,
  };
}

function optionalTextPart(
  scope: FunctionScope,
  node: Node,
  arg: Node,
  isPresent: string,
  value: Expr,
  late?: LateEffects,
): readonly TextPart[] {
  const expr = lowerOptionalTextValue(scope, node, arg, isPresent, value);
  if (late === undefined || expr === INVALID) {
    return [valuePart(scope, node, expr)];
  }
  const code = storeValue(scope, "part", { node, type: valueType(expr.type), value: expr.code });
  return [valuePart(scope, node, { ...expr, code })];
}

function optionalStringParts(
  scope: FunctionScope,
  node: Node,
  arg: Node,
  { isPresent, value }: OptionalExpr,
  late?: LateEffects,
): readonly TextPart[] {
  if (value === INVALID) {
    return [valuePart(scope, node, INVALID)];
  }
  if (isPresent === "false") {
    return flashPart("undefined");
  }
  if (isPresent === undefined) {
    return presentStringParts(scope, node, value);
  }
  return isNumeric(value.type)
    ? [optionalNumberChoice(scope, node, isPresent, value, late)]
    : optionalTextPart(scope, node, arg, isPresent, value, late);
}

function presentStringParts(scope: FunctionScope, node: Node, value: Expr): readonly TextPart[] {
  if (value === INVALID) {
    return [valuePart(scope, node, INVALID)];
  }
  if (isString(value.type) || isScalar(value.type, "symbol") || isNumeric(value.type)) {
    return [valuePart(scope, node, value)];
  }
  if (isScalar(value.type, "bool")) {
    return [valuePart(scope, node, value)];
  }
  fail(scope, node, STRING_ARG_ERROR);
  return [];
}

function hoistParts(parts: readonly TextPart[]): {
  readonly setup: readonly string[];
  readonly clean: readonly TextPart[];
} {
  return {
    setup: parts.flatMap(({ setup }) => setup ?? []),
    clean: parts.map((part) => (part.setup?.length ? { ...part, setup: [] } : part)),
  };
}

function conditionalSetup(
  cond: string,
  whenTrue: readonly string[],
  whenFalse: readonly string[],
): readonly string[] {
  if (whenTrue.length === 0 && whenFalse.length === 0) {
    return [];
  }
  const rest = whenFalse.length > 0 ? ["} else {", ...whenFalse, "}"] : ["}"];
  return [`if (${cond}) {`, ...whenTrue, ...rest];
}

function conditionalStringParts(
  scope: FunctionScope,
  node: Node,
  target: ConditionalExpression,
  late?: LateEffects,
): readonly TextPart[] {
  const { setup, value: choice } = capture(scope, () => {
    const rawCond = lowerCondition(scope, target.condition);
    const whenTrue = stringArgParts(scope, node, target.whenTrue, late);
    const whenFalse = stringArgParts(scope, node, target.whenFalse, late);
    if (late === undefined) {
      const part: TextChoice = { kind: "choice", condition: rawCond, whenTrue, whenFalse };
      return part;
    }
    const cond = temporary(scope, "cond", BOOL);
    const t = hoistParts(whenTrue);
    const f = hoistParts(whenFalse);
    scope.lines.push(`${cond} = ${rawCond};`, ...conditionalSetup(cond, t.setup, f.setup));
    const part: TextChoice = {
      kind: "choice",
      condition: cond,
      whenTrue: t.clean,
      whenFalse: f.clean,
    };
    return part;
  });
  return [setup.length === 0 ? choice : { ...choice, setup }];
}

function presentArgParts(
  scope: FunctionScope,
  node: Node,
  arg: Node,
  late?: LateEffects,
): readonly TextPart[] {
  if (isBuiltText(scope.codegen.analysis, arg)) {
    return textParts(scope, arg, late);
  }
  if (isStaticNonText(scope.codegen.analysis, arg)) {
    fail(scope, node, STRING_ARG_ERROR);
    return [];
  }
  const { setup, value } = capture(scope, () =>
    presentStringParts(scope, node, readPart(scope, arg, late)),
  );
  return withSetup(value, setup);
}

function definedStringArgParts(
  scope: FunctionScope,
  node: Node,
  arg: Node,
  target: Node,
  late?: LateEffects,
): readonly TextPart[] {
  if (isConditionalExpression(target)) {
    return conditionalStringParts(scope, node, target, late);
  }
  if (!mayBeMissing(scope, arg)) {
    return presentArgParts(scope, node, arg, late);
  }
  const { setup, value } = capture(scope, () =>
    optionalStringParts(scope, node, arg, optionalValue(scope, arg), late),
  );
  return withSetup(value, setup);
}

function stringArgParts(
  scope: FunctionScope,
  node: Node,
  arg: Node,
  late?: LateEffects,
): readonly TextPart[] {
  const target = unwrap(arg);
  if (isUndefined(scope, target)) {
    return flashPart("undefined");
  }
  if (isVoidExpression(target)) {
    const { setup } = capture(scope, () => lowerEffect(scope, target.expression));
    return withSetup(flashPart("undefined"), setup);
  }
  if (isComma(target)) {
    const { setup } = capture(scope, () => lowerEffect(scope, target.left));
    return withSetup(stringArgParts(scope, node, target.right, late), setup);
  }
  return definedStringArgParts(scope, node, arg, target, late);
}

function stringConversionParts(
  scope: FunctionScope,
  node: CallExpression,
  late?: LateEffects,
): readonly TextPart[] {
  if (node.arguments.length === 0) {
    return [];
  }
  const [arg] = node.arguments;
  if (node.arguments.length > 1 || arg === undefined) {
    fail(scope, node, "`String` takes at most one argument");
    return [];
  }
  return stringArgParts(scope, node, arg, late);
}

function lowerStringPresent(scope: FunctionScope, call: CallExpression, value: Expr): Expr {
  if (value === INVALID) {
    return INVALID;
  }
  if (isString(value.type) || isScalar(value.type, "symbol")) {
    return value;
  }
  if (isScalar(value.type, "bool")) {
    return lowerBoolToString(scope, value);
  }
  if (isNumeric(value.type)) {
    return buildText(scope, call, [valuePart(scope, call, value)]);
  }
  return fail(scope, call, STRING_ARG_ERROR);
}

function lowerStringOptional(scope: FunctionScope, call: CallExpression, arg: Node): Expr {
  const { isPresent, value } = optionalValue(scope, arg);
  if (value === INVALID) {
    return INVALID;
  }
  if (isPresent === "false") {
    return constantExpr(scope, "undefined");
  }
  if (isPresent === undefined) {
    return lowerStringPresent(scope, call, value);
  }
  if (isNumeric(value.type)) {
    return buildText(scope, call, [optionalNumberChoice(scope, call, isPresent, value)]);
  }
  return lowerOptionalTextValue(scope, call, arg, isPresent, value);
}

function lowerStringBranch(
  scope: FunctionScope,
  call: CallExpression,
  side: Node,
): Captured<string | undefined> {
  const { text } = scope.codegen.analysis.project.facts;
  return capture(scope, () => {
    const lowered = lowerStringArg(scope, call, side);
    return lowered === INVALID ? undefined : coerce(scope, side, lowered, text);
  });
}

function lowerStringConditional(
  scope: FunctionScope,
  call: CallExpression,
  target: ConditionalExpression,
): Expr {
  const condition = lowerCondition(scope, target.condition);
  const whenTrue = lowerStringBranch(scope, call, target.whenTrue);
  const whenFalse = lowerStringBranch(scope, call, target.whenFalse);
  if (whenTrue.value === undefined || whenFalse.value === undefined) {
    return INVALID;
  }
  const { text } = scope.codegen.analysis.project.facts;
  const code = chooseCode(
    scope,
    text,
    condition,
    { setup: whenTrue.setup, value: whenTrue.value },
    { setup: whenFalse.setup, value: whenFalse.value },
  );
  return { code, type: text };
}

function lowerDefinedStringArg(
  scope: FunctionScope,
  call: CallExpression,
  arg: Node,
  target: Node,
): Expr {
  if (isConditionalExpression(target)) {
    return lowerStringConditional(scope, call, target);
  }
  if (mayBeMissing(scope, arg)) {
    return lowerStringOptional(scope, call, arg);
  }
  if (isStaticNonText(scope.codegen.analysis, arg)) {
    return fail(scope, call, STRING_ARG_ERROR);
  }
  return lowerStringPresent(scope, call, lowerExpression(scope, arg));
}

function lowerStringArg(scope: FunctionScope, call: CallExpression, arg: Node): Expr {
  const target = unwrap(arg);
  if (isUndefined(scope, target)) {
    return constantExpr(scope, "undefined");
  }
  if (isVoidExpression(target)) {
    lowerEffect(scope, target.expression);
    return constantExpr(scope, "undefined");
  }
  if (isComma(target)) {
    lowerEffect(scope, target.left);
    return lowerStringArg(scope, call, target.right);
  }
  return lowerDefinedStringArg(scope, call, arg, target);
}

export function lowerStringConversion(scope: FunctionScope, call: CallExpression): Expr {
  if (call.arguments.length === 0) {
    return constantExpr(scope, "");
  }
  const [arg] = call.arguments;
  if (call.arguments.length > 1 || arg === undefined) {
    return fail(scope, call, "`String` takes at most one argument");
  }
  return lowerStringArg(scope, call, arg);
}

export function lowerFormatCall(scope: FunctionScope, node: CallExpression): Expr | undefined {
  const target = formatTarget(node);
  if (target === undefined) {
    return undefined;
  }
  if (target.method === "toString") {
    return lowerToStringCall(scope, node, target.receiver);
  }
  const fact = scope.codegen.analysis.project.facts.ofNode.get(target.receiver);
  return isNumberFact(fact)
    ? lowerNumberBuild(scope, node, target.receiver, toFixedValue)
    : undefined;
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
    () => formatPart(scope, node, late) ?? valuePart(scope, node, readPart(scope, node, late)),
  );
  return setup.length === 0 ? value : { ...value, setup };
}

function separatorCode(scope: FunctionScope, node: Node): string {
  const { text } = scope.codegen.analysis.project.facts;
  if (!mayBeMissing(scope, node)) {
    return lowerAs(scope, node, text);
  }
  const { value, isPresent } = optionalValue(scope, node);
  if (isPresent === "false") {
    return constantExpr(scope, ",").code;
  }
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
  if (typeof constant === "string") {
    return flashPart(constant);
  }
  const expr = constantExpr(scope, constant, node);
  return [{ ...valuePart(scope, node, expr), isConstant: true }];
}

function callTextParts(
  scope: FunctionScope,
  target: CallExpression,
  late?: LateEffects,
): readonly TextPart[] | undefined {
  const { analysis } = scope.codegen;
  if (isJoin(analysis, target)) {
    return [joinPart(scope, target, late)];
  }
  const factory = stringFactoryMethod(analysis, target);
  if (factory !== undefined) {
    return stringFactoryParts(scope, target, factory, late);
  }
  return isGlobalStringCall(analysis, target)
    ? stringConversionParts(scope, target, late)
    : undefined;
}

export function textParts(
  scope: FunctionScope,
  node: Node,
  late?: LateEffects,
): readonly TextPart[] {
  const target = unwrap(node);
  const constant = evaluate(scope.codegen.analysis, target);
  if (constant !== undefined) {
    return constantParts(scope, node, constant);
  }
  if (isTemplateExpression(target)) {
    return templateParts(scope, target, late);
  }
  if (isBinaryExpression(target) && isConcatenation(scope.codegen.analysis, target)) {
    return [target.left, target.right].flatMap((side) => textParts(scope, side, late));
  }
  const called = isCallExpression(target) ? callTextParts(scope, target, late) : undefined;
  return (
    called ?? [
      isUnchecked(scope, node) ? missingPart(scope, target) : devicePart(scope, target, late),
    ]
  );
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

function choiceLines(
  codegen: Codegen,
  { condition, whenTrue, whenFalse }: TextChoice,
): readonly string[] {
  return [
    `if (${ungroup(condition)}) {`,
    ...formatText(codegen, whenTrue),
    "} else {",
    ...formatText(codegen, whenFalse),
    "}",
  ];
}

/** Adds a part to the text that is being formatted. */
export function appendPart(codegen: Codegen, part: TextPart): readonly string[] {
  const append = ({ helper, args }: TextValue): readonly string[] => [
    `${use(codegen, helper)}(&text, ${args});`,
  ];
  let lines: readonly string[];
  if (part.kind === "list") {
    lines = listLines(part, append);
  } else if (part.kind === "choice") {
    lines = choiceLines(codegen, part);
  } else {
    lines = append(part);
  }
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

/** Stores a string on the heap, which is as long as it has to be, once `begin` has set it up. */
function finishText(
  { codegen, lines }: FunctionScope,
  begin: string,
  parts: readonly TextPart[],
  place: string,
): void {
  const finish = `${use(codegen, "panio_text_finish")}(&text)`;
  lines.push(
    "{",
    "panio_text_t text;",
    begin,
    ...formatText(codegen, parts),
    `${moveValue(codegen, place, TEXT, finish)};`,
    "}",
  );
}

export function buildText(scope: FunctionScope, node: Node, parts: readonly TextPart[]): Expr {
  const { codegen } = scope;
  const made = defineOwned(scope, "statement", { name: "text", type: TEXT, isCounted: true });
  const begin = `${use(codegen, "panio_text_build")}(&text, ${heapPlace(codegen, node)});`;
  finishText(scope, begin, parts, made);
  return { code: made, type: TEXT };
}

/** Adds to the string in a variable, which the parts do not read. */
export function resumeText(
  scope: FunctionScope,
  node: Node,
  parts: readonly TextPart[],
  variable: string,
): void {
  const { codegen } = scope;
  const args = `&text, &${variable}, ${heapPlace(codegen, node)}`;
  finishText(scope, `${use(codegen, "panio_text_resume")}(${args});`, parts, variable);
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

/** Evaluates everything before the first piece of the text goes out. */
export function storedParts(scope: FunctionScope, node: Node): readonly TextPart[] {
  const operands = textOperands(scope.codegen.analysis, node);
  const parts = textParts(scope, node, lateEffects(scope, operands));
  scope.lines.push(...parts.flatMap(({ setup }) => setup ?? []));
  return parts.map((part) => ({ ...part, setup: [] }));
}

const PLAIN_READS = new Set([
  SyntaxKind.Identifier,
  SyntaxKind.PropertyAccessExpression,
  SyntaxKind.ElementAccessExpression,
  SyntaxKind.NumericLiteral,
]);

/**
 * Whether a part could log something itself, or need the heap that the message grows on, which takes
 * a program that keeps strings.
 */
function runsCode({ analysis }: Codegen, operand: Node): boolean {
  return isManaged(analysis.project.facts.text)
    ? ![operand, ...descendants(operand)].every(({ kind }) => PLAIN_READS.has(kind))
    : runsFunction(analysis, operand);
}

/**
 * A long message goes out in pieces, or grows on the heap, while it is formatted. So everything in it
 * that runs code comes first.
 */
function messageParts(scope: FunctionScope, message: Node): readonly TextPart[] {
  const { codegen } = scope;
  const operands = textOperands(codegen.analysis, message);
  const isWhole = operands.includes(unwrap(message));
  return !isWhole && operands.some((operand) => runsCode(codegen, operand))
    ? storedParts(scope, message)
    : lowerParts(scope, message);
}

/** The room for a message, and whether that can be too small. */
interface LogBuffer {
  readonly size: number;
  readonly canFill: boolean;
}

function partsBytes(codegen: Codegen, parts: readonly TextPart[], most: number): number {
  let bytes = 0;
  for (const part of parts) {
    if (part.kind === "choice") {
      bytes += Math.max(
        partsBytes(codegen, part.whenTrue, most),
        partsBytes(codegen, part.whenFalse, most),
      );
    } else {
      const size = part.kind === "value" ? part.bytes : undefined;
      bytes += size === "symbol" ? codegen.symbolBytes : (size ?? most);
    }
  }
  return bytes;
}

function logBuffer({ codegen }: FunctionScope, parts: readonly TextPart[]): LogBuffer {
  const most = LOG_BYTES[codegen.analysis.project.board.hal];
  const bytes = 1 + partsBytes(codegen, parts, most);
  return { size: Math.min(bytes, most), canFill: bytes > most };
}

/** The HAL ends the line after each call, so a message goes out as a whole. */
function logBuilt(scope: FunctionScope, parts: readonly TextPart[]): void {
  const { codegen, lines } = scope;
  const { size, canFill } = logBuffer(scope, parts);
  const end = canFill ? `${use(codegen, "panio_text_log")}(&text);` : `${LOG.ram("chars")};`;
  lines.push(
    "{",
    `char chars[${size}];`,
    "panio_text_t text;",
    `${use(codegen, "panio_text_begin")}(&text, chars, sizeof chars);`,
    ...(canFill ? ["text.logs = true;"] : []),
    ...formatText(codegen, parts),
    end,
    "}",
  );
}

/** A string that is there already goes out as it is. */
function logValue(scope: FunctionScope, part: TextValue): Expr {
  if (part.helper === "panio_text_flash") {
    return printWhole(scope, part, LOG);
  }
  if (part.helper === STRING_HELPER) {
    scope.lines.push(...(part.setup ?? []));
    return { code: `${use(scope.codegen, "panio_string_log")}(${part.args})`, type: VOID };
  }
  logBuilt(scope, [part]);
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
  const parts = messageParts(scope, message);
  const [first, ...others] = parts;
  if (first?.kind === "value" && others.length === 0) {
    return logValue(scope, first);
  }
  logBuilt(scope, parts);
  return { code: "", type: VOID };
}
