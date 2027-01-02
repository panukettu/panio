import {
  type Expression,
  type Node,
  type ObjectLiteralExpression,
  isSpreadAssignment,
} from "tsrs/ast";

import { evaluate, isPure } from "../analysis/constants.ts";
import { entryOf, isUndefinedName, propertyKey } from "../analysis/refs.ts";
import { unwrap } from "../ast.ts";
import {
  cIdentifier,
  declare,
  isOptional,
  keyOf,
  optionalPlace,
  sizedType,
  UNION_RESERVED,
  valueType,
} from "../ctypes.ts";
import type {
  Analysis,
  CType,
  Expr,
  Field,
  FunctionScope,
  StructType,
  UnionShape,
  Variant,
} from "../types.ts";
import { lowerAs } from "./expressions.ts";
import { checkOperandOrder } from "./order.ts";
import { fieldList, hasKeysOf } from "./unions.ts";
import { INVALID, coerce, emptyOptional, fail, group, localName } from "./values.ts";

/** Where a field gets its value: an expression of its own, or a part of a spread struct. */
export interface FieldValue {
  readonly node: Node;
  /** The name in the source. */
  readonly key: string;
  readonly part?: Expr;
  /** The value from before the spread, which stays if the spread struct lacks the field. */
  readonly previous?: FieldValue;
}

/** A field of a spread struct that can be missing. */
interface Place {
  readonly code: string;
  readonly type: StructType;
}

/** A spread struct that has to be computed before the fields. */
interface SpreadSource {
  readonly name: string;
  readonly type: CType;
  readonly code: string;
}

interface RecordDraft {
  /** By the names in the source. */
  readonly values: Map<string, FieldValue>;
  readonly sources: SpreadSource[];
  /** The records that are spread. */
  readonly spread: Set<string>;
}

const VARIABLE = /^(?:f->)?v_\w+$/u;

function spreadSource(
  scope: FunctionScope,
  { sources }: RecordDraft,
  node: Expression,
  type: CType,
): string {
  const code = lowerAs(scope, node, type);
  if (VARIABLE.test(code)) {
    return code;
  }
  const name = localName(scope, "spread");
  sources.push({ name, type, code });
  return name;
}

function readsSource({ part, previous }: FieldValue, name: string): boolean {
  const isPart = part?.code.startsWith(`${name}.`) === true;
  return isPart || (previous !== undefined && readsSource(previous, name));
}

/** Later fields can replace everything a spread brings, but its expression still runs. */
export function computeSource(
  scope: FunctionScope,
  { values }: RecordDraft,
  { name, type, code }: SpreadSource,
): string {
  const isRead = [...values.values()].some((value) => readsSource(value, name));
  if (!isRead) {
    return `(void)${group(code)}`;
  }
  scope.temporaries.push(`${declare(type, name)};`);
  return `${name} = ${code}`;
}

function spreadField(
  node: Expression,
  source: string,
  field: Field,
  previous: FieldValue | undefined,
): FieldValue {
  const part = { code: `${source}.${field.name}`, type: field.type };
  return { node, key: keyOf(field), part, ...(previous && { previous }) };
}

function addSpread(scope: FunctionScope, draft: RecordDraft, node: Expression): void {
  const { ofNode, omittable } = scope.codegen.analysis.project.facts;
  const fact = ofNode.get(node);
  const type = fact && sizedType(fact);
  if (type?.kind !== "struct" || type.role !== "record") {
    fail(scope, node, "only plain structs can be spread");
    return;
  }
  const source = spreadSource(scope, draft, node, type);
  draft.spread.add(type.name);
  for (const field of type.fields) {
    const key = keyOf(field);
    const previous = omittable.get(node)?.has(field.name) ? draft.values.get(key) : undefined;
    draft.values.set(key, spreadField(node, source, field, previous));
  }
}

function addProperty(scope: FunctionScope, { values }: RecordDraft, property: Node): void {
  const entry = entryOf(property);
  const key = entry && propertyKey(entry.name, scope.codegen.analysis);
  if (entry === undefined || key === undefined) {
    fail(scope, property, "an object literal must list every field as `name: value`");
  } else {
    values.set(key, { node: entry.value, key });
  }
}

function lowerField(
  scope: FunctionScope,
  node: Node,
  field: Field,
  value: FieldValue | undefined,
): string {
  const { name, type } = field;
  if (value === undefined) {
    return isOptional(type)
      ? emptyOptional(scope.codegen, type)
      : fail(scope, node, `the literal must list \`${name}\` by name`).code;
  }
  const { part, previous } = value;
  if (part === undefined) {
    return lowerAs(scope, value.node, type);
  }
  return previous === undefined || !isOptional(part.type)
    ? coerce(scope, value.node, part, type)
    : replaceField(scope, node, field, { code: part.code, type: part.type }, previous);
}

/** Whether nobody can tell if, or when, the value from before a spread is computed. */
export function isReplaceable(scope: FunctionScope, { node, part }: FieldValue): boolean {
  return part !== undefined || isPure(scope.codegen.analysis, node);
}

/** The field of a spread struct, or else what the literal had before. */
function replaceField(
  scope: FunctionScope,
  node: Node,
  field: Field,
  { code, type }: Place,
  previous: FieldValue,
): string {
  if (!isReplaceable(scope, previous)) {
    const message = "a later spread can replace this value; store it in a `const` first";
    return fail(scope, previous.node, message).code;
  }
  const held = { code: `${code}.value`, type: valueType(optionalPlace(type)) };
  const other = lowerField(scope, node, field, previous);
  return `(${code}.some ? ${coerce(scope, node, held, field.type)} : ${other})`;
}

function taggedVariant(
  analysis: Analysis,
  { tag, variants }: UnionShape,
  values: RecordDraft["values"],
): Variant | undefined {
  const value =
    tag === undefined
      ? undefined
      : [...values.values()].find(({ key }) => cIdentifier(key) === tag);
  const constant = value && !value.part ? evaluate(analysis, value.node) : undefined;
  return constant === undefined
    ? undefined
    : variants.find(({ tags }) => tags.some((entry) => entry === constant));
}

/** The variant that a literal has the tag of, or else exactly the fields. */
function variantOf(
  { codegen }: FunctionScope,
  { union }: StructType,
  { values, spread }: RecordDraft,
): Variant | undefined {
  if (union === undefined) {
    return undefined;
  }
  const keys = new Set(values.keys());
  const similar = union.variants.filter(({ record }) => hasKeysOf(record, keys));
  const same = similar.find(({ record }) => spread.has(record.name));
  return (
    taggedVariant(codegen.analysis, union, values) ??
    same ??
    (similar.length === 1 ? similar[0] : undefined)
  );
}

function valueOf(property: Node): Node {
  return isSpreadAssignment(property)
    ? property.expression
    : (entryOf(property)?.value ?? property);
}

/** `{ ...e, at: 1 }`, where `e` can be any variant and keeps being that one. */
function lowerCopy(
  scope: FunctionScope,
  [first, ...others]: readonly Node[],
  type: StructType,
): string | undefined {
  const source = first && isSpreadAssignment(first) ? first.expression : undefined;
  const fact = source && scope.codegen.analysis.project.facts.ofNode.get(source);
  if (source === undefined || fact?.kind !== "struct" || fact.union === undefined) {
    return undefined;
  }
  const copy = localName(scope, "copy");
  scope.temporaries.push(`${declare(type, copy)};`);
  const changes = others.map((property) => {
    const entry = entryOf(property);
    const key = entry && propertyKey(entry.name, scope.codegen.analysis);
    const field =
      key === undefined
        ? undefined
        : type.fields.find((common) => keyOf(common) === key && !UNION_RESERVED.has(common.name));
    return entry === undefined || field === undefined
      ? fail(scope, property, "check the variant first; only fields of all variants can change")
          .code
      : `${copy}.${field.name} = ${lowerAs(scope, entry.value, field.type)}`;
  });
  return `(${[`${copy} = ${lowerAs(scope, source, type)}`, ...changes, copy].join(", ")})`;
}

function isVoidFact({ codegen }: FunctionScope, node: Node): boolean {
  return codegen.analysis.project.facts.ofNode.get(unwrap(node))?.kind === "void";
}

/** Whether an excess explicit property is absent (`undefined`/`void`) or has side effects. */
export function isAbsentFieldValue(scope: FunctionScope, node: Node): boolean {
  const { analysis } = scope.codegen;
  return isUndefinedName(analysis, node) || !isPure(analysis, node) || isVoidFact(scope, node);
}

function checkExtraFields(
  scope: FunctionScope,
  fields: readonly Field[],
  values: RecordDraft["values"],
): boolean {
  const keys = new Set(fields.map(keyOf));
  const extra = [...values.values()].filter(
    (value) =>
      value.part === undefined && !keys.has(value.key) && isAbsentFieldValue(scope, value.node),
  );
  for (const value of extra) {
    fail(scope, value.node, `\`${value.key}\` is not a field of this struct`);
  }
  return extra.length > 0;
}

/** The literal, after the code of the spreads that bring some of its fields. */
function literalOf(
  scope: FunctionScope,
  node: ObjectLiteralExpression,
  type: StructType,
  draft: RecordDraft,
): string {
  const variant = variantOf(scope, type, draft);
  if (type.union !== undefined && variant === undefined) {
    const message =
      type.union.tag === undefined
        ? "this object literal does not match any variant of the union"
        : `write \`${type.union.tag}\` as a literal`;
    return fail(scope, node, message).code;
  }
  const { fields } = variant?.record ?? type;
  if (checkExtraFields(scope, fields, draft.values)) {
    return INVALID.code;
  }
  const codes = new Map(
    fields.map((field) => [
      field.name,
      lowerField(scope, node, field, draft.values.get(keyOf(field))),
    ]),
  );
  const literal = `(${type.name}){${fieldList(scope.codegen, type, codes, variant)}}`;
  const setup = draft.sources.map((source) => computeSource(scope, draft, source));
  return setup.length === 0 ? literal : `(${[...setup, literal].join(", ")})`;
}

/** Where the fields of a literal come from; later ones replace those before them. */
export function draftRecord(scope: FunctionScope, node: ObjectLiteralExpression): RecordDraft {
  const draft: RecordDraft = { values: new Map(), sources: [], spread: new Set() };
  for (const property of node.properties) {
    if (isSpreadAssignment(property)) {
      addSpread(scope, draft, property.expression);
    } else {
      addProperty(scope, draft, property);
    }
  }
  return draft;
}

export function lowerRecord(
  scope: FunctionScope,
  node: ObjectLiteralExpression,
  type: StructType,
): string {
  checkOperandOrder(scope, node, node.properties.map(valueOf));
  const copy = type.union && lowerCopy(scope, [...node.properties], type);
  return copy ?? literalOf(scope, node, type, draftRecord(scope, node));
}
