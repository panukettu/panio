import {
  type Expression,
  type Node,
  type ObjectLiteralExpression,
  isSpreadAssignment,
} from "typescript/ast";

import { entryOf, propertyKey } from "../analysis/refs.ts";
import { cIdentifier, declare, sizedType } from "../ctypes.ts";
import type { CType, Expr, Field, FunctionScope, StructType } from "../types.ts";
import { lowerAs } from "./expressions.ts";
import { checkOperandOrder } from "./order.ts";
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
  const code = value.part
    ? coerce(scope, value.node, value.part, type)
    : lowerAs(scope, value.node, type);
  return `.${name} = ${code}`;
}

function valueOf(property: Node): Node {
  return isSpreadAssignment(property)
    ? property.expression
    : (entryOf(property)?.value ?? property);
}

/** Spreads run in source order, also when later fields replace everything they bring. */
export function lowerRecord(
  scope: FunctionScope,
  node: ObjectLiteralExpression,
  type: StructType,
): string {
  const draft: RecordDraft = { values: new Map(), sources: [] };
  for (const property of node.properties) {
    if (isSpreadAssignment(property)) {
      addSpread(scope, draft, property.expression);
    } else {
      addProperty(scope, draft, property);
    }
  }
  checkOperandOrder(scope, node, node.properties.map(valueOf));
  const fields = type.fields.map((field) =>
    lowerField(scope, node, field, draft.values.get(field.name)),
  );
  const literal = `(${type.name}){${fields.join(", ")}}`;
  const setup = draft.sources.map((source) => computeSource(scope, draft, source));
  return setup.length === 0 ? literal : `(${[...setup, literal].join(", ")})`;
}
