import {
  type ArrayLiteralExpression,
  type BinaryExpression,
  type BindingElement,
  type CallExpression,
  type Node,
  type ObjectLiteralExpression,
  type ParameterDeclaration,
  type SourceFile,
  SyntaxKind,
  type VariableDeclaration,
  isArrayLiteralExpression,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isConditionalExpression,
  isElementAccessExpression,
  isExpression,
  isNewExpression,
  isNonNullExpression,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isSpreadElement,
  isVariableDeclaration,
} from "tsrs/ast";

import {
  filledArray,
  isArrayNode,
  isFunctionNode,
  isMemberNode,
  isValueAssignment,
  outermost,
  unwrap,
} from "../ast.ts";
import { isManaged, sizedType } from "../ctypes.ts";
import type { Analysis, ArrayNode, Project, Ref } from "../types.ts";
import { type ArrayCall, arrayCallAt, isInlineCallback, ownerFunction } from "./callbacks.ts";
import { isWrittenAsJson } from "./json.ts";
import {
  assignedPointer,
  entryOf,
  isOptionalArray,
  replacedArray,
  resolveInstance,
  resolveRef,
  sequenceOf,
} from "./refs.ts";
import { returnedValues } from "./results.ts";

/** Stands for all arrays that elements and fields hold, whichever of them that is. */
export function heldArrays({ modules }: Project): SourceFile | undefined {
  const [first] = modules.values();
  return first?.file;
}

function isAsserted(node: Node): boolean {
  const { parent } = node;
  return outermost(node) !== node && (isNonNullExpression(parent) || isAsserted(parent));
}

/** Whether an expression always has an array as its value. */
export function isArrayValue({ facts }: Project, node: Node): boolean {
  const fact = facts.ofNode.get(node);
  return fact?.kind === "sequence" || (fact?.kind === "maybeArray" && isAsserted(node));
}

/** Whether `source` is an expression that reads an array out of another value. */
export function isHeldRead(analysis: Analysis, source: Node): boolean {
  const ref = isExpression(source) ? resolveRef(analysis, source) : undefined;
  return (
    ref?.kind === "arrayPointer" &&
    ref.node === source &&
    source.kind !== SyntaxKind.ConditionalExpression &&
    !isFunctionNode(source)
  );
}

function isOk(callee: Ref | undefined): boolean {
  return callee?.kind === "builtin" && callee.name === "ok";
}

/** Whether a call gets its arguments as values, unlike those that describe the program. */
function takesValues(analysis: Analysis, call: CallExpression): boolean {
  const callee = resolveRef(analysis, call.expression);
  return (
    arrayCallAt(analysis.project, call) !== undefined ||
    filledArray(call) !== undefined ||
    isOk(callee) ||
    callee?.kind === "function"
  );
}

/** Whether an object only groups things that the source names, instead of being a value. */
function isGroup(analysis: Analysis, node: ObjectLiteralExpression): boolean {
  const { parent } = outermost(node);
  if (isPropertyAssignment(parent) && isObjectLiteralExpression(parent.parent)) {
    return isGroup(analysis, parent.parent);
  }
  if (isCallExpression(parent)) {
    return !takesValues(analysis, parent) && !isWrittenAsJson(analysis, node);
  }
  return isVariableDeclaration(parent)
    ? ownerFunction(analysis.project, node) === undefined
    : (isMemberNode(parent) && parent.expression === outermost(node)) || isNewExpression(parent);
}

/** Whether a property belongs to an object that only groups things. */
export function isGroupEntry(analysis: Analysis, { parent }: Node): boolean {
  return isObjectLiteralExpression(parent) && isGroup(analysis, parent);
}

function valuesOf(node: ObjectLiteralExpression): readonly Node[] {
  return node.properties.flatMap((property) => entryOf(property)?.value ?? []);
}

/** Whether `node` is a name for something that the program needs as a value there. */
function isNamedValue(node: Node): boolean {
  const outer = outermost(node);
  const { parent } = outer;
  const isMember =
    (isMemberNode(parent) && parent.expression === outer) || isVariableDeclaration(parent);
  const isName = isExpression(node) && !isObjectLiteralExpression(node) && unwrap(node) === node;
  return isName && !isMember;
}

/** The arrays of an object that the source names; those of an initial state are state fields. */
function namedValues(analysis: Analysis, node: Node): readonly Node[] {
  const { parent } = outermost(node);
  if (isNewExpression(parent) && resolveInstance(analysis, parent, "Program")) {
    return [];
  }
  const ref = isNamedValue(node) ? resolveRef(analysis, node) : undefined;
  return ref?.kind === "record" && !analysis.initialStates.has(ref.node) ? valuesOf(ref.node) : [];
}

const STORED_FROM: Readonly<Record<string, number>> = { push: 0, unshift: 0, fill: 0, splice: 2 };

/** What the callback of `map` returns; an array that it creates by name is built for its caller. */
function mappedValues(analysis: Analysis, callback: Node): readonly Node[] {
  const { project } = analysis;
  const ref = resolveRef(analysis, callback);
  if (ref?.kind !== "function") {
    return [];
  }
  const values = returnedValues(ref.node);
  return isInlineCallback(project, ref.node)
    ? values
    : values.filter((value) => {
        const returned = resolveRef(analysis, value);
        return returned?.kind === "array" && ownerFunction(project, returned.node) !== ref.node;
      });
}

function addedValues(analysis: Analysis, { call, method }: ArrayCall): readonly Node[] {
  const from = STORED_FROM[method];
  if (from !== undefined) {
    const values = call.arguments.slice(from, method === "fill" ? 1 : undefined);
    return values.filter((value) => !isSpreadElement(value));
  }
  const [callback] = call.arguments;
  return method === "map" && callback !== undefined ? mappedValues(analysis, callback) : [];
}

function valuesOfCall(analysis: Analysis, node: CallExpression): readonly Node[] {
  const callee = resolveRef(analysis, node.expression);
  if (filledArray(node) !== undefined || isOk(callee)) {
    return node.arguments.slice(0, 1);
  }
  if (callee?.kind === "function") {
    return node.arguments.filter((_, index) => {
      const param = callee.node.parameters[index];
      return param && isOptionalArray(analysis, param.name);
    });
  }
  const method = arrayCallAt(analysis.project, node);
  return method === undefined ? [] : addedValues(analysis, method);
}

function valuesOfBinary(analysis: Analysis, node: BinaryExpression): readonly Node[] {
  const { left, operatorToken, right } = node;
  if (operatorToken.kind === SyntaxKind.QuestionQuestionToken) {
    return [left, right];
  }
  const target = unwrap(left);
  const isPlace =
    isElementAccessExpression(target) ||
    isPropertyAccessExpression(target) ||
    isOptionalArray(analysis, target);
  const isStored =
    isValueAssignment(operatorToken.kind) &&
    isPlace &&
    assignedPointer(analysis, node) === undefined &&
    replacedArray(analysis, node) === undefined;
  return isStored ? [right] : [];
}

function isOptionalDeclaration(
  node: Node,
): node is VariableDeclaration | ParameterDeclaration | BindingElement {
  return isVariableDeclaration(node) || isParameterDeclaration(node) || isBindingElement(node);
}

function optionalValues(analysis: Analysis, node: Node): readonly Node[] {
  if (
    isFunctionNode(node) &&
    analysis.project.facts.ofFunction.get(node)?.returns.kind === "maybeArray"
  ) {
    return returnedValues(node);
  }
  if (!isOptionalDeclaration(node)) {
    return [];
  }
  const { initializer, name } = node;
  return initializer && name && isOptionalArray(analysis, name) ? [initializer] : [];
}

function literalValues(
  analysis: Analysis,
  node: ArrayLiteralExpression | ObjectLiteralExpression,
): readonly Node[] {
  if (isArrayLiteralExpression(node)) {
    return node.elements.filter((element) => !isSpreadElement(element));
  }
  return isGroup(analysis, node) ? [] : valuesOf(node);
}

/** What `node` puts in elements, fields and optional values. */
function storedValues(analysis: Analysis, node: Node): readonly Node[] {
  if (isArrayLiteralExpression(node) || isObjectLiteralExpression(node)) {
    return isWrittenAsJson(analysis, node) ? [] : literalValues(analysis, node);
  }
  if (isBinaryExpression(node)) {
    return valuesOfBinary(analysis, node);
  }
  if (isCallExpression(node)) {
    return valuesOfCall(analysis, node);
  }
  return [...optionalValues(analysis, node), ...namedValues(analysis, node)];
}

function branches(value: Node): readonly Node[] {
  const target = unwrap(value);
  return isConditionalExpression(target)
    ? [...branches(target.whenTrue), ...branches(target.whenFalse)]
    : [value];
}

/** The arrays that `node` puts in elements and fields, by the expressions that stand for them. */
export function heldValues(analysis: Analysis, node: Node): readonly Node[] {
  const { project } = analysis;
  return storedValues(analysis, node)
    .flatMap(branches)
    .filter((value) => {
      const target = unwrap(value);
      return isArrayNode(target) || isArrayValue(project, target) || isHeldRead(analysis, target);
    });
}

/** Whether elements of the array can keep something on the heap. */
export function hasManagedElements(analysis: Analysis, node: ArrayNode): boolean {
  const element = sequenceOf(analysis, node)?.element;
  const type = element && sizedType(element);
  return type !== undefined && isManaged(type);
}

/** Without a heap, an array only has a place where a name or a state field stands for it. */
export function checkHeld(analysis: Analysis, nodes: readonly Node[]): boolean {
  const { heap, reporter } = analysis;
  const values = heap === undefined ? nodes.flatMap((node) => heldValues(analysis, node)) : [];
  for (const value of values) {
    const message =
      "an array held by another value needs a heap. Set `memory.heap` in panio.config.ts";
    reporter.error(value, "DYNAMIC_ALLOC", message);
  }
  return values.length === 0;
}
