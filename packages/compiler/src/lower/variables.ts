import {
  type BindingElement,
  type Identifier,
  type Node,
  type ObjectBindingPattern,
  SyntaxKind,
  type VariableDeclaration,
  isAsExpression,
  isAwaitExpression,
  isConditionalExpression,
  isIdentifier,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isSpreadAssignment,
  isVariableDeclaration,
} from "tsrs/ast";

import { arraySource, isFusedFilter } from "../analysis/arrays.ts";
import { bodyDescendants } from "../analysis/callbacks.ts";
import { evaluate, isPure, isStaticVariable, typedArrayBytes } from "../analysis/constants.ts";
import {
  bindingElementRef,
  declarationRef,
  elementKey,
  entryOf,
  groupsState,
  isAlias,
  isOptionalArray,
  resolveRef,
} from "../analysis/refs.ts";
import { isLiveCallback } from "../analysis/streams.ts";
import { contains, isArrayNode, isComma, isFunctionNode, unwrap } from "../ast.ts";
import {
  U16,
  countsUsers,
  declare,
  isNumeric,
  isOptional,
  optionalPlace,
  sizedType,
  valueType,
} from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type { CType, Expr, FunctionScope, OptionalExpr, Project, TypeFact } from "../types.ts";
import { createElements } from "./arrays.ts";
import { lowerEffect } from "./assignments.ts";
import { arrayView, byteLengthFrom, lowerLength, viewOf } from "./elements.ts";
import { lowerAs, lowerExpression, memberValue } from "./expressions.ts";
import { requestProperty } from "./http.ts";
import { defineOwned, putValue } from "./managed.ts";
import { evaluatedOnce } from "./optionals.ts";
import { definePointer, defineHeldName } from "./pointers.ts";
import { placeType } from "./sizes.ts";
import {
  fieldOf,
  isPartialOptionalField,
  materializeOptional,
  optionalUnionField,
} from "./unions.ts";
import {
  INVALID,
  capture,
  chooseCode,
  coerce,
  constantExpr,
  fail,
  group,
  localName,
  zeroOf,
} from "./values.ts";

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

const PLACE = /^(?:f->)?[\w.]+$/u;

function ownerNodeOf(element: BindingElement): Node {
  const declaration = element.parent.parent;
  return (
    (isVariableDeclaration(declaration) ? declaration.initializer : undefined) ?? element.parent
  );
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
  const key = elementKey(element, scope.codegen.analysis);
  if (key === undefined) {
    return undefined;
  }
  const ownerNode = ownerNodeOf(element);
  const accessNode = element.name ?? element;
  return (
    partialFieldValue(scope, owner, key, ownerNode, accessNode) ??
    fieldOf(scope, owner, key, ownerNode, accessNode)
  );
}

function fieldAsOptional(scope: FunctionScope, field: Expr): OptionalExpr {
  if (!isOptional(field.type)) {
    return { value: field };
  }
  return PLACE.test(field.code)
    ? {
        isPresent: `${field.code}.some`,
        value: { code: `${field.code}.value`, type: valueType(optionalPlace(field.type)) },
      }
    : evaluatedOnce(scope, field);
}

function optionalFieldValue(
  scope: FunctionScope,
  element: BindingElement,
  owner: Expr,
): OptionalExpr | undefined {
  const key = elementKey(element, scope.codegen.analysis);
  if (key === undefined) {
    return undefined;
  }
  const ownerNode = ownerNodeOf(element);
  const accessNode = element.name ?? element;
  if (owner.type.kind === "struct" && owner.type.union !== undefined) {
    const partial = optionalUnionField(scope, owner, key, ownerNode, accessNode);
    if (partial !== undefined) {
      return partial;
    }
  }
  const field = fieldOf(scope, owner, key, ownerNode, accessNode);
  return field && fieldAsOptional(scope, field);
}

function elementValue(
  scope: FunctionScope,
  element: BindingElement,
  source: () => Expr,
): Expr | undefined {
  const { analysis } = scope.codegen;
  const ref = bindingElementRef(analysis, element);
  const { parent: declaration } = element.parent;
  const owner = isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  return (
    memberValue(scope, ref) ??
    (owner && requestProperty(scope, owner, elementKey(element, analysis))) ??
    fieldValue(scope, element, source())
  );
}

function optionalElementValue(
  scope: FunctionScope,
  element: BindingElement,
  source: () => Expr,
): OptionalExpr | undefined {
  const { analysis } = scope.codegen;
  const ref = bindingElementRef(analysis, element);
  const { parent: declaration } = element.parent;
  const owner = isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  const known =
    memberValue(scope, ref) ??
    (owner && requestProperty(scope, owner, elementKey(element, analysis)));
  return known === undefined
    ? optionalFieldValue(scope, element, source())
    : fieldAsOptional(scope, known);
}

function resolveDefault(
  scope: FunctionScope,
  element: BindingElement,
  field: OptionalExpr,
  target: CType,
): Expr {
  const { initializer } = element;
  if (initializer === undefined || field.isPresent === undefined) {
    return field.value;
  }
  if (field.isPresent === "false") {
    return { code: lowerAs(scope, initializer, target), type: target };
  }
  const present = capture(scope, () => coerce(scope, element, field.value, target));
  const fallback = capture(scope, () => lowerAs(scope, initializer, target));
  return {
    code: chooseCode(scope, target, field.isPresent, present, fallback),
    type: target,
  };
}

/** Keeps a value until the statement ends. */
function storeOwned(scope: FunctionScope, node: Node, type: CType, value: string): string {
  const code = defineOwned(scope, "statement", { name: "source", type, isCounted: true });
  scope.lines.push(`${putValue(scope.codegen, code, { node, type, value })};`);
  return code;
}

function lowerSource(scope: FunctionScope, pattern: ObjectBindingPattern, value: Node): Expr {
  const { analysis } = scope.codegen;
  const target = unwrap(value);
  if (isComma(target)) {
    lowerEffect(scope, target.left);
    return lowerSource(scope, pattern, target.right);
  }
  const isLiteral =
    resolveRef(analysis, target)?.kind === "record" || isConditionalExpression(target);
  const fact = isLiteral ? analysis.project.facts.ofNode.get(pattern) : undefined;
  const type = fact && sizedType(fact);
  return type?.kind === "struct"
    ? { code: lowerAs(scope, value, type), type }
    : lowerExpression(scope, value);
}

function storeSource(scope: FunctionScope, node: Node, expr: Expr): Expr {
  if (expr === INVALID) {
    return INVALID;
  }
  const { code, type } = expr;
  if (countsUsers(scope.codegen.analysis, type)) {
    return { code: storeOwned(scope, node, type, code), type };
  }
  const cName = localName(scope, "source");
  scope.lines.push(`${declare(type, cName)} = ${code};`, `(void)${cName};`);
  return { code: cName, type };
}

function storeNestedSource(scope: FunctionScope, node: Node, expr: Expr): Expr {
  if (expr === INVALID) {
    return INVALID;
  }
  const isSimple = !countsUsers(scope.codegen.analysis, expr.type) && PLACE.test(expr.code);
  return isSimple ? expr : storeSource(scope, node, expr);
}

/** Evaluates the destructured value once, when the first element needs it. */
function sharedSource(
  scope: FunctionScope,
  pattern: ObjectBindingPattern,
  value: Node,
): () => Expr {
  let source: Expr | undefined;
  return () => {
    source ??= storeSource(scope, value, lowerSource(scope, pattern, value));
    return source;
  };
}

function isStaticElement({ codegen }: FunctionScope, element: BindingElement): boolean {
  const { analysis } = codegen;
  const isConstant = element.name !== undefined && evaluate(analysis, element.name) !== undefined;
  return isConstant || isAlias(analysis, element);
}

function lowerDefaultIdentifier(
  scope: FunctionScope,
  element: BindingElement,
  name: Identifier,
  source: () => Expr,
): void {
  const field = optionalElementValue(scope, element, source);
  if (field === undefined) {
    fail(scope, element, "only fields of plain structs can be destructured");
    return;
  }
  const target = variableType(scope, name);
  if (target === undefined) {
    return;
  }
  const resolved = resolveDefault(scope, element, field, target);
  if (resolved !== INVALID) {
    defineLocal(scope, name, target, coerce(scope, element, resolved, target));
  }
}

function lowerIdentifierElement(
  scope: FunctionScope,
  element: BindingElement,
  name: Identifier,
  source: () => Expr,
): void {
  if (isStaticElement(scope, element)) {
    return;
  }
  if (element.initializer !== undefined) {
    lowerDefaultIdentifier(scope, element, name, source);
    return;
  }
  const expr = elementValue(scope, element, source);
  if (expr !== undefined) {
    defineFromValue(scope, name, element, expr);
  } else {
    fail(scope, element, "only fields of plain structs can be destructured");
  }
}

function discardNested(scope: FunctionScope, expr: Expr): void {
  if (expr !== INVALID && !PLACE.test(expr.code)) {
    scope.lines.push(`(void)${group(expr.code)};`);
  }
}

function lowerNestedValue(
  scope: FunctionScope,
  element: BindingElement,
  nested: ObjectBindingPattern,
  field: OptionalExpr,
): void {
  if (nested.elements.length === 0 && element.initializer === undefined) {
    return;
  }
  const resolved = resolveDefault(scope, element, field, field.value.type);
  if (nested.elements.length === 0) {
    discardNested(scope, resolved);
    return;
  }
  const inner = storeNestedSource(scope, element, resolved);
  lowerPattern(scope, nested, () => inner);
}

function lowerNestedElement(
  scope: FunctionScope,
  element: BindingElement,
  nested: ObjectBindingPattern,
  source: () => Expr,
): void {
  const field = optionalElementValue(scope, element, source);
  if (field === undefined || field.value.type.kind !== "struct") {
    if (field?.value !== INVALID) {
      fail(scope, element, "only fields of plain structs can be destructured");
    }
    return;
  }
  lowerNestedValue(scope, element, nested, field);
}

function lowerArrayElement(
  scope: FunctionScope,
  element: BindingElement,
  source: () => Expr,
): void {
  const ref = bindingElementRef(scope.codegen.analysis, element);
  if (ref !== undefined && element.initializer === undefined) {
    definePointer(scope, element, viewOf(scope, element, ref));
    return;
  }
  const field = optionalFieldValue(scope, element, source());
  if (field === undefined) {
    fail(scope, element, "only fields of plain structs can be destructured");
    return;
  }
  defineHeldName(scope, element, resolveDefault(scope, element, field, field.value.type));
}

/** A nested pattern over a compile-time group such as `program.state` or `program.devices`. */
function groupPattern(
  { codegen }: FunctionScope,
  element: BindingElement,
): ObjectBindingPattern | undefined {
  const { name, initializer } = element;
  const isNested = initializer === undefined && name !== undefined && isObjectBindingPattern(name);
  const { analysis } = codegen;
  const isGroup = groupsState(bindingElementRef(analysis, element)) || isAlias(analysis, element);
  return isNested && isGroup ? name : undefined;
}

function lowerBindingTarget(
  scope: FunctionScope,
  element: BindingElement,
  source: () => Expr,
): void {
  const { name } = element;
  if (name !== undefined && isObjectBindingPattern(name)) {
    lowerNestedElement(scope, element, name, source);
  } else if (name !== undefined && isIdentifier(name)) {
    lowerIdentifierElement(scope, element, name, source);
  } else {
    fail(scope, name ?? element, "array destructuring is not supported");
  }
}

function lowerPatternElement(
  scope: FunctionScope,
  element: BindingElement,
  source: () => Expr,
): void {
  if (element.dotDotDotToken !== undefined) {
    fail(scope, element, "rest properties in destructuring are not supported");
    return;
  }
  const nested = groupPattern(scope, element);
  if (nested !== undefined) {
    lowerPattern(scope, nested, source);
  } else if (declarationRef(scope.codegen.analysis, element)?.kind === "arrayPointer") {
    lowerArrayElement(scope, element, source);
  } else {
    lowerBindingTarget(scope, element, source);
  }
}

export function lowerPattern(
  scope: FunctionScope,
  pattern: ObjectBindingPattern,
  source: () => Expr,
): void {
  for (const element of pattern.elements) {
    lowerPatternElement(scope, element, source);
  }
}

function arrayPatternValue(
  scope: FunctionScope,
  key: string | undefined,
  length: Expr,
  bytes: number | undefined,
): Expr | undefined {
  if (key === "length") {
    return length;
  }
  if (bytes === undefined) {
    return undefined;
  }
  if (key === "byteLength") {
    return byteLengthFrom(scope, length, bytes);
  }
  return key === "BYTES_PER_ELEMENT" ? constantExpr(scope, bytes) : undefined;
}

function lowerArrayPatternElement(
  scope: FunctionScope,
  element: BindingElement,
  length: Expr,
  bytes: number | undefined,
): boolean {
  const { name } = element;
  const value = arrayPatternValue(
    scope,
    elementKey(element, scope.codegen.analysis),
    length,
    bytes,
  );
  if (value === undefined || name === undefined || !isIdentifier(name)) {
    const allowed =
      bytes === undefined
        ? "only the `length` of an array can be destructured"
        : "only `length`, `byteLength` and `BYTES_PER_ELEMENT` of a typed array can be destructured";
    fail(scope, element, allowed);
    return false;
  }
  if (isStaticElement(scope, element)) {
    return false;
  }
  defineFromValue(scope, name, element, value);
  return true;
}

/** `const { length, byteLength, BYTES_PER_ELEMENT } = xs` */
function lowerArrayPattern(
  scope: FunctionScope,
  { elements }: ObjectBindingPattern,
  array: Node,
): void {
  const length = lowerLength(scope, array);
  const bytes = typedArrayBytes(scope.codegen.analysis, array);
  let used = false;
  for (const element of elements) {
    used = lowerArrayPatternElement(scope, element, length, bytes) || used;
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
    lowerPattern(scope, name, sharedSource(scope, name, initializer));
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
