import {
  type Node,
  type ObjectLiteralExpression,
  isArrayLiteralExpression,
  isAwaitExpression,
  isCallExpression,
  isConditionalExpression,
  isObjectLiteralExpression,
  isSpreadAssignment,
  isSpreadElement,
} from "typescript/ast";

import { arraySource } from "../analysis/arrays.ts";
import { entryOf, resolveRef } from "../analysis/refs.ts";
import { unwrap } from "../ast.ts";
import { headerElement, sizedType } from "../ctypes.ts";
import type { ArraySource, CType, FunctionScope } from "../types.ts";
import { nullishOperands } from "./optionals.ts";
import { canChange, canChangeObject } from "./order.ts";
import { recordsOf } from "./unions.ts";

/** A value in the JSON, and those that run after it. */
interface Leaf {
  readonly node: Node;
  readonly later: readonly Node[];
}

/** The value that a spread takes apart, or else the node itself. */
function contentOf(node: Node): Node {
  return unwrap(isSpreadElement(node) || isSpreadAssignment(node) ? node.expression : node);
}

function valuesOf({ properties }: ObjectLiteralExpression): readonly Node[] {
  return properties.map((property) => entryOf(property)?.value ?? property);
}

function partsOf(node: Node): readonly Node[] | undefined {
  if (isArrayLiteralExpression(node)) {
    return [...node.elements];
  }
  return isObjectLiteralExpression(node) ? valuesOf(node) : undefined;
}

function leavesOf(node: Node, later: readonly Node[]): readonly Leaf[] {
  const target = unwrap(node);
  const choices = isConditionalExpression(target)
    ? [target.whenTrue, target.whenFalse]
    : nullishOperands(target);
  if (choices.length > 1) {
    return choices.flatMap((choice) => leavesOf(choice, later));
  }
  const parts = partsOf(contentOf(target));
  return parts === undefined
    ? [{ node: target, later }]
    : parts.flatMap((part, index) => leavesOf(part, [...parts.slice(index + 1), ...later]));
}

function holdsArray(type: CType): boolean {
  const isArray = headerElement(type) !== undefined;
  const records = type.kind === "struct" ? recordsOf(type) : [];
  return isArray || records.some(({ fields }) => fields.some((field) => holdsArray(field.type)));
}

/** The type of what the JSON gets from a leaf; a spread array only adds its elements. */
function leafType({ codegen }: FunctionScope, node: Node): CType | undefined {
  const fact = codegen.analysis.project.facts.ofNode.get(contentOf(node));
  const type = fact && sizedType(fact);
  return type && isSpreadElement(node) ? headerElement(type) : type;
}

function isObjectChanged(scope: FunctionScope, { node, later }: Leaf): boolean {
  const type = leafType(scope, node);
  const isShared = type !== undefined && holdsArray(type);
  const isObject = type?.kind === "struct" && !isSpreadAssignment(node) && !isSpreadElement(node);
  return (
    (isShared || isObject) &&
    later.some((other) => canChangeObject(scope.codegen, { node, isShared }, other))
  );
}

function isArrayChanged(
  { codegen }: FunctionScope,
  { node, later }: Leaf,
  source: ArraySource,
): boolean {
  const isCreated = isCallExpression(node) && source === node;
  return !isCreated && later.some((other) => canChange(codegen, node, other));
}

function isChanged(scope: FunctionScope, leaf: Leaf): boolean {
  const { analysis } = scope.codegen;
  const content = contentOf(leaf.node);
  const record = resolveRef(analysis, content);
  if (record?.kind === "record") {
    const values = valuesOf(record.node);
    return values.some((node) => isChanged(scope, { node, later: leaf.later }));
  }
  const source = arraySource(resolveRef(analysis, leaf.node));
  if (source !== undefined) {
    return isArrayChanged(scope, leaf, source);
  }
  const isResult = isCallExpression(content) || isAwaitExpression(content);
  return !isResult && isObjectChanged(scope, leaf);
}

/** C computes what is spread before the other values of an object, JavaScript from left to right. */
export function checkSpreadOrder({ codegen }: FunctionScope, node: ObjectLiteralExpression): void {
  const early = node.properties.find((spread, index) => {
    const earlier = node.properties.slice(0, index).filter((entry) => !isSpreadAssignment(entry));
    return (
      isSpreadAssignment(spread) &&
      earlier.some(
        (entry) => canChange(codegen, entry, spread) || canChange(codegen, spread, entry),
      )
    );
  });
  if (early !== undefined) {
    const message =
      "what is spread here runs before the values in front of it; store those in a `const` first";
    codegen.analysis.reporter.error(early, "EVALUATION_ORDER", message);
  }
}

/** JavaScript writes arrays and objects after it has computed everything, C as soon as it can. */
export function checkJsonOrder(scope: FunctionScope, node: Node): void {
  const changed = leavesOf(node, []).find((leaf) => isChanged(scope, leaf));
  if (changed !== undefined) {
    const message =
      "a later value of this JSON can change this one; store the later one in a `const` first";
    scope.codegen.analysis.reporter.error(changed.node, "EVALUATION_ORDER", message);
  }
}
