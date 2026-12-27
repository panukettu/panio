import {
  type ArrayLiteralExpression,
  type ConditionalExpression,
  type Node,
  type ObjectLiteralExpression,
  SyntaxKind,
  isArrayLiteralExpression,
  isCallExpression,
  isConditionalExpression,
  isObjectLiteralExpression,
  isSpreadElement,
  isTemplateExpression,
} from "typescript/ast";

import { arraySource } from "../analysis/arrays.ts";
import { evaluate, isPure } from "../analysis/constants.ts";
import { entryOf, resolveRef } from "../analysis/refs.ts";
import { isConcatenation, isJoin } from "../analysis/texts.ts";
import { unwrap } from "../ast.ts";
import {
  declare,
  describeType,
  headerElement,
  isOptional,
  optionalPlace,
  typeName,
} from "../ctypes.ts";
import type {
  CType,
  Captured,
  Codegen,
  Expr,
  Field,
  FunctionScope,
  OptionalExpr,
  ScalarName,
  ScalarType,
  StructType,
} from "../types.ts";
import { arrayView } from "./elements.ts";
import { lowerCondition, lowerExpression } from "./expressions.ts";
import { eachElement } from "./methods.ts";
import { mayBeMissing, nullishOperands, optionalValue } from "./optionals.ts";
import { lateEffects } from "./order.ts";
import { isUndefined } from "./presence.ts";
import { type FieldValue, computeSource, draftRecord } from "./records.ts";
import { appendPart, lowerParts } from "./text.ts";
import { fieldCodes, recordsOf, variantTest } from "./unions.ts";
import {
  INVALID,
  capture,
  constantExpr,
  fail,
  group,
  stringLiteral,
  ungroup,
  uniqueName,
  use,
} from "./values.ts";

/** Lines that write a piece of JSON, after the `setup` that computes it. */
interface JsonPart extends Captured<readonly string[]> {
  readonly isConstant?: true;
}

/** Where a value goes. */
interface Spot {
  /** Lines that write what is in front of the value, such as its key. */
  readonly before: readonly string[];
  /** Lines for a value that is missing; there are none where TypeScript requires a value. */
  readonly missing?: readonly string[];
}

const NULL = "panio_json_write_null(w);";
const ARRAY_BEGIN = "panio_json_write_array_begin(w);";
const ARRAY_END = "panio_json_write_array_end(w);";
const OBJECT_BEGIN = "panio_json_write_object_begin(w);";
const OBJECT_END = "panio_json_write_object_end(w);";

function keyLine(name: string): string {
  return `panio_json_write_key(w, ${stringLiteral(name)});`;
}

/* ---- Types ---- */

/** The functions of `panio_json.h` that write scalars. */
const WRITERS: Partial<Record<ScalarName, string>> = {
  bool: "bool",
  u8: "u32",
  u16: "u32",
  u32: "u32",
  i8: "i32",
  i16: "i32",
  i32: "i32",
  i33: "i64",
  i64: "i64",
  f32: "f32",
  symbol: "string",
  string: "string",
  text: "string",
  slice: "string",
};

function hasJson(type: CType): boolean {
  const element = headerElement(type);
  if (element !== undefined) {
    return hasJson(element);
  }
  return type.kind === "struct"
    ? recordsOf(type).every(({ fields }) => fields.every((field) => hasJson(field.type)))
    : type.kind === "scalar" && WRITERS[type.name] !== undefined;
}

function scalarLine(codegen: Codegen, { name }: ScalarType, code: string): string {
  if (name === "slice") {
    return `${use(codegen, "panio_http_json_slice")}(w, ${code});`;
  }
  const texts: Partial<Record<ScalarName, string>> = {
    symbol: `${use(codegen, "panio_symbol_name")}(${code})`,
    text: `${group(code)}.chars`,
  };
  return `panio_json_write_${WRITERS[name] ?? ""}(w, ${texts[name] ?? code});`;
}

/** A field that is missing has no key either. */
function fieldLines(
  codegen: Codegen,
  { name, sourceName = name, type }: Field,
  code: string,
): readonly string[] {
  if (!isOptional(type)) {
    return [keyLine(sourceName), typeLine(codegen, type, code)];
  }
  const value = typeLine(codegen, optionalPlace(type), `${code}.value`);
  return [`if (${code}.some) {`, keyLine(sourceName), value, "}"];
}

function recordLines(codegen: Codegen, type: StructType, record: StructType): readonly string[] {
  const codes = fieldCodes(type, record, "v");
  return record.fields.flatMap((field) => fieldLines(codegen, field, codes.get(field.name) ?? ""));
}

function resultLines(codegen: Codegen, { fields }: StructType): readonly string[] {
  const linesOf = (wanted: string): readonly string[] =>
    fields
      .filter(({ name }) => name === wanted)
      .flatMap((field) => fieldLines(codegen, field, `v.${field.name}`));
  return [...linesOf("ok"), ...chooseLines("v.ok", linesOf("value"), linesOf("error"))];
}

function structLines(codegen: Codegen, type: StructType): readonly string[] {
  if (type.role === "result") {
    return resultLines(codegen, type);
  }
  return type.union === undefined
    ? recordLines(codegen, type, type)
    : type.union.variants.flatMap((variant) => [
        `if (${ungroup(variantTest(codegen, "v", variant))}) {`,
        ...recordLines(codegen, type, variant.record),
        "}",
      ]);
}

function encoderBody(codegen: Codegen, type: CType): readonly string[] {
  const element = headerElement(type);
  if (element !== undefined) {
    const loop = "for (uint16_t i = 0; i < v->length && !w->overflow; i++) {";
    return [ARRAY_BEGIN, loop, typeLine(codegen, element, "v->data[i]"), "}", ARRAY_END];
  }
  return type.kind === "struct" ? [OBJECT_BEGIN, ...structLines(codegen, type), OBJECT_END] : [];
}

/** The function that writes values of a type, which comes after those that it calls. */
function encoderOf(codegen: Codegen, type: CType): string {
  const key = `encode ${typeName(type)}`;
  const known = codegen.json.get(key);
  if (known !== undefined) {
    return known.name;
  }
  const body = ["if (w->overflow) return;", ...encoderBody(codegen, type)];
  const name = uniqueName(codegen, "panio_json_encode", describeType(type));
  const signature = `static void ${name}(panio_json_writer_t *w, ${declare(type, "v")})`;
  codegen.json.set(key, { name, signature, body });
  return name;
}

function typeLine(codegen: Codegen, type: CType, code: string): string {
  return type.kind === "scalar"
    ? scalarLine(codegen, type, code)
    : `${encoderOf(codegen, type)}(w, ${code});`;
}

/* ---- Values ---- */

function valueLines(scope: FunctionScope, node: Node, { type, code }: Expr): readonly string[] {
  if (code === INVALID.code && type === INVALID.type) {
    return [];
  }
  if (!hasJson(type)) {
    fail(scope, node, `\`${node.getText()}\` has no JSON form on the device`);
    return [];
  }
  return [typeLine(scope.codegen, type, code)];
}

function constant(lines: readonly string[]): JsonPart {
  return { setup: [], value: lines, isConstant: true };
}

function linesOf(parts: readonly JsonPart[]): readonly string[] {
  return parts.flatMap(({ setup, value }) => [...setup, ...value]);
}

function chooseLines(
  test: string,
  whenTrue: readonly string[],
  whenFalse: readonly string[],
): readonly string[] {
  const other = whenFalse.length === 0 ? [] : ["} else {", ...whenFalse];
  return [`if (${ungroup(test)}) {`, ...whenTrue, ...other, "}"];
}

function choicePart(scope: FunctionScope, node: ConditionalExpression, spot: Spot): JsonPart {
  const { setup, value } = capture(scope, () => lowerCondition(scope, node.condition));
  const [whenTrue = [], whenFalse = []] = [node.whenTrue, node.whenFalse].map((side) =>
    linesOf(valueParts(scope, side, spot)),
  );
  return { setup, value: chooseLines(value, whenTrue, whenFalse) };
}

/** Formats the text in the room behind the JSON, where the writer reads it from. */
function textPart(scope: FunctionScope, node: Node, { before }: Spot): JsonPart {
  const { codegen } = scope;
  const { setup, value: parts } = capture(scope, () => lowerParts(scope, node));
  return {
    setup,
    value: [
      ...before,
      "{",
      "panio_text_t text;",
      `${use(codegen, "panio_http_json_begin")}(&text, w);`,
      ...parts.flatMap((part) => appendPart(codegen, part)),
      `${use(codegen, "panio_http_json_end")}(w, &text);`,
      "}",
    ],
  };
}

/** The elements of an array that is not written right here. */
function elementsPart(scope: FunctionScope, node: Node): JsonPart {
  const { setup, value: array } = capture(scope, () => arrayView(scope, node));
  if (array === undefined) {
    return constant([]);
  }
  const { setup: loop } = capture(scope, () => {
    eachElement(scope, array, ({ element }) => {
      scope.lines.push(...valueLines(scope, node, element));
    });
  });
  return { setup, value: loop };
}

function optionalLines(
  scope: FunctionScope,
  node: Node,
  { isPresent, value }: OptionalExpr,
  { before, missing = [] }: Spot,
): readonly string[] {
  const lines = [...before, ...valueLines(scope, node, value)];
  return isPresent === undefined ? lines : chooseLines(isPresent, lines, missing);
}

function plainPart(scope: FunctionScope, node: Node, spot: Spot): JsonPart {
  if (arraySource(resolveRef(scope.codegen.analysis, node)) !== undefined) {
    const { setup, value } = elementsPart(scope, node);
    return { setup, value: [...spot.before, ARRAY_BEGIN, ...value, ARRAY_END] };
  }
  const { setup, value } = capture(scope, () => lowerExpression(scope, node));
  return { setup, value: [...spot.before, ...valueLines(scope, node, value)] };
}

/** A value that the device computes. */
function dynamicPart(scope: FunctionScope, node: Node, spot: Spot): JsonPart {
  if (isBuilt(scope, node)) {
    return textPart(scope, node, spot);
  }
  if (spot.missing === undefined || !mayBeMissing(scope, node)) {
    return plainPart(scope, node, spot);
  }
  const { setup, value } = capture(scope, () => optionalValue(scope, node));
  return { setup, value: optionalLines(scope, node, value, spot) };
}

function isBuilt({ codegen: { analysis } }: FunctionScope, node: Node): boolean {
  return isTemplateExpression(node) || isConcatenation(analysis, node) || isJoin(analysis, node);
}

/** The first of the operands of `??` that is there. */
function firstPart(
  scope: FunctionScope,
  [node, ...others]: readonly Node[],
  spot: Spot,
): readonly JsonPart[] {
  if (node === undefined || others.length === 0) {
    return node === undefined ? [] : valueParts(scope, node, spot);
  }
  const { setup, value } = capture(scope, () => optionalValue(scope, node));
  const missing = linesOf(firstPart(scope, others, spot));
  return [{ setup, value: optionalLines(scope, node, value, { ...spot, missing }) }];
}

/* ---- Literals ---- */

function elementParts(scope: FunctionScope, node: ArrayLiteralExpression): readonly JsonPart[] {
  return node.elements.flatMap((element) => {
    const spread = isSpreadElement(element) ? unwrap(element.expression) : undefined;
    if (spread === undefined) {
      return valueParts(scope, element, { before: [], missing: [NULL] });
    }
    return isArrayLiteralExpression(spread)
      ? elementParts(scope, spread)
      : [elementsPart(scope, spread)];
  });
}

/** What a spread struct has for a field, or else what the literal had before. */
function spreadLines(
  scope: FunctionScope,
  part: Expr,
  { node, key, previous }: FieldValue,
): readonly string[] {
  if (!isOptional(part.type)) {
    return [keyLine(key), ...valueLines(scope, node, part)];
  }
  if (previous !== undefined && !isPure(scope.codegen.analysis, previous.node)) {
    fail(
      scope,
      previous.node,
      "a later spread can replace this value; store it in a `const` first",
    );
  }
  const other = previous === undefined ? [] : linesOf(propertyParts(scope, previous));
  const held = { code: `${part.code}.value`, type: optionalPlace(part.type) };
  const lines = [keyLine(key), ...valueLines(scope, node, held)];
  return chooseLines(`${part.code}.some`, lines, other);
}

function propertyParts(scope: FunctionScope, value: FieldValue): readonly JsonPart[] {
  const { node, key, part } = value;
  return part === undefined
    ? valueParts(scope, node, { before: [keyLine(key)], missing: [] })
    : [{ setup: [], value: spreadLines(scope, part, value) }];
}

function objectParts(scope: FunctionScope, node: ObjectLiteralExpression): readonly JsonPart[] {
  const { setup, value: draft } = capture(scope, () => draftRecord(scope, node));
  const sources = draft.sources.map((source) => `${computeSource(scope, draft, source)};`);
  const values = [...draft.values.values()].flatMap((value) => propertyParts(scope, value));
  return setup.length + sources.length === 0
    ? values
    : [{ setup: [...setup, ...sources], value: [] }, ...values];
}

function literalParts(
  scope: FunctionScope,
  node: Node,
  { before }: Spot,
): readonly JsonPart[] | undefined {
  if (isArrayLiteralExpression(node)) {
    return [
      constant([...before, ARRAY_BEGIN]),
      ...elementParts(scope, node),
      constant([ARRAY_END]),
    ];
  }
  const ref = resolveRef(scope.codegen.analysis, node);
  if (ref?.kind !== "record") {
    return undefined;
  }
  const parts = objectParts(scope, ref.node);
  return [constant([...before, OBJECT_BEGIN]), ...parts, constant([OBJECT_END])];
}

/** The lines for a value that is known already. */
function constantLines(
  scope: FunctionScope,
  node: Node,
  { before, missing }: Spot,
): readonly string[] | undefined {
  if (node.kind === SyntaxKind.NullKeyword) {
    return [...before, NULL];
  }
  if (missing !== undefined && isUndefined(scope, node)) {
    return missing;
  }
  const value = evaluate(scope.codegen.analysis, node);
  return value === undefined
    ? undefined
    : [...before, ...valueLines(scope, node, constantExpr(scope, value))];
}

/** The parts of the JSON for `node`, in the order in which they run. */
function valueParts(scope: FunctionScope, node: Node, spot: Spot): readonly JsonPart[] {
  const target = unwrap(node);
  const known = constantLines(scope, target, spot);
  if (known !== undefined) {
    return [constant(known)];
  }
  if (isConditionalExpression(target)) {
    return [choicePart(scope, target, spot)];
  }
  const operands = nullishOperands(target);
  return operands.length > 1
    ? firstPart(scope, operands, spot)
    : (literalParts(scope, target, spot) ?? [dynamicPart(scope, target, spot)]);
}

/* ---- Responses ---- */

/** The values that a literal is made of, in the order in which they run. */
function leavesOf(node: Node): readonly Node[] {
  const target = unwrap(node);
  if (isArrayLiteralExpression(target)) {
    return target.elements.flatMap(leavesOf);
  }
  return isObjectLiteralExpression(target)
    ? target.properties.flatMap((property) => leavesOf(entryOf(property)?.value ?? property))
    : [target];
}

/** JavaScript writes the elements of an array after it has computed everything. */
function checkArrays(scope: FunctionScope, node: Node): void {
  const { analysis } = scope.codegen;
  const { changed } = lateEffects(scope, leavesOf(node));
  const array = changed.find(
    (leaf) => !isCallExpression(leaf) && arraySource(resolveRef(analysis, leaf)) !== undefined,
  );
  if (array !== undefined) {
    const message =
      "a later value of this JSON can change the array; store that value in a `const` first";
    analysis.reporter.error(array, "EVALUATION_ORDER", message);
  }
}

/** Writes JSON into the buffer of the connection. An `await` can only be in its first value. */
export function encodeJson(scope: FunctionScope, node: Node, capacity: number): void {
  checkArrays(scope, node);
  const parts = valueParts(scope, node, { before: [] });
  const first = parts.find(({ isConstant }) => isConstant !== true);
  const lines = parts.flatMap(({ setup, value }, index) =>
    parts[index] === first ? value : [...setup, ...value],
  );
  scope.lines.push(
    ...(first?.setup ?? []),
    "{",
    "panio_json_writer_t json;",
    "panio_json_writer_t *w = &json;",
    `panio_json_writer_init(w, conn->tx_buf, ${capacity});`,
    ...lines,
    "if (w->overflow) conn->cut = true;",
    "conn->body_len = w->len;",
    "}",
  );
}
