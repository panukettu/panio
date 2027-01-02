import type { BusKind } from "@0xp/panio/hal";
import {
  type BinaryExpression,
  type BindingElement,
  type CallExpression,
  type ComputedPropertyName,
  type ConditionalExpression,
  type ElementAccessExpression,
  type Expression,
  type Identifier,
  type NewExpression,
  type Node,
  type ObjectLiteralExpression,
  type ParameterDeclaration,
  type PropertyAssignment,
  type PropertyName,
  type ShorthandPropertyAssignment,
  SyntaxKind,
  type VariableDeclaration,
  type VoidExpression,
  isArrowFunction,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isComputedPropertyName,
  isConditionalExpression,
  isElementAccessExpression,
  isEnumDeclaration,
  isExpression,
  isIdentifier,
  isNewExpression,
  isNoSubstitutionTemplateLiteral,
  isNumericLiteral,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isReturnStatement,
  isShorthandPropertyAssignment,
  isSourceFile,
  isSpreadAssignment,
  isStringLiteral,
  isVariableDeclaration,
  isVoidExpression,
} from "tsrs/ast";

import { getPinByName } from "#boards";

import {
  type MemberNode,
  type NodeHandlers,
  enclosingFunction,
  filledArray,
  handle,
  isArrayNode,
  isBranch,
  isComma,
  isConst,
  isCreatedArray,
  isFunctionNode,
  isListed,
  isMemberNode,
  outermost,
  unwrap,
} from "../ast.ts";
import { resolveBinding } from "../scope.ts";
import type {
  Analysis,
  ArrayNode,
  ArrayParamRef,
  ArrayPointer,
  ArrayPointerRef,
  ArrayRef,
  ArraySource,
  BuiltinRef,
  Constant,
  FunctionNode,
  InstanceRef,
  MemberRef,
  PanioExport,
  ProgramPartRef,
  Project,
  RadioKind,
  Ref,
  SequenceFact,
  TypeFact,
  ValueDeclaration,
} from "../types.ts";
import { arraySource } from "./arrays.ts";
import { type ArrayCall, COPYING_METHODS, IN_PLACE_METHODS, arrayCallAt } from "./callbacks.ts";
import { evaluate, isPure } from "./constants.ts";
import { heldArrays, isArrayValue, isGroupEntry } from "./held.ts";
import { readsBytes } from "./radios.ts";
import { returnedArray, returnsArrays } from "./results.ts";
import { arraysFor } from "./usage.ts";

type ArrayOwner = VariableDeclaration | PropertyAssignment | ParameterDeclaration;

const BUS_NAME = /^(?<bus>i2c|spi|uart)(?<id>\d+)$/u;

function isBusKind(name: string | undefined): name is BusKind {
  return name === "i2c" || name === "spi" || name === "uart";
}

/** The value of `key` in an object literal; for `{ key }` shorthand, the name itself. */
export function recordProperty(
  node: ObjectLiteralExpression,
  key: string,
  analysis: Analysis,
): Node | undefined {
  let found: Node | undefined;
  for (const property of node.properties) {
    const entry = entryOf(property);
    if (entry !== undefined && propertyKey(entry.name, analysis) === key) {
      found = entry.value;
    }
  }
  return found;
}

/** `name: value` or `name` in an object literal. */
export interface Entry {
  readonly node: PropertyAssignment | ShorthandPropertyAssignment;
  readonly name: PropertyName;
  readonly value: Node;
}

/** `undefined` for spreads and methods. */
export function entryOf(property: Node): Entry | undefined {
  if (isPropertyAssignment(property)) {
    return { node: property, name: property.name, value: property.initializer };
  }
  return isShorthandPropertyAssignment(property)
    ? { node: property, name: property.name, value: property.name }
    : undefined;
}

/** Property key stringification for compile-time constant string or integer keys. */
export function constantKey(value: Constant | undefined): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  return typeof value === "number" && Number.isSafeInteger(value) ? String(value) : undefined;
}

function computedKey(analysis: Analysis, node: ComputedPropertyName): string | undefined {
  const { resolving } = analysis;
  if (resolving.has(node)) {
    return undefined;
  }
  resolving.add(node);
  const key = constantKey(evaluate(analysis, node.expression));
  resolving.delete(node);
  return key;
}

export function staticPropertyKey(name: Node): string | undefined {
  if (isIdentifier(name) || isStringLiteral(name) || isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  return isNumericLiteral(name) ? constantKey(Number(name.text.replaceAll("_", ""))) : undefined;
}

export function propertyKey(name: Node, analysis: Analysis): string | undefined {
  return (
    staticPropertyKey(name) ??
    (isComputedPropertyName(name) ? computedKey(analysis, name) : undefined)
  );
}

export function elementKey(
  { dotDotDotToken, propertyName, name }: BindingElement,
  analysis: Analysis,
): string | undefined {
  const key = propertyName ?? name;
  return dotDotDotToken === undefined && key !== undefined ? propertyKey(key, analysis) : undefined;
}

/** Whether `node` is an array or optional array expression, whose numeric `[i]` indexes elements. */
export function isArrayOwner(analysis: Analysis, node: Node): boolean {
  const target = unwrap(node);
  const fact = analysis.project.facts.ofNode.get(target);
  if (fact?.kind === "sequence" || fact?.kind === "maybeArray") {
    return true;
  }
  return arraySource(resolveRef(analysis, target)) !== undefined;
}

/** The compile-time member key of `a.b` or `a[CONST_KEY]`, or `undefined` for array/dynamic indices. */
export function accessKey(analysis: Analysis, node: Node): string | undefined {
  if (isPropertyAccessExpression(node)) {
    return node.name.text;
  }
  if (!isElementAccessExpression(node)) {
    return undefined;
  }
  const value = evaluate(analysis, node.argumentExpression);
  if (typeof value === "number" && isArrayOwner(analysis, node.expression)) {
    return undefined;
  }
  return constantKey(value);
}

/** Whether `node` is an element access that indexes an array (or uses a non-constant key). */
export function isArrayIndex(analysis: Analysis, node: Node): node is ElementAccessExpression {
  return isElementAccessExpression(node) && accessKey(analysis, node) === undefined;
}

/** Unwraps `.k` and `[CONST_KEY]` chains down to their root expression. */
export function memberRoot(analysis: Analysis, node: Node): Node {
  let current = node;
  while (isMemberNode(current) && accessKey(analysis, current) !== undefined) {
    current = unwrap(current.expression);
  }
  return current;
}

function externalRef({ module, name }: PanioExport): Ref {
  if (module === "@0xp/panio/board") {
    return { kind: "board" };
  }
  return { kind: "builtin", name };
}

function instanceRef(analysis: Analysis, node: NewExpression): Ref | undefined {
  const created = literalRef(node);
  if (created !== undefined) {
    return created;
  }
  const constructed = resolveRef(analysis, node.expression);
  return constructed?.kind === "builtin" || constructed?.kind === "global"
    ? { kind: "instance", className: constructed.name, node }
    : undefined;
}

function isRadio(name: string): name is RadioKind {
  return name === "wifi" || name === "ble";
}

function boardMember({ project }: Analysis, name: string): Ref | undefined {
  if (name === "pins") {
    return { kind: "pins" };
  }
  if (isRadio(name)) {
    return project.board.wireless.includes(name) ? { kind: "radio", radio: name } : undefined;
  }
  const { bus, id } = BUS_NAME.exec(name)?.groups ?? {};
  const isWired = isBusKind(bus) && project.board.buses[bus].some((port) => port.id === Number(id));
  return isWired ? { kind: "bus", bus, id: Number(id) } : undefined;
}

function pinMember({ project }: Analysis, name: string): Ref | undefined {
  const pin = getPinByName(project.board, name);
  return pin && { kind: "pin", pin };
}

/** What the source has for `key` in `new Program(board, { [key]: ... })`. */
export function configValue(
  analysis: Analysis,
  program: NewExpression,
  key: ProgramPartRef["kind"] | "persist",
): Node | undefined {
  const argument = program.arguments?.[1];
  const config = argument && resolveRef(analysis, argument);
  return config?.kind === "record" ? recordProperty(config.node, key, analysis) : undefined;
}

/** The object literal passed as `new Program(board, { [key]: ... })`. */
export function programConfig(
  analysis: Analysis,
  program: NewExpression,
  key: ProgramPartRef["kind"],
): ObjectLiteralExpression | undefined {
  const value = configValue(analysis, program, key);
  const section = value && resolveRef(analysis, value);
  return section?.kind === "record" ? section.node : undefined;
}

function instanceMember(owner: InstanceRef, name: string): Ref {
  const isPart = owner.className === "Program" && (name === "state" || name === "devices");
  return isPart ? { kind: name, program: owner.node } : { kind: "member", owner, name };
}

function namedValue(
  analysis: Analysis,
  record: ObjectLiteralExpression | undefined,
  name: string,
): Ref | undefined {
  const value = record && recordProperty(record, name, analysis);
  return value && resolveRef(analysis, value);
}

function pointerTo(node: ArrayPointer): ArrayPointerRef {
  return { kind: "arrayPointer", node };
}

/** The state field that starts with `array`, if it only keeps a pointer to what it holds. */
export function dynamicField(analysis: Analysis, array: ArrayNode): PropertyAssignment | undefined {
  const { heap } = analysis;
  const { parent } = outermost(array);
  const isDynamic = heap?.fields.has(parent) === true || heap?.arrays.has(array) === true;
  return isDynamic && isPropertyAssignment(parent) && isGroupEntry(analysis, parent)
    ? parent
    : undefined;
}

/** Whether the members of `ref` are state fields, or groups of them. */
export function groupsState(ref: Ref | undefined): boolean {
  return ref?.kind === "state" || ref?.kind === "stateGroup";
}

/** The name of the state field that is `key` in `group`. */
export function statePath(group: string | undefined, key: string): string {
  return group === undefined ? key : `${group}.${key}`;
}

/**
 * A state field with an array stands for that array and one with an object for the fields in it, any
 * other for the value it holds.
 */
function stateMember(
  analysis: Analysis,
  fields: ObjectLiteralExpression | undefined,
  key: string,
  group?: string,
): Ref {
  const name = statePath(group, key);
  const value = fields && recordProperty(fields, key, analysis);
  const created = value && unwrap(value);
  if (created !== undefined && isObjectLiteralExpression(created)) {
    return { kind: "stateGroup", name, node: created };
  }
  if (created === undefined || !isArrayNode(created)) {
    return { kind: "stateField", name };
  }
  const field = dynamicField(analysis, created);
  return field === undefined ? { kind: "array", node: created } : pointerTo(field);
}

export function isResponse(ref: Ref | undefined): ref is BuiltinRef {
  return ref?.kind === "builtin" && ref.name === "Response";
}

function objectMember(owner: Ref, name: string): Ref | undefined {
  if (owner.kind === "instance") {
    return instanceMember(owner, name);
  }
  return owner.kind === "global" || owner.kind === "member" || isResponse(owner)
    ? { kind: "member", owner, name }
    : undefined;
}

export function memberOf(analysis: Analysis, owner: Ref, name: string): Ref | undefined {
  switch (owner.kind) {
    case "board": {
      return boardMember(analysis, name);
    }
    case "pins": {
      return pinMember(analysis, name);
    }
    case "state": {
      return stateMember(analysis, programConfig(analysis, owner.program, "state"), name);
    }
    case "stateGroup": {
      return stateMember(analysis, owner.node, name, owner.name);
    }
    case "devices": {
      return namedValue(analysis, programConfig(analysis, owner.program, "devices"), name);
    }
    case "record": {
      return namedValue(analysis, owner.node, name);
    }
    default: {
      return objectMember(owner, name);
    }
  }
}

/** What the pattern around `node` takes apart, which a `let` only names for as long as that takes. */
export function bindingSource(analysis: Analysis, node: BindingElement): Ref | undefined {
  const declaration = node.parent.parent;
  const isLet = isVariableDeclaration(declaration) && !isConst(declaration);
  const value = isLet ? declaration.initializer : undefined;
  const ref = value && resolveRef(analysis, value);
  return groupsState(ref) ? ref : declarationRef(analysis, declaration);
}

function isMissingMember(owner: Ref, member: Ref | undefined): boolean {
  const isUndefined = member?.kind === "global" && member.name === "undefined";
  const isAbsent = member === undefined || isUndefined;
  return isAbsent && owner.kind === "record" && !owner.node.properties.some(isSpreadAssignment);
}

export function bindingElementRef(analysis: Analysis, node: BindingElement): Ref | undefined {
  if (node.dotDotDotToken !== undefined) {
    return undefined;
  }
  const owner = bindingSource(analysis, node);
  const key = node.propertyName ?? node.name;
  const name = key && propertyKey(key, analysis);
  if (owner === undefined || name === undefined) {
    return undefined;
  }
  const member = memberOf(analysis, owner, name);
  return node.initializer !== undefined && isMissingMember(owner, member)
    ? resolveRef(analysis, node.initializer)
    : member;
}

export function isUndefinedName(analysis: Analysis, node: Node): boolean {
  const ref = resolveRef(analysis, node);
  return ref?.kind === "global" && ref.name === "undefined";
}

/** The property of an instance that is a number, which a variable copies. */
const VALUE_PROPERTIES: Readonly<Record<string, string>> = {
  Channel: "length",
  NeoPixel: "count",
  Stepper: "stepsPerRev",
};

function isValueProperty({ owner, name }: MemberRef): boolean {
  if (owner.kind === "instance") {
    return VALUE_PROPERTIES[owner.className] === name;
  }
  return (
    owner.kind === "member" && owner.name === "canvas" && (name === "width" || name === "height")
  );
}

/** A variable holds a copy of a value, but can give a device or event another name. */
function aliased(ref: Ref | undefined, declaration: Node): Ref | undefined {
  if (ref === undefined || ref.kind === "stateField" || ref.kind === "enum") {
    return undefined;
  }
  const isCopy =
    (ref.kind === "member" && isValueProperty(ref)) ||
    (ref.kind === "record" && enclosingFunction(declaration) !== undefined);
  return isCopy ? undefined : ref;
}

export function isDeclaredConst(node: BindingElement | VariableDeclaration): boolean {
  let current: Node = node;
  while (isBindingElement(current)) {
    current = current.parent.parent;
  }
  return isVariableDeclaration(current) && isConst(current);
}

/** A name keeps what a pointer stands for when it gets it, and a `let` can get another array. */
function namedRef(
  { heap }: Analysis,
  ref: Ref | undefined,
  node: BindingElement | VariableDeclaration,
): Ref | undefined {
  const isAssignable = heap !== undefined && !isDeclaredConst(node);
  const isPointer = isAssignable ? arraySource(ref) !== undefined : ref?.kind === "arrayPointer";
  return isPointer ? pointerTo(node) : ref;
}

/** Whether `node` can read an array out of a value; without a heap, only what arrives holds one. */
function canReadHeld({ project, heap, readsLists }: Analysis, node: Node): boolean {
  const isField = isMemberNode(node) || isBindingElement(node);
  return heap !== undefined || (isField && (readsLists || project.facts.receives.size > 0));
}

/** A name for an array that comes out of another value, such as the variable of a `for` loop. */
function heldName(analysis: Analysis, node: BindingElement | VariableDeclaration): Ref | undefined {
  const { name } = node;
  const isArray =
    name !== undefined &&
    isIdentifier(name) &&
    analysis.project.facts.ofNode.get(name)?.kind === "sequence";
  return isArray && canReadHeld(analysis, node) ? pointerTo(node) : undefined;
}

/** Whether a variable can get another array, which needs a heap. */
function isAssignableArray({ project, heap }: Analysis, node: VariableDeclaration): boolean {
  const isArray = project.facts.ofNode.get(node.name)?.kind === "sequence";
  return heap !== undefined && isArray && !isConst(node) && isIdentifier(node.name);
}

function variableRef(analysis: Analysis, node: VariableDeclaration): Ref | undefined {
  const { resolving } = analysis;
  if (isAssignableArray(analysis, node)) {
    return pointerTo(node);
  }
  if (node.initializer === undefined) {
    return heldName(analysis, node);
  }
  if (!isConst(node) || resolving.has(node) || isOptionalArray(analysis, node.name)) {
    return undefined;
  }
  resolving.add(node);
  const ref = aliased(resolveRef(analysis, node.initializer), node);
  resolving.delete(node);
  return namedRef(analysis, ref, node);
}

export function isOptionalArray({ project }: Analysis, node: Node): boolean {
  return project.facts.ofNode.get(node)?.kind === "maybeArray";
}

function parameterRef({ project }: Analysis, node: ParameterDeclaration): Ref | undefined {
  const isArray = project.facts.ofNode.get(node.name)?.kind === "sequence";
  return isArray ? { kind: "arrayParam", node } : undefined;
}

export function declarationRef(analysis: Analysis, node: Node): Ref | undefined {
  if (isVariableDeclaration(node)) {
    return variableRef(analysis, node);
  }
  if (isParameterDeclaration(node)) {
    return parameterRef(analysis, node);
  }
  if (isBindingElement(node)) {
    const ref = aliased(bindingElementRef(analysis, node), node);
    return ref ? namedRef(analysis, ref, node) : heldName(analysis, node);
  }
  if (isEnumDeclaration(node)) {
    return { kind: "enum", node };
  }
  return isFunctionNode(node) ? { kind: "function", node } : undefined;
}

/** A variable that refers to a compile-time object rather than holding a runtime value. */
export function isAlias(analysis: Analysis, node: ValueDeclaration): boolean {
  return declarationRef(analysis, node) !== undefined;
}

function identifierRef(analysis: Analysis, node: Identifier): Ref | undefined {
  const binding = resolveBinding(analysis.project, node);
  if (binding === undefined) {
    return { kind: "global", name: node.text };
  }
  return binding.kind === "panio" ? externalRef(binding) : declarationRef(analysis, binding.node);
}

/** What a literal creates. */
function literalRef(node: Node): Ref | undefined {
  if (isObjectLiteralExpression(node)) {
    return { kind: "record", node };
  }
  if (isArrayNode(node)) {
    return { kind: "array", node };
  }
  return isFunctionNode(node) ? { kind: "function", node } : undefined;
}

/** The argument for a parameter that the function returns, or else what it always returns. */
function existingRef(
  analysis: Analysis,
  call: CallExpression,
  ref: ArrayRef | ArrayParamRef,
): Ref | undefined {
  const callee = resolveRef(analysis, call.expression);
  const parameters = callee?.kind === "function" ? [...callee.node.parameters] : [];
  const index = ref.kind === "arrayParam" ? parameters.indexOf(ref.node) : -1;
  const argument = call.arguments[index];
  return index === -1 ? ref : argument && resolveRef(analysis, argument);
}

function methodRef(analysis: Analysis, { call, method, receiver }: ArrayCall): Ref | undefined {
  if (IN_PLACE_METHODS.has(method)) {
    return resolveRef(analysis, receiver);
  }
  return COPYING_METHODS.has(method) ? { kind: "array", node: call } : undefined;
}

/** The array that a call creates or gives back; it stays the same when the call does not run. */
function callRef(analysis: Analysis, node: CallExpression): Ref | undefined {
  if (filledArray(node) !== undefined) {
    return { kind: "array", node };
  }
  const method = arrayCallAt(analysis.project, node);
  if (method !== undefined) {
    return methodRef(analysis, method);
  }
  const callee = resolveRef(analysis, node.expression);
  if (readsBytes(analysis, node, callee)) {
    return { kind: "array", node };
  }
  return callee?.kind === "function" ? resultRef(analysis, node, callee.node) : undefined;
}

/** A function that is still being looked at calls itself, so its results are different arrays. */
function isRecursiveResult(analysis: Analysis, callee: FunctionNode): boolean {
  const { heap, resolving } = analysis;
  return heap !== undefined && resolving.has(callee) && returnsArrays(analysis, callee);
}

function resultRef(
  analysis: Analysis,
  node: CallExpression,
  callee: FunctionNode,
): Ref | undefined {
  const returned = returnedArray(analysis, callee);
  if (returned?.kind === "pointer" || isRecursiveResult(analysis, callee)) {
    return pointerTo(callee);
  }
  return returned?.kind === "existing"
    ? existingRef(analysis, node, returned.ref)
    : returned && { kind: "array", node };
}

function choiceRef(analysis: Analysis, node: ConditionalExpression): Ref | undefined {
  const isArray =
    analysis.heap !== undefined &&
    [node.whenTrue, node.whenFalse].every(
      (value) => arraySource(resolveRef(analysis, value)) !== undefined,
    );
  return isArray ? pointerTo(node) : undefined;
}

function memberRef(analysis: Analysis, node: MemberNode): Ref | undefined {
  const key = accessKey(analysis, node);
  if (key === undefined) {
    return undefined;
  }
  const isNew = isObjectLiteralExpression(unwrap(node.expression));
  const isLost = isNew && !isPure(analysis, node.expression);
  const owner = isLost ? undefined : resolveRef(analysis, node.expression);
  return owner && memberOf(analysis, owner, key);
}

function voidRef(analysis: Analysis, node: VoidExpression): Ref | undefined {
  return isPure(analysis, node.expression) ? { kind: "global", name: "undefined" } : undefined;
}

function binaryRef(analysis: Analysis, node: BinaryExpression): Ref | undefined {
  return isComma(node) && isPure(analysis, node.left) && isUndefinedName(analysis, node.right)
    ? { kind: "global", name: "undefined" }
    : undefined;
}

const REFS: NodeHandlers<Analysis, Ref | undefined> = {
  [SyntaxKind.AwaitExpression]: handle(isAwaitExpression, (analysis, { expression }) =>
    resolveRef(analysis, expression),
  ),
  [SyntaxKind.BinaryExpression]: handle(isBinaryExpression, binaryRef),
  [SyntaxKind.CallExpression]: handle(isCallExpression, callRef),
  [SyntaxKind.ConditionalExpression]: handle(isConditionalExpression, choiceRef),
  [SyntaxKind.ElementAccessExpression]: handle(isElementAccessExpression, memberRef),
  [SyntaxKind.Identifier]: handle(isIdentifier, identifierRef),
  [SyntaxKind.NewExpression]: handle(isNewExpression, instanceRef),
  [SyntaxKind.PropertyAccessExpression]: handle(isPropertyAccessExpression, memberRef),
  [SyntaxKind.VoidExpression]: handle(isVoidExpression, voidRef),
};

/** What an expression stands for, without running it. */
export function resolveRef(analysis: Analysis, node: Node): Ref | undefined {
  const target = unwrap(node);
  const resolve = REFS[target.kind];
  const ref = resolve === undefined ? literalRef(target) : resolve(analysis, target);
  const isRead = ref === undefined && isExpression(target) && canReadHeld(analysis, target);
  return isRead && isArrayValue(analysis.project, target) ? pointerTo(target) : ref;
}

/** The variable, property or parameter that an array was created for; other arrays have no name. */
export function arrayOwner(node: ArrayNode): ArrayOwner | undefined {
  return ownerOf(outermost(node));
}

function ownerOf({ parent }: Node): ArrayOwner | undefined {
  const isOwner =
    isVariableDeclaration(parent) || isPropertyAssignment(parent) || isParameterDeclaration(parent);
  return isOwner ? parent : undefined;
}

/** What is around `node` and results in the same array: a method that changes it, or a choice. */
function passedThrough({ project }: Analysis, node: Node): Node | undefined {
  const { parent } = node;
  if (isAwaitExpression(parent) || isBranch(node)) {
    return parent;
  }
  const call = arrayCallAt(project, parent.parent);
  return call?.receiver === node && IN_PLACE_METHODS.has(call.method) ? call.call : undefined;
}

/** All expressions that stand for the array, the largest one first: `[2, 1].reverse()`, `[2, 1]`. */
function carriersOf(analysis: Analysis, node: ArrayNode): readonly [Node, ...Node[]] {
  let carrier = outermost(node);
  const smaller: Node[] = [];
  let next = passedThrough(analysis, carrier);
  while (next !== undefined) {
    smaller.unshift(carrier);
    carrier = outermost(next);
    next = passedThrough(analysis, carrier);
  }
  return [carrier, ...smaller];
}

function carrierOf(analysis: Analysis, node: ArrayNode): Node {
  return carriersOf(analysis, node)[0];
}

/** The parameter that `argument` is for, if it is one of a user function. */
function parameterOf(analysis: Analysis, argument: Node): ParameterDeclaration | undefined {
  const { parent } = argument;
  const callee = isCallExpression(parent) ? resolveRef(analysis, parent.expression) : undefined;
  if (!isCallExpression(parent) || callee?.kind !== "function") {
    return undefined;
  }
  const values: readonly Node[] = parent.arguments;
  return callee.node.parameters[values.indexOf(argument)];
}

/** The left side of `a = b` */
function assignedTarget(node: Node): Node | undefined {
  const isAssigned = isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken;
  return isAssigned ? unwrap(node.left) : undefined;
}

/** The array that `program.state.xs = ...` replaces. */
export function replacedArray(analysis: Analysis, node: Node): ArrayNode | undefined {
  const target = assignedTarget(node);
  const isField =
    target !== undefined &&
    isMemberNode(target) &&
    accessKey(analysis, target) !== undefined &&
    groupsState(resolveRef(analysis, target.expression));
  const ref = isField ? resolveRef(analysis, target) : undefined;
  return ref?.kind === "array" ? ref.node : undefined;
}

/** The `let` or the state field that gets another array to point to. */
export function assignedPointer(analysis: Analysis, node: Node): ArrayPointer | undefined {
  const target = assignedTarget(node);
  const ref = target && resolveRef(analysis, target);
  return ref?.kind === "arrayPointer" && ref.node !== target ? ref.node : undefined;
}

/** Where an array goes, and what the source says about that place. */
interface ArrayTarget {
  readonly fact: TypeFact | undefined;
  /** Whether the array gets a name there, instead of being copied or passed on. */
  readonly isNamed: boolean;
  /** Whether the source names the type of the elements. */
  readonly isAnnotated: boolean;
}

function namedTarget({ project }: Analysis, owner: ArrayOwner): ArrayTarget {
  const isAnnotated =
    isParameterDeclaration(owner) || (isVariableDeclaration(owner) && owner.type !== undefined);
  return { fact: project.facts.ofNode.get(owner.name), isNamed: true, isAnnotated };
}

/** The value of a `return`, or of an arrow function without a block. */
function returnTarget(analysis: Analysis, carrier: Node): ArrayTarget | undefined {
  const { parent } = carrier;
  const isValue = isReturnStatement(parent) || (isArrowFunction(parent) && parent.body === carrier);
  const home = isValue ? enclosingFunction(carrier) : undefined;
  return home && returnedArray(analysis, home) !== undefined
    ? {
        fact: analysis.project.facts.ofFunction.get(home)?.returns,
        isNamed: false,
        isAnnotated: home.type !== undefined,
      }
    : undefined;
}

function ownFact(analysis: Analysis, node: ArrayNode): TypeFact | undefined {
  const { ofNode } = analysis.project.facts;
  return carriersOf(analysis, node)
    .map((carrier) => ofNode.get(carrier) ?? ofNode.get(unwrap(carrier)))
    .find((fact) => fact !== undefined);
}

/** The array that an expression reads, whether or not there is one. */
function readFact({ facts }: Project, node: Expression): TypeFact | undefined {
  const fact = facts.ofNode.get(node);
  return fact?.kind === "maybeArray" ? fact.array : fact;
}

/** What the source says about the arrays that a pointer can stand for. */
export function pointerFact({ project }: Analysis, node: ArrayPointer): TypeFact | undefined {
  if (isFunctionNode(node)) {
    return project.facts.ofFunction.get(node)?.returns;
  }
  if (isSourceFile(node) || isConditionalExpression(node)) {
    return undefined;
  }
  return isExpression(node)
    ? readFact(project, node)
    : node.name && project.facts.ofNode.get(node.name);
}

export function isAnnotatedPointer(pointer: ArrayPointer): boolean {
  return (
    isPropertyAssignment(pointer) ||
    ((isVariableDeclaration(pointer) || isFunctionNode(pointer)) && pointer.type !== undefined)
  );
}

/** An argument. A parameter for numbers of any size says nothing about those of a new array. */
function passedTarget(
  analysis: Analysis,
  node: ArrayNode,
  parameter: ParameterDeclaration,
): ArrayTarget {
  const target = namedTarget(analysis, parameter);
  const isAnySize = target.fact?.kind === "sequence" && target.fact.element.kind === "number";
  return isAnySize && !isListed(node)
    ? { ...target, fact: ownFact(analysis, node), isAnnotated: false }
    : target;
}

/** Where an assignment or a `return` puts an array. */
function storedTarget(analysis: Analysis, carrier: Node): ArrayTarget | undefined {
  const { parent } = carrier;
  const pointer = assignedPointer(analysis, parent);
  if (pointer !== undefined) {
    return {
      fact: pointerFact(analysis, pointer),
      isNamed: true,
      isAnnotated: isAnnotatedPointer(pointer),
    };
  }
  const replaced = replacedArray(analysis, parent);
  return replaced === undefined
    ? returnTarget(analysis, carrier)
    : { fact: sequenceOf(analysis, replaced), isNamed: false, isAnnotated: true };
}

function targetOf(analysis: Analysis, node: ArrayNode): ArrayTarget | undefined {
  const carrier = carrierOf(analysis, node);
  const owner = ownerOf(carrier);
  if (owner !== undefined) {
    return namedTarget(analysis, owner);
  }
  const parameter = parameterOf(analysis, carrier);
  return parameter === undefined
    ? storedTarget(analysis, carrier)
    : passedTarget(analysis, node, parameter);
}

/** What the source says about the elements: where the array goes counts more than what it is. */
export function sequenceOf(analysis: Analysis, node: ArrayNode): SequenceFact | undefined {
  const target = targetOf(analysis, node);
  const fact = target === undefined ? ownFact(analysis, node) : target.fact;
  const sequence = fact?.kind === "maybeArray" ? fact.array : fact;
  return sequence?.kind === "sequence" ? sequence : undefined;
}

function isHeldArray(analysis: Analysis, node: ArrayNode): boolean {
  const root = heldArrays(analysis.project);
  return root !== undefined && analysis.bindings.get(root)?.has(node) === true;
}

/** A call or an assignment to an unannotated pointer can inherit a size that is too small. */
export function hasGuessedElements(analysis: Analysis, node: ArrayNode): boolean {
  if (sequenceOf(analysis, node)?.isTyped === true) {
    return false;
  }
  if (isHeldArray(analysis, node) || !isListed(node)) {
    return targetOf(analysis, node)?.isAnnotated !== true;
  }
  const pointer = analysis.heap && assignedPointer(analysis, carrierOf(analysis, node).parent);
  return pointer !== undefined && !isAnnotatedPointer(pointer);
}

/** Whether nothing changes the array: it is a table, it is declared readonly, or it has no name. */
export function isImmutable(analysis: Analysis, node: ArrayNode): boolean {
  if (analysis.tables.has(node)) {
    return true;
  }
  const carriers = carriersOf(analysis, node).slice(0, -1);
  if (!carriers.every((carrier) => isConditionalExpression(unwrap(carrier)))) {
    return false;
  }
  const target = targetOf(analysis, node);
  return target === undefined
    ? isArrayNode(node) && analysis.heap?.shared.has(node) !== true
    : target.isNamed && sequenceOf(analysis, node)?.isReadonly === true;
}

/** The path of a state field, such as `log.xs`, or of an entry in another object. */
function entryPath(analysis: Analysis, { name, parent }: PropertyAssignment): string {
  const key = propertyKey(name, analysis) ?? name.getText();
  const group = outermost(parent).parent;
  const isState = isObjectLiteralExpression(parent) && analysis.initialStates.has(parent);
  const isNested = !isState && isPropertyAssignment(group);
  return isNested ? statePath(entryPath(analysis, group), key) : key;
}

/** What messages and reports call an array; its method or function if it has no name. */
export function arrayName(analysis: Analysis, node: ArrayNode): string {
  const owner = ownerOf(carrierOf(analysis, node));
  if (owner === undefined) {
    return describeArray(node);
  }
  return isPropertyAssignment(owner) ? entryPath(analysis, owner) : owner.name.getText();
}

/** `history.filter()` for `program.state.history.filter((x) => x > 1)` */
function describeArray(node: Node): string {
  const target = unwrap(node);
  if (isAwaitExpression(target)) {
    return describeArray(target.expression);
  }
  if (isIdentifier(target)) {
    return target.text;
  }
  if (isPropertyAccessExpression(target)) {
    const isMethod = isCallExpression(target.parent);
    return isMethod ? `${describeArray(target.expression)}.${target.name.text}` : target.name.text;
  }
  return isCallExpression(target) ? `${describeArray(target.expression)}()` : "array";
}

/** Whether no expression may change an array through this name for it. */
export function isReadonlySource(analysis: Analysis, source: ArraySource): boolean {
  if (isCreatedArray(source)) {
    return isImmutable(analysis, source);
  }
  if (isParameterDeclaration(source)) {
    return isReadonlyName(analysis, source.name);
  }
  const { bindings, project } = analysis;
  const fact = pointerFact(analysis, source);
  const root = heldArrays(project);
  const held = new Set(root && bindings.get(root));
  return (
    (fact?.kind === "sequence" && fact.isReadonly) ||
    arraysFor(bindings, source).some((array) => !held.has(array) && isImmutable(analysis, array))
  );
}

export function isReadonlyName({ project }: Analysis, name: Node | undefined): boolean {
  const fact = name && project.facts.ofNode.get(name);
  return fact?.kind === "sequence" && fact.isReadonly;
}

/** Whether a name between `node` and the array it stands for is declared readonly. */
export function namesReadonly(analysis: Analysis, node: Node): boolean {
  const target = unwrap(node);
  if (isReadonlyName(analysis, target)) {
    return true;
  }
  const binding = isIdentifier(target) ? resolveBinding(analysis.project, target) : undefined;
  if (binding?.kind !== "declaration") {
    return false;
  }
  const { node: declaration } = binding;
  const source = isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  return (
    isReadonlyName(analysis, declaration.name) ||
    (source !== undefined && namesReadonly(analysis, source))
  );
}

/** The object a member belongs to, however deep it is nested. */
export function rootOf(ref: Ref): Ref {
  let root = ref;
  while (root.kind === "member") {
    root = root.owner;
  }
  return root;
}

export function resolveInstance(
  analysis: Analysis,
  node: Expression,
  className: string,
): InstanceRef | undefined {
  const ref = resolveRef(analysis, node);
  return ref?.kind === "instance" && ref.className === className ? ref : undefined;
}
