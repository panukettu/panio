import type { Node } from "tsrs/ast";

import { isFloatConstant } from "../analysis/constants.ts";
import { wholeMs } from "../analysis/program.ts";
import {
  BOOL,
  DURATION,
  F32,
  I32,
  I33,
  I64,
  U32,
  SYMBOL,
  VOID,
  cIdentifier,
  claimName,
  declare,
  intOf,
  intRange,
  isFlagged,
  isSlice,
  isNumeric,
  isOptional,
  isScalar,
  optionalPlace,
  spell,
  valueType,
  emptyArray,
  headerElement,
  isManaged,
  TEXT,
  isString,
} from "../ctypes.ts";
import type {
  CType,
  Captured,
  Codegen,
  Constant,
  Expr,
  FunctionScope,
  IntName,
  ScalarType,
  StructType,
  Variant,
} from "../types.ts";
import { heapPlace } from "./items.ts";
import { ownValue } from "./managed.ts";
import { matchTypes } from "./sizes.ts";
import { convertStruct, fieldList, tagCode } from "./unions.ts";

/** Stands in for code that could not be generated; an error has been reported. */
export const INVALID: Expr = { code: "0", type: VOID };

export function fail(scope: FunctionScope, node: Node, message: string): Expr {
  scope.codegen.analysis.reporter.error(node, "UNSUPPORTED", message);
  return INVALID;
}

/** Requests a driver function or buffer, which is only emitted on demand, and returns its name. */
export function use(codegen: Codegen, snippet: string): string {
  codegen.snippets.add(snippet);
  return snippet;
}

export function symbolName(codegen: Codegen, literal: string): string {
  const known = codegen.symbols.get(literal);
  if (known !== undefined) {
    return known;
  }
  const taken = new Set(codegen.symbols.values());
  const base = `PANIO_SYM_${cIdentifier(literal)}`;
  const name = claimName(taken, base);
  codegen.symbols.set(literal, name);
  return name;
}

function escapeByte(byte: number): string {
  const char = String.fromCodePoint(byte);
  if (char === '"' || char === "\\" || char === "?") {
    return `\\${char}`;
  }
  const isPrintable = byte >= 0x20 && byte < 0x7f;
  return isPrintable ? char : `\\${byte.toString(8).padStart(3, "0")}`;
}

/** Escapes are octal because C reads any number of digits after `\x`. */
export function stringLiteral(text: string): string {
  return `"${[...new TextEncoder().encode(text)].map(escapeByte).join("")}"`;
}

export function intLiteral(value: number, name: IntName): string {
  if (name === "u32") {
    return `UINT32_C(${value >>> 0})`;
  }
  if (name === "i33" || name === "i64") {
    return `INT64_C(${value})`;
  }
  if (value === -0x80_00_00_00) {
    return "INT32_MIN";
  }
  return value < 0 ? `(${value})` : String(value);
}

/** C has no literals for values that `float` cannot hold, and warns about those too close to 0. */
export function floatLiteral(value: number): string {
  const single = Math.fround(value);
  if (Number.isNaN(single)) {
    return "NAN";
  }
  if (!Number.isFinite(single)) {
    return single < 0 ? "(-INFINITY)" : "INFINITY";
  }
  const text = String(single === 0 ? 0 : value);
  const code = /[.e]/u.test(text) ? `${text}f` : `${text}.0f`;
  return value < 0 || Object.is(value, -0) ? `(${code.replace(/^-?/u, "-")})` : code;
}

function constantNumberType(value: number): ScalarType {
  const holdsValue = (type: ScalarType): boolean => {
    const [min, max] = intRange(intOf(type) ?? "i64");
    return value >= min && value <= max;
  };
  return (Number.isInteger(value) ? [I32, U32, I33, I64].find(holdsValue) : undefined) ?? F32;
}

function numberExpr(value: number): Expr {
  const type = constantNumberType(value);
  const name = intOf(type);
  const code = name === undefined ? floatLiteral(value) : intLiteral(value, name);
  return { code, type, constant: value };
}

/** A string in flash, whose length is known. */
function flashText(chars: string, { length }: string): string {
  return `(panio_string_t){${chars}, ${length}, 0}`;
}

function sliceText(value: string): string {
  const { length } = new TextEncoder().encode(value);
  return `(panio_http_slice_t){${stringLiteral(value)}, ${length}}`;
}

function textCode(value: string, type: ScalarType): string {
  if (isSlice(type)) {
    return sliceText(value);
  }
  const chars = `PANIO_STR(${stringLiteral(value)})`;
  return isFlagged(type) ? flashText(chars, value) : chars;
}

export function constantExpr(
  scope: FunctionScope,
  value: Constant,
  node: Node = scope.codegen.model.node,
): Expr {
  if (typeof value === "number") {
    return isFloatConstant(scope.codegen.analysis, node)
      ? { code: floatLiteral(value), type: F32, constant: value }
      : numberExpr(value);
  }
  if (typeof value === "boolean") {
    return { code: String(value), type: BOOL, constant: value };
  }
  if (typeof value === "string") {
    const { text } = scope.codegen.analysis.project.facts;
    return { code: textCode(value, text), type: text, constant: value };
  }
  if (value.kind === "duration") {
    return {
      code: `${wholeMs(scope.codegen.analysis, node, value.us) ?? 1}u`,
      type: DURATION,
      constant: value,
    };
  }
  return fail(scope, node, "a frequency is not a value");
}

export function cast(expr: Expr, type: ScalarType): string {
  const { constant } = expr;
  const name = intOf(type);
  if (typeof constant === "number") {
    return name === undefined ? floatLiteral(constant) : intLiteral(constant, name);
  }
  return isScalar(expr.type, type.name) ? expr.code : `(${spell(type)})${group(expr.code)}`;
}

/** Whether the parenthesis opened by the first character closes at the last one. */
function isGrouped(code: string): boolean {
  let depth = 0;
  for (const { 0: paren, index } of code.matchAll(/[()]/gu)) {
    depth += paren === "(" ? 1 : -1;
    if (depth === 0) {
      return code.startsWith("(") && index === code.length - 1;
    }
  }
  return false;
}

export function group(code: string): string {
  return /^(?:f->)?[\w.]+$/u.test(code) || isGrouped(code) ? code : `(${code})`;
}

/** Whether a comma right between the outer parentheses separates two expressions. */
function isSequence(code: string): boolean {
  let depth = 0;
  for (const [symbol] of code.matchAll(/[(){},]/gu)) {
    if (symbol === "," && depth === 1) {
      return true;
    }
    depth += symbol === "(" || symbol === "{" ? 1 : 0;
    depth -= symbol === ")" || symbol === "}" ? 1 : 0;
  }
  return false;
}

/** Compilers warn about `if ((a == b))`, but `x = (a, b)` needs its parentheses. */
export function ungroup(code: string): string {
  const canOpen = isGrouped(code) && !code.includes('"') && !isSequence(code);
  return canOpen ? code.slice(1, -1) : code;
}

function describe(type: CType): string {
  if (isString(type)) {
    return "`string`";
  }
  return type.kind === "scalar" ? `\`${type.name}\`` : `\`${spell(type)}\``;
}

function coerceConstant(
  scope: FunctionScope,
  node: Node,
  value: number,
  target: ScalarType,
): string {
  const name = intOf(target);
  if (name === undefined) {
    return floatLiteral(value);
  }
  const { reporter } = scope.codegen.analysis;
  if (!Number.isInteger(value)) {
    reportLossy(scope, node, target);
    return "0";
  }
  const [min, max] = intRange(name);
  if (value < min || value > max) {
    reporter.error(node, "NUMBER_RANGE", `${value} does not fit \`${name}\` (${min}..${max})`);
  }
  return intLiteral(value, name);
}

function reportLossy({ codegen }: FunctionScope, node: Node, target: ScalarType): void {
  const message = `a fractional value would lose precision as \`${target.name}\`; declare the target as \`f32\` or use \`Math.round\``;
  codegen.analysis.reporter.error(node, "LOSSY_NUMBER", message);
}

function coerceNumber(scope: FunctionScope, node: Node, expr: Expr, target: ScalarType): string {
  target.log?.values.push(expr);
  if (typeof expr.constant === "number") {
    return coerceConstant(scope, node, expr.constant, target);
  }
  if (isScalar(expr.type, "f32") && intOf(target) !== undefined) {
    reportLossy(scope, node, target);
  }
  return cast(expr, target);
}

/** A string that a device keeps in its RAM until it needs the memory again. */
export function borrowedText(codegen: Codegen, code: string): string {
  return `${use(codegen, "panio_string_ram")}(${code})`;
}

/** The characters of any string, which stay where they are. */
export function sliceOf(codegen: Codegen, { type, code, constant }: Expr): string | undefined {
  if (isSlice(type)) {
    return code;
  }
  if (typeof constant === "string") {
    return sliceText(constant);
  }
  if (isScalar(type, "symbol")) {
    const name = `${use(codegen, "panio_symbol_name")}(${code})`;
    return `${use(codegen, "panio_slice_of")}(${name})`;
  }
  if (!isString(type)) {
    return undefined;
  }
  return `${use(codegen, "panio_slice_of")}(${isFlagged(type) ? `${group(code)}.chars` : code})`;
}

/** Copies the characters of a request, which the next one overwrites. */
function copySlice(scope: FunctionScope, node: Node, code: string): string {
  const { codegen } = scope;
  const copy = `${use(codegen, "panio_slice_copy")}(${code}, ${heapPlace(codegen, node)})`;
  return ownValue(scope, { code: copy, type: TEXT }).code;
}

/** Strings of devices are copied if there is a heap, because the devices use the memory again. */
function toText(
  scope: FunctionScope,
  node: Node,
  { type, code }: Expr,
  target: ScalarType,
): string | undefined {
  const { codegen } = scope;
  if (isScalar(type, "symbol")) {
    const name = `${use(codegen, "panio_symbol_name")}(${code})`;
    return `${use(codegen, "panio_string_of")}(${name}, 0)`;
  }
  if (isSlice(type)) {
    return copySlice(scope, node, code);
  }
  if (!isScalar(type, "string")) {
    return undefined;
  }
  if (!isManaged(target)) {
    return borrowedText(codegen, code);
  }
  const copy = `${use(codegen, "panio_string_copy")}(${code}, ${heapPlace(codegen, node)})`;
  return ownValue(scope, { code: copy, type: TEXT }).code;
}

/** A successful predicate has already checked that the string is one of these literals. */
export function matchedElement(scope: FunctionScope, node: Node, expr: Expr): Expr {
  const { codegen } = scope;
  const [first, ...others] = codegen.analysis.project.facts.matchedStrings.get(node) ?? [];
  if (first === undefined || !isString(expr.type)) {
    return expr;
  }
  let code = symbolName(codegen, first);
  for (const literal of others) {
    const other = coerce(scope, node, constantExpr(scope, literal), expr.type);
    const test = isSameValue(codegen, expr.type, expr.code, other);
    code = `(${test} ? ${symbolName(codegen, literal)} : ${code})`;
  }
  return { code, type: SYMBOL };
}

/** Only strings that do not belong to a request get here, and those end with a NUL. */
function pointerText(codegen: Codegen, { type, code, constant }: Expr): string | undefined {
  if (typeof constant === "string") {
    return `PANIO_STR(${stringLiteral(constant)})`;
  }
  if (isSlice(type)) {
    return `${group(code)}.ptr`;
  }
  const isNamed = isScalar(type, "symbol");
  return isNamed ? `${use(codegen, "panio_symbol_name")}(${code})` : undefined;
}

function coerceText(
  scope: FunctionScope,
  node: Node,
  expr: Expr,
  target: ScalarType,
): string | undefined {
  const { codegen } = scope;
  switch (target.name) {
    case "symbol": {
      const { constant } = expr;
      return typeof constant === "string" ? symbolName(codegen, constant) : undefined;
    }
    case "string": {
      return pointerText(codegen, expr);
    }
    case "text":
    case "view": {
      return toText(scope, node, expr, target);
    }
    case "slice": {
      return sliceOf(codegen, expr);
    }
    default: {
      return undefined;
    }
  }
}

/** Whether two values of one type are the same, in C, like `Object.is` tells for numbers. */
export function isSameValue(codegen: Codegen, type: CType, a: string, b: string): string {
  if (isFlagged(type)) {
    return `${use(codegen, "panio_string_equal")}(${a}, ${b})`;
  }
  if (isSlice(type)) {
    return `${use(codegen, "panio_slice_equal")}(${a}, ${b})`;
  }
  if (isScalar(type, "f32")) {
    return `${use(codegen, "panio_f32_same")}(${a}, ${b})`;
  }
  return isScalar(type, "string")
    ? `${use(codegen, "panio_text_equal")}(${a}, ${b})`
    : `${a} == ${b}`;
}

/** Converts a value for a place that can also be empty. */
function coerceOptional(scope: FunctionScope, node: Node, expr: Expr, target: StructType): string {
  const { code, type } = expr;
  if (!isOptional(type)) {
    const value = coerce(scope, node, expr, optionalPlace(target));
    return `(${target.name}){.some = true, .value = ${value}}`;
  }
  const held = valueType(optionalPlace(type));
  if (type.name === target.name) {
    coerce(scope, node, { code, type: held }, optionalPlace(target));
    return code;
  }
  const source = temporary(scope, "maybe", type);
  const present = coerceOptional(scope, node, { code: `${source}.value`, type: held }, target);
  return `((${source} = ${code}).some ? ${present} : ${emptyOptional(scope.codegen, target)})`;
}

/** Code that asserts a value to be there can still read it. */
export function emptyOptional(codegen: Codegen, type: StructType): string {
  return holdsPointer(type) ? zeroOf(codegen, type) : `(${type.name}){.some = false}`;
}

function coerceScalar(
  scope: FunctionScope,
  node: Node,
  expr: Expr,
  target: CType,
): string | undefined {
  if (target.kind !== "scalar") {
    return undefined;
  }
  return isNumeric(target) && isNumeric(expr.type)
    ? coerceNumber(scope, node, expr, target)
    : coerceText(scope, node, expr, target);
}

/** Converts a value to the type of the place it is stored in. */
export function coerce(scope: FunctionScope, node: Node, expr: Expr, target: CType): string {
  if (expr === INVALID) {
    return expr.code;
  }
  if (isOptional(target)) {
    return coerceOptional(scope, node, expr, target);
  }
  const converted =
    coerceScalar(scope, node, expr, target) ?? convertStruct(scope, node, expr, target);
  if (converted !== undefined || matchTypes(scope.codegen, node, target, expr.type)) {
    return converted ?? expr.code;
  }
  const areArrays = [target, expr.type].every((type) => headerElement(type) !== undefined);
  const message = areArrays
    ? "one array cannot be in places whose elements have different types; give both the same type"
    : `${describe(expr.type)} cannot be used as ${describe(target)}`;
  return fail(scope, node, message).code;
}

function zeroFields(codegen: Codegen, { fields }: StructType): Map<string, string> {
  return new Map(fields.map(({ name, type }) => [name, zeroOf(codegen, type)]));
}

/** A variant with zeros in its fields. */
export function zeroVariant(codegen: Codegen, type: StructType, variant?: Variant): string {
  const codes = zeroFields(codegen, variant?.record ?? type);
  const tag = type.union?.tag;
  if (tag !== undefined) {
    for (const value of variant?.tags.slice(0, 1) ?? []) {
      codes.set(tag, tagCode(codegen, value));
    }
  }
  return `(${type.name}){${fieldList(codegen, type, codes, variant)}}`;
}

function zeroStruct(codegen: Codegen, type: StructType): string {
  return type.union === undefined
    ? `(${type.name}){${fieldList(codegen, type, zeroFields(codegen, type))}}`
    : zeroVariant(codegen, type, type.union.variants[0]);
}

/** The value of a variable declared without one, which is always safe to read. */
export function zeroOf(codegen: Codegen, type: CType): string {
  const element = headerElement(type);
  if (element !== undefined) {
    return `&${emptyArray(element)}`;
  }
  if (type.kind === "struct") {
    const isPlain = type.union === undefined && !holdsPointer(type);
    return isPlain ? `(${type.name}){0}` : zeroStruct(codegen, type);
  }
  return isString(type) && type.kind === "scalar" ? textCode("", type) : "0";
}

/** Reading a text or an array through a null pointer would crash. */
export function holdsPointer(type: CType): boolean {
  return type.kind === "struct" || type.kind === "union"
    ? type.fields.some((field) => holdsPointer(field.type))
    : isString(type) || isManaged(type);
}

export function localName(scope: FunctionScope, name: string): string {
  return claimName(scope.localNames, `v_${cIdentifier(name)}`);
}

/** A variable for a part of an expression; its value is lost at the next `await`. */
export function temporary(scope: FunctionScope, name: string, type: CType): string {
  const code = localName(scope, name);
  scope.temporaries.push(`${declare(type, code)};`);
  return code;
}

/** Runs `lower` and returns the lines it added instead of keeping them. */
export function capture<T>({ lines }: FunctionScope, lower: () => T): Captured<T> {
  const start = lines.length;
  const value = lower();
  return { setup: lines.splice(start), value };
}

/** `test ? whenTrue : whenFalse` in C, or a statement if a side needs lines of its own. */
export function chooseCode(
  scope: FunctionScope,
  type: CType,
  test: string,
  whenTrue: Captured<string>,
  whenFalse: Captured<string>,
): string {
  if (whenTrue.setup.length === 0 && whenFalse.setup.length === 0) {
    return `(${test} ? ${whenTrue.value} : ${whenFalse.value})`;
  }
  const chosen = temporary(scope, "chosen", valueType(type));
  scope.lines.push(
    `if (${ungroup(test)}) {`,
    ...whenTrue.setup,
    `${chosen} = ${whenTrue.value};`,
    "} else {",
    ...whenFalse.setup,
    `${chosen} = ${whenFalse.value};`,
    "}",
  );
  return chosen;
}

/** A value that needs no lines. */
export function plain(value: string): Captured<string> {
  return { setup: [], value };
}

/** A C name for a function or static object; names from different modules can collide. */
export function uniqueName({ cNames }: Codegen, prefix: string, name: string): string {
  return claimName(cNames, `${prefix}_${cIdentifier(name)}`);
}
