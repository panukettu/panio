import {
  type Expression,
  type Node,
  type ObjectLiteralExpression,
  isSpreadAssignment,
} from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { entryOf, propertyKey } from "../analysis/refs.ts";
import { cIdentifier, declare, sizedType, TAG } from "../ctypes.ts";
import type { CType, Expr, Field, FunctionScope, StructType, Variant } from "../types.ts";
import { lowerAs } from "./expressions.ts";
import { checkOperandOrder } from "./order.ts";
import { fieldList } from "./unions.ts";
import { coerce, fail, group, localName } from "./values.ts";

/** Where a field gets its value: an expression of its own, or a part of a spread struct. */
interface FieldValue {
  readonly node: Node;
  readonly part?: Expr;
}

/** A spread struct that has to be computed before the fields. */
interface SpreadSource {
  readonly name: string;
  readonly type: CType;
  readonly code: string;
}

interface RecordDraft {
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

/** Later fields can replace everything a spread brings, but its expression still runs. */
function computeSource(
  scope: FunctionScope,
  { values }: RecordDraft,
  { name, type, code }: SpreadSource,
): string {
  const isRead = [...values.values()].some(({ part }) => part?.code.startsWith(`${name}.`));
  if (!isRead) {
    return `(void)${group(code)}`;
  }
  scope.temporaries.push(`${declare(type, name)};`);
  return `${name} = ${code}`;
}

function addSpread(scope: FunctionScope, draft: RecordDraft, node: Expression): void {
  const fact = scope.codegen.analysis.project.facts.ofNode.get(node);
  const type = fact && sizedType(fact);
  if (type?.kind !== "struct" || type.role !== "record") {
    fail(scope, node, "only plain structs can be spread");
    return;
  }
  const source = spreadSource(scope, draft, node, type);
  draft.spread.add(type.name);
  for (const { name, type: field } of type.fields) {
    draft.values.set(name, { node, part: { code: `${source}.${name}`, type: field } });
  }
}

function addProperty(scope: FunctionScope, { values }: RecordDraft, property: Node): void {
  const entry = entryOf(property);
  const key = entry && propertyKey(entry.name);
  if (entry === undefined || key === undefined) {
    fail(scope, property, "an object literal must list every field as `name: value`");
  } else {
    values.set(cIdentifier(key), { node: entry.value });
  }
}

function lowerField(
  scope: FunctionScope,
  node: Node,
  { name, type }: Field,
  value: FieldValue | undefined,
): string {
  if (value === undefined) {
    return fail(scope, node, `the literal must list \`${name}\` by name`).code;
  }
  return value.part
    ? coerce(scope, value.node, value.part, type)
    : lowerAs(scope, value.node, type);
}

/** The variant that a literal has the tag of, or else exactly the fields. */
function variantOf(
  { codegen }: FunctionScope,
  { union }: StructType,
  { values, spread }: RecordDraft,
): Variant | undefined {
  const { tag, variants } = union ?? { tag: "", variants: [] };
  const value = values.get(tag);
  const constant = value && !value.part ? evaluate(codegen.analysis, value.node) : undefined;
  const tagged = variants.find(({ tags }) => tags.some((entry) => entry === constant));
  const similar = variants.filter(
    ({ record: { fields } }) =>
      fields.length === values.size && fields.every(({ name }) => values.has(name)),
  );
  const same = similar.find(({ record }) => spread.has(record.name));
  return tagged ?? same ?? (similar.length === 1 ? similar[0] : undefined);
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
    const name = cIdentifier((entry && propertyKey(entry.name)) ?? "");
    const field = type.fields.find((common) => common.name === name && name !== TAG);
    return entry === undefined || field === undefined
      ? fail(scope, property, "check the variant first; only fields of all variants can change")
          .code
      : `${copy}.${name} = ${lowerAs(scope, entry.value, field.type)}`;
  });
  return `(${[`${copy} = ${lowerAs(scope, source, type)}`, ...changes, copy].join(", ")})`;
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
    return fail(scope, node, `write \`${type.union.tag}\` as a literal`).code;
  }
  const { fields } = variant?.record ?? type;
  const codes = new Map(
    fields.map((field) => [
      field.name,
      lowerField(scope, node, field, draft.values.get(field.name)),
    ]),
  );
  const literal = `(${type.name}){${fieldList(type, codes, variant)}}`;
  const setup = draft.sources.map((source) => computeSource(scope, draft, source));
  return setup.length === 0 ? literal : `(${[...setup, literal].join(", ")})`;
}

/** Spreads run in source order, also when later fields replace everything they bring. */
function lowerFields(
  scope: FunctionScope,
  node: ObjectLiteralExpression,
  type: StructType,
): string {
  const draft: RecordDraft = { values: new Map(), sources: [], spread: new Set() };
  for (const property of node.properties) {
    if (isSpreadAssignment(property)) {
      addSpread(scope, draft, property.expression);
    } else {
      addProperty(scope, draft, property);
    }
  }
  return literalOf(scope, node, type, draft);
}

export function lowerRecord(
  scope: FunctionScope,
  node: ObjectLiteralExpression,
  type: StructType,
): string {
  checkOperandOrder(scope, node, node.properties.map(valueOf));
  const copy = type.union && lowerCopy(scope, [...node.properties], type);
  return copy ?? lowerFields(scope, node, type);
}
