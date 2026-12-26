import type { Node } from "typescript/ast";

import {
  BOOL,
  DURATION,
  F32,
  I32,
  I33,
  I64,
  STRING,
  U32,
  VOID,
  cIdentifier,
  declare,
  intOf,
  intRange,
  isNumeric,
  isOptional,
  isScalar,
  optionalPlace,
  spell,
  typeName,
  valueType,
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
} from "../types.ts";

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
  let name = base;
  for (let index = 2; taken.has(name); index += 1) {
    name = `${base}_${index}`;
  }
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

export function constantExpr(scope: FunctionScope, value: Constant): Expr {
  if (typeof value === "number") {
    return numberExpr(value);
  }
  if (typeof value === "boolean") {
    return { code: String(value), type: BOOL, constant: value };
  }
  if (typeof value === "string") {
    const code = `PANIO_STR(${stringLiteral(value)})`;
    return { code, type: STRING, constant: value };
  }
  if (value.kind === "duration") {
    return { code: `${Math.ceil(value.us / 1000)}u`, type: DURATION, constant: value };
  }
  return fail(scope, scope.unit?.node ?? scope.codegen.model.node, "a frequency is not a value");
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

/** Compilers warn about `if ((a == b))`. */
export function ungroup(code: string): string {
  return isGrouped(code) && !code.includes('"') ? code.slice(1, -1) : code;
}

function describe(type: CType): string {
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

function coerceText(scope: FunctionScope, expr: Expr, target: ScalarType): string | undefined {
  if (target.name === "symbol" && typeof expr.constant === "string") {
    return symbolName(scope.codegen, expr.constant);
  }
  const isNamed = target.name === "string" && isScalar(expr.type, "symbol");
  return isNamed ? `${use(scope.codegen, "panio_symbol_name")}(${expr.code})` : undefined;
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
  return `((${source} = ${code}).some ? ${present} : ${emptyOptional(target)})`;
}

export function emptyOptional({ name }: StructType): string {
  return `(${name}){.some = false}`;
}

/** Converts a value to the type of the place it is stored in. */
export function coerce(scope: FunctionScope, node: Node, expr: Expr, target: CType): string {
  if (expr === INVALID) {
    return expr.code;
  }
  if (isOptional(target)) {
    return coerceOptional(scope, node, expr, target);
  }
  if (target.kind === "scalar") {
    if (isNumeric(target) && isNumeric(expr.type)) {
      return coerceNumber(scope, node, expr, target);
    }
    const text = coerceText(scope, expr, target);
    if (text !== undefined) {
      return text;
    }
  }
  return typeName(target) === typeName(expr.type)
    ? expr.code
    : fail(scope, node, `${describe(expr.type)} cannot be used as ${describe(target)}`).code;
}

/** The value of a variable declared without one. */
export function zeroOf(type: CType): string {
  if (type.kind !== "struct") {
    return isScalar(type, "string") ? 'PANIO_STR("")' : "0";
  }
  if (type.role === "optional" || !holdsText(type)) {
    return `(${type.name}){0}`;
  }
  const fields = type.fields.map((field) => `.${field.name} = ${zeroOf(field.type)}`);
  return `(${type.name}){${fields.join(", ")}}`;
}

/** Reading a text through a null pointer would crash. */
export function holdsText(type: CType): boolean {
  return type.kind === "struct"
    ? type.fields.some((field) => holdsText(field.type))
    : isScalar(type, "string");
}

export function localName(scope: FunctionScope, name: string): string {
  const base = `v_${cIdentifier(name)}`;
  let candidate = base;
  for (let index = 2; scope.localNames.has(candidate); index += 1) {
    candidate = `${base}_${index}`;
  }
  scope.localNames.add(candidate);
  return candidate;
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
  const base = `${prefix}_${cIdentifier(name)}`;
  let candidate = base;
  for (let index = 2; cNames.has(candidate); index += 1) {
    candidate = `${base}_${index}`;
  }
  cNames.add(candidate);
  return candidate;
}
