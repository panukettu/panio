import {
  type BindingElement,
  type Identifier,
  type Node,
  type ObjectBindingPattern,
  SyntaxKind,
  type VariableDeclaration,
  isAsExpression,
  isAwaitExpression,
  isIdentifier,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isSpreadAssignment,
  isVariableDeclaration,
} from "tsrs/ast";

import { arraySource, isFusedFilter } from "../analysis/arrays.ts";
import { bodyDescendants } from "../analysis/callbacks.ts";
import { evaluate, isPure, isStaticVariable } from "../analysis/constants.ts";
import {
  bindingElementRef,
  declarationRef,
  entryOf,
  groupsState,
  isAlias,
  isOptionalArray,
  propertyKey,
  resolveRef,
} from "../analysis/refs.ts";
import { isLiveCallback } from "../analysis/streams.ts";
import { contains, isArrayNode, isFunctionNode, unwrap } from "../ast.ts";
import { U16, countsUsers, declare, isNumeric } from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type { CType, Expr, FunctionScope, Project, TypeFact } from "../types.ts";
import { createElements } from "./arrays.ts";
import { lowerEffect } from "./assignments.ts";
import { arrayView, lowerLength, viewOf } from "./elements.ts";
import { lowerAs, lowerExpression, memberValue } from "./expressions.ts";
import { requestProperty } from "./http.ts";
import { defineOwned, putValue } from "./managed.ts";
import { definePointer, defineHeldName } from "./pointers.ts";
import { placeType } from "./sizes.ts";
import {
  fieldOf,
  isPartialOptionalField,
  materializeOptional,
  optionalUnionField,
} from "./unions.ts";
import { INVALID, coerce, fail, localName, zeroOf } from "./values.ts";

const LEXICAL_SCOPES = new Set([
  SyntaxKind.ArrowFunction,
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.FunctionExpression,
  SyntaxKind.Block,
  SyntaxKind.ForStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.CaseClause,
  SyntaxKind.DefaultClause,
  SyntaxKind.SourceFile,
]);

const LOOPS = new Set([
  SyntaxKind.ForStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
]);

/** A place in the source where the task pauses. */
interface Pause {
  readonly node: Node;
  /** Where the code goes on. */
  readonly end: number;
}

/** The head of a response goes out before the function runs that writes the rest, and a condition is
 * only checked after a pause. */
function pauseAt(project: Project, node: Node): readonly Pause[] {
  if (isAwaitExpression(node)) {
    return [{ node, end: node.end }];
  }
  const startsPaused =
    isFunctionNode(node) && (isLiveCallback(project, node) || project.facts.conditions.has(node));
  return startsPaused ? [{ node, end: node.pos }] : [];
}

/** Whether `use` can run after the task resumed from a pause, directly or in the next iteration. */
function canFollow(use: Node, { node, end }: Pause, loops: readonly Node[]): boolean {
  const isShared = loops.some((loop) => contains(loop, use) && contains(loop, node));
  return isShared || use.pos >= end;
}

/** C locals are lost when a task pauses, so variables read after an `await` live in the frame. */
function outlivesAwait({ codegen }: FunctionScope, declaration: Node): boolean {
  const { project } = codegen.analysis;
  let owner = declaration.parent;
  while (!LEXICAL_SCOPES.has(owner.kind)) {
    owner = owner.parent;
  }
  const nodes = [owner, ...bodyDescendants(project, owner)];
  const loops = nodes.filter(({ kind }) => LOOPS.has(kind));
  const pauses = nodes
    .filter(({ pos }) => pos >= declaration.end)
    .flatMap((node) => pauseAt(project, node));
  const uses = nodes.filter(isIdentifier).filter((name) => {
    const binding = resolveBinding(project, name);
    return binding?.kind === "declaration" && binding.node === declaration;
  });
  return uses
    .filter((name) => name.parent !== declaration)
    .some((use) => pauses.some((pause) => canFollow(use, pause, loops)));
}

/** Stores a value that nothing has to give back, and returns the code of its variable. */
function storeLocal(scope: FunctionScope, name: Identifier, type: CType, value: string): string {
  const { frameFields, lines, unit } = scope;
  const cName = localName(scope, name.text);
  if (unit?.suspends === true && outlivesAwait(scope, name.parent)) {
    frameFields.push({ name: cName, type });
    lines.push(`f->${cName} = ${value};`);
    return `f->${cName}`;
  }
  lines.push(`${declare(type, cName)} = ${value};`, `(void)${cName};`);
  return cName;
}

/** Stores a value that the block gives back when it ends. */
function ownLocal(scope: FunctionScope, name: Identifier, type: CType, value: string): string {
  const code = defineOwned(scope, "block", { name: name.text, type, isCounted: true });
  scope.lines.push(`${putValue(scope.codegen, code, { node: name, type, value })};`);
  return code;
}

/** Declares a variable for a value that is already lowered to its type. */
export function defineLocal(
  scope: FunctionScope,
  name: Identifier,
  type: CType,
  value: string,
): void {
  const define = countsUsers(scope.codegen.analysis, type) ? ownLocal : storeLocal;
  scope.locals.set(name.parent, { code: define(scope, name, type, value), type });
}

/** Whether the source names the type: `const x: u8 = ...` or `const x = ... as u8`. */
function isAnnotated({ parent }: Identifier): boolean {
  if (!isVariableDeclaration(parent) && !isParameterDeclaration(parent)) {
    return false;
  }
  const { type, initializer } = parent;
  return type !== undefined || (initializer !== undefined && isAsExpression(initializer));
}

function describeFact(fact: TypeFact | undefined): string {
  if (fact?.kind === "sequence") {
    return "must always name the same array; use `const`, and an array that is written there or has a name";
  }
  const text = fact?.kind === "unsupported" ? fact.text : "void";
  return `has type \`${text}\`, which has no fixed-size C layout`;
}

function variableType(scope: FunctionScope, name: Identifier): CType | undefined {
  const { codegen, unit } = scope;
  const fact = codegen.analysis.project.facts.ofNode.get(name);
  const source = { node: name.parent, key: unit?.key ?? "", isAnnotated: isAnnotated(name) };
  const type = fact && placeType(codegen, { ...source, fact });
  if (type === undefined || type.kind === "void") {
    fail(scope, name, `\`${name.text}\` ${describeFact(fact)}`);
    return undefined;
  }
  return type;
}

/** Declares a variable that starts with a value which is already lowered. */
export function defineFromValue(
  scope: FunctionScope,
  name: Identifier,
  node: Node,
  value: Expr,
): void {
  const type = variableType(scope, name);
  if (type !== undefined && value !== INVALID) {
    defineLocal(scope, name, type, coerce(scope, node, value, type));
  }
}

function isNumberResult(fact: TypeFact | undefined): boolean {
  return (
    fact?.kind === "struct" &&
    fact.role === "result" &&
    fact.fields.some((field) => field.name === "value" && isNumeric(field.type))
  );
}

/** A driver knows the size of the number in its `Result`, which TypeScript can only guess. */
function isMeasured({ codegen }: FunctionScope, name: Identifier, value: Node): boolean {
  const fact = codegen.analysis.project.facts.ofNode.get(name);
  return isNumberResult(fact) && !isAnnotated(name) && isAwaitExpression(unwrap(value));
}

function lowerNamed(scope: FunctionScope, name: Identifier, value: Node | undefined): void {
  if (value !== undefined && isMeasured(scope, name, value)) {
    const { code, type } = lowerExpression(scope, value);
    defineLocal(scope, name, type, code);
    return;
  }
  const type = variableType(scope, name);
  if (type !== undefined) {
    const code = value === undefined ? zeroOf(scope.codegen, type) : lowerAs(scope, value, type);
    defineLocal(scope, name, type, code);
  }
}

/* ---- Destructuring ---- */

/** `undefined` for elements with a default value, which the device does not support. */
function elementKey({ propertyName, name, initializer }: BindingElement): string | undefined {
  const key = propertyName ?? name;
  return key && initializer === undefined ? propertyKey(key) : undefined;
}

function partialFieldValue(
  scope: FunctionScope,
  owner: Expr,
  key: string,
  ownerNode: Node,
  accessNode: Node,
): Expr | undefined {
  if (owner.type.kind !== "struct") {
    return undefined;
  }
  const accessFact = scope.codegen.analysis.project.facts.ofNode.get(unwrap(accessNode));
  const optional = isPartialOptionalField(owner.type, key, accessFact)
    ? optionalUnionField(scope, owner, key, ownerNode, accessNode)
    : undefined;
  return optional && materializeOptional(scope.codegen, optional);
}

function fieldValue(scope: FunctionScope, element: BindingElement, owner: Expr): Expr | undefined {
  const key = elementKey(element);
  if (key === undefined) {
    return undefined;
  }
  const declaration = element.parent.parent;
  const ownerNode =
    (isVariableDeclaration(declaration) ? declaration.initializer : undefined) ?? declaration;
  const accessNode = element.name ?? element;
  return (
    partialFieldValue(scope, owner, key, ownerNode, accessNode) ??
    fieldOf(scope, owner, key, ownerNode, accessNode)
  );
}

function elementValue(
  scope: FunctionScope,
  element: BindingElement,
  source: () => Expr,
): Expr | undefined {
  const ref = bindingElementRef(scope.codegen.analysis, element);
  const { parent: declaration } = element.parent;
  const owner = isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  return (
    memberValue(scope, ref) ??
    (owner && requestProperty(scope, owner, elementKey(element))) ??
    fieldValue(scope, element, source())
  );
}

/** Keeps a value until the statement ends. */
function storeOwned(scope: FunctionScope, node: Node, type: CType, value: string): string {
  const code = defineOwned(scope, "statement", { name: "source", type, isCounted: true });
  scope.lines.push(`${putValue(scope.codegen, code, { node, type, value })};`);
  return code;
}

/** Evaluates the destructured value once, when the first element needs it. */
function sharedSource(scope: FunctionScope, value: Node): () => Expr {
  let source: Expr | undefined;
  return () => {
    if (source === undefined) {
      const { code, type } = lowerExpression(scope, value);
      if (countsUsers(scope.codegen.analysis, type)) {
        source = { code: storeOwned(scope, value, type, code), type };
        return source;
      }
      const cName = localName(scope, "source");
      scope.lines.push(`${declare(type, cName)} = ${code};`);
      source = { code: cName, type };
    }
    return source;
  };
}

function isStaticElement({ codegen }: FunctionScope, element: BindingElement): boolean {
  const { analysis } = codegen;
  const isConstant = element.name !== undefined && evaluate(analysis, element.name) !== undefined;
  return isConstant || isAlias(analysis, element);
}

function lowerElement(scope: FunctionScope, element: BindingElement, source: () => Expr): void {
  const isStatic = isStaticElement(scope, element);
  const expr = isStatic ? undefined : elementValue(scope, element, source);
  if (expr !== undefined && element.name !== undefined && isIdentifier(element.name)) {
    defineFromValue(scope, element.name, element, expr);
  } else if (!isStatic) {
    fail(scope, element, "only fields of plain structs can be destructured, one level at a time");
  }
}

function lowerArrayElement(
  scope: FunctionScope,
  element: BindingElement,
  source: () => Expr,
): void {
  const ref = bindingElementRef(scope.codegen.analysis, element);
  const held = ref ? undefined : fieldValue(scope, element, source());
  if (held === undefined) {
    definePointer(scope, element, viewOf(scope, element, ref));
  } else {
    defineHeldName(scope, element, held);
  }
}

/** The `{ isOn }` in `const { led: { isOn } } = program.state` */
function groupPattern(
  { codegen }: FunctionScope,
  element: BindingElement,
): ObjectBindingPattern | undefined {
  const { name } = element;
  const isNested = name !== undefined && isObjectBindingPattern(name);
  return isNested && groupsState(bindingElementRef(codegen.analysis, element)) ? name : undefined;
}

export function lowerPattern(
  scope: FunctionScope,
  pattern: ObjectBindingPattern,
  source: () => Expr,
): void {
  const { analysis } = scope.codegen;
  for (const element of pattern.elements) {
    const nested = groupPattern(scope, element);
    if (nested !== undefined) {
      lowerPattern(scope, nested, source);
    } else if (declarationRef(analysis, element)?.kind === "arrayPointer") {
      lowerArrayElement(scope, element, source);
    } else {
      lowerElement(scope, element, source);
    }
  }
}

/** `const { length } = xs` */
function lowerArrayPattern(
  scope: FunctionScope,
  { elements }: ObjectBindingPattern,
  array: Node,
): void {
  const length = lowerLength(scope, array);
  let used = false;
  for (const element of elements) {
    const { name } = element;
    if (elementKey(element) !== "length" || name === undefined || !isIdentifier(name)) {
      fail(scope, element, "only the `length` of an array can be destructured");
    } else if (!isStaticElement(scope, element)) {
      defineFromValue(scope, name, element, length);
      used = true;
    }
  }
  if (!used) {
    scope.lines.push(`(void)${length.code};`);
  }
}

function lowerDestructuring(
  scope: FunctionScope,
  { name, initializer }: VariableDeclaration,
): void {
  if (!isObjectBindingPattern(name) || initializer === undefined) {
    fail(scope, name, "array destructuring is not supported");
  } else if (arraySource(resolveRef(scope.codegen.analysis, initializer)) !== undefined) {
    lowerArrayPattern(scope, name, initializer);
  } else if (name.elements.length > 0) {
    lowerPattern(scope, name, sharedSource(scope, initializer));
  } else if (!isPure(scope.codegen.analysis, initializer)) {
    lowerEffect(scope, initializer);
  }
}

/** Runs the code in the value of a variable that only names what the value stands for. */
function runAlias(scope: FunctionScope, node: Node): void {
  const { analysis } = scope.codegen;
  const target = unwrap(node);
  if (arraySource(resolveRef(analysis, target)) !== undefined) {
    arrayView(scope, target);
    return;
  }
  if (!isObjectLiteralExpression(target)) {
    lowerEffect(scope, target);
    return;
  }
  for (const property of target.properties) {
    const value = isSpreadAssignment(property) ? property.expression : entryOf(property)?.value;
    if (value !== undefined && !isPure(analysis, value)) {
      runAlias(scope, value);
    }
  }
}

/** A name for a new array, or for the number of its elements if that is all that is read. */
function lowerNewArray(scope: FunctionScope, name: Identifier, value: Node): boolean {
  const { analysis } = scope.codegen;
  if (isFusedFilter(analysis, value)) {
    defineLocal(scope, name, U16, lowerLength(scope, value).code);
    return true;
  }
  if (!isArrayNode(value) || isOptionalArray(analysis, name)) {
    return false;
  }
  createElements(scope, value);
  return true;
}

/** A variable that holds a value, or that only names an array or another object. */
function lowerIdentifier(scope: FunctionScope, node: VariableDeclaration, name: Identifier): void {
  const { analysis } = scope.codegen;
  const { initializer } = node;
  if (initializer !== undefined && lowerNewArray(scope, name, unwrap(initializer))) {
    return;
  }
  if (isStaticVariable(analysis, node)) {
    return;
  }
  if (initializer !== undefined && isAlias(analysis, node)) {
    runAlias(scope, initializer);
  } else {
    lowerNamed(scope, name, initializer);
  }
}

export function lowerVariable(scope: FunctionScope, node: VariableDeclaration): void {
  const { name, initializer } = node;
  if (!isIdentifier(name)) {
    lowerDestructuring(scope, node);
  } else if (declarationRef(scope.codegen.analysis, node)?.kind === "arrayPointer") {
    definePointer(scope, node, initializer && arrayView(scope, initializer));
  } else {
    lowerIdentifier(scope, node, name);
  }
}
