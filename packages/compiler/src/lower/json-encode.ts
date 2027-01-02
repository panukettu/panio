import {
  type ArrayLiteralExpression,
  type ConditionalExpression,
  type Node,
  type ObjectLiteralExpression,
  SyntaxKind,
  isArrayLiteralExpression,
  isConditionalExpression,
  isSpreadElement,
} from "tsrs/ast";

import { arraySource, isConstantArray } from "../analysis/arrays.ts";
import { evaluate } from "../analysis/constants.ts";
import { resolveRef } from "../analysis/refs.ts";
import { isBuiltText } from "../analysis/texts.ts";
import { unwrap } from "../ast.ts";
import {
  declare,
  describeType,
  headerElement,
  isOptional,
  keyOf,
  optionalPlace,
  typeName,
} from "../ctypes.ts";
import { labelJson } from "../labels.ts";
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
import { elementType } from "./arrays.ts";
import { arrayView, viewOf } from "./elements.ts";
import { lowerCondition, lowerExpression } from "./expressions.ts";
import { checkJsonOrder, checkSpreadOrder } from "./json-order.ts";
import { eachElement } from "./methods.ts";
import { evaluatedOnce, mayBeMissing, nullishOperands, optionalValue } from "./optionals.ts";
import { isUndefined } from "./presence.ts";
import { type FieldValue, computeSource, draftRecord, isReplaceable } from "./records.ts";
import { appendPart, lowerParts } from "./text.ts";
import { fieldCodes, recordsOf, variantTest } from "./unions.ts";
import {
  INVALID,
  capture,
  constantExpr,
  fail,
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
  /** Whether the value is in an object that has a name, so that its arrays exist already. */
  readonly isNamed?: boolean;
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
  if (name === "text") {
    const bytes = use(codegen, "panio_string_bytes");
    return `{ const panio_string_t panio_str = ${code}; panio_json_write_string_n(w, panio_str.chars, ${bytes}(panio_str)); }`;
  }
  const arg = name === "symbol" ? `${use(codegen, "panio_symbol_name")}(${code})` : code;
  return `panio_json_write_${WRITERS[name] ?? ""}(w, ${arg});`;
}

/** A field that is missing has no key either. */
function fieldLines(codegen: Codegen, field: Field, code: string): readonly string[] {
  const { type } = field;
  const key = keyLine(keyOf(field));
  if (!isOptional(type)) {
    return [key, typeLine(codegen, type, code)];
  }
  const value = typeLine(codegen, optionalPlace(type), `${code}.value`);
  return [`if (${code}.some) {`, key, value, "}"];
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
        `if (${ungroup(variantTest(codegen, type, "v", variant))}) {`,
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
  labelJson(codegen, name, type);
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
function elementsPart(scope: FunctionScope, node: Node, isNamed = false): JsonPart {
  const { setup, value: array } = capture(scope, () =>
    isNamed
      ? viewOf(scope, node, resolveRef(scope.codegen.analysis, node))
      : arrayView(scope, node),
  );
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
  if (isPresent === "false") {
    return missing;
  }
  const lines = [...before, ...valueLines(scope, node, value)];
  return isPresent === undefined ? lines : chooseLines(isPresent, lines, missing);
}

function plainPart(scope: FunctionScope, node: Node, spot: Spot): JsonPart {
  if (arraySource(resolveRef(scope.codegen.analysis, node)) !== undefined) {
    const { setup, value } = elementsPart(scope, node, spot.isNamed);
    return { setup, value: [...spot.before, ARRAY_BEGIN, ...value, ARRAY_END] };
  }
  const { setup, value } = capture(scope, () => evaluatedOnce(scope, lowerExpression(scope, node)));
  return { setup, value: optionalLines(scope, node, value, spot) };
}

/** A value that the device computes. */
function dynamicPart(scope: FunctionScope, node: Node, spot: Spot): JsonPart {
  if (isBuiltText(scope.codegen.analysis, node)) {
    return textPart(scope, node, spot);
  }
  if (spot.missing === undefined || !mayBeMissing(scope, node)) {
    return plainPart(scope, node, spot);
  }
  const { setup, value } = capture(scope, () => optionalValue(scope, node));
  return { setup, value: optionalLines(scope, node, value, spot) };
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
  isNamed: boolean,
): readonly string[] {
  if (!isOptional(part.type)) {
    return [keyLine(key), ...valueLines(scope, node, part)];
  }
  if (previous !== undefined && !isReplaceable(scope, previous)) {
    fail(
      scope,
      previous.node,
      "a later spread can replace this value; store it in a `const` first",
    );
  }
  const other = previous === undefined ? [] : linesOf(propertyParts(scope, previous, isNamed));
  const held = { code: `${part.code}.value`, type: optionalPlace(part.type) };
  const lines = [keyLine(key), ...valueLines(scope, node, held)];
  return chooseLines(`${part.code}.some`, lines, other);
}

function propertyParts(
  scope: FunctionScope,
  value: FieldValue,
  isNamed: boolean,
): readonly JsonPart[] {
  const { node, key, part } = value;
  return part === undefined
    ? valueParts(scope, node, { before: [keyLine(key)], missing: [], isNamed })
    : [{ setup: [], value: spreadLines(scope, part, value, isNamed) }];
}

function objectParts(
  scope: FunctionScope,
  node: ObjectLiteralExpression,
  isNamed: boolean,
): readonly JsonPart[] {
  checkSpreadOrder(scope, node);
  const { setup, value: draft } = capture(scope, () => draftRecord(scope, node));
  const sources = draft.sources.map((source) => `${computeSource(scope, draft, source)};`);
  const values = [...draft.values.values()].flatMap((value) =>
    propertyParts(scope, value, isNamed),
  );
  return setup.length + sources.length === 0
    ? values
    : [{ setup: [...setup, ...sources], value: [] }, ...values];
}

/** Whether other code can use, and so change, an array that a named object has. */
function isKept(scope: FunctionScope, node: ArrayLiteralExpression): boolean {
  return isConstantArray(scope.codegen.analysis, node) && elementType(scope, node) !== undefined;
}

function literalParts(
  scope: FunctionScope,
  node: Node,
  { before, isNamed = false }: Spot,
): readonly JsonPart[] | undefined {
  if (isArrayLiteralExpression(node)) {
    if (isNamed && isKept(scope, node)) {
      return undefined;
    }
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
  const parts = objectParts(scope, ref.node, isNamed || ref.node !== node);
  return [constant([...before, OBJECT_BEGIN]), ...parts, constant([OBJECT_END])];
}

/** The lines for a value that is known already. */
function constantLines(
  scope: FunctionScope,
  node: Node,
  target: Node,
  { before, missing }: Spot,
): readonly string[] | undefined {
  if (target.kind === SyntaxKind.NullKeyword) {
    return [...before, NULL];
  }
  if (missing !== undefined && isUndefined(scope, target)) {
    return missing;
  }
  const value = evaluate(scope.codegen.analysis, target);
  return value === undefined
    ? undefined
    : [...before, ...valueLines(scope, target, constantExpr(scope, value, node))];
}

/** The parts of the JSON for `node`, in the order in which they run. */
function valueParts(scope: FunctionScope, node: Node, spot: Spot): readonly JsonPart[] {
  const target = unwrap(node);
  const known = constantLines(scope, node, target, spot);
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

/** Writes JSON into the buffer of the connection. An `await` can only be in its first value. */
export function encodeJson(scope: FunctionScope, node: Node, capacity: number): void {
  checkJsonOrder(scope, node);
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
