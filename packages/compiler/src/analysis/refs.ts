import type { BusKind } from "@0xp/panio/hal";
import {
  type BindingElement,
  type CallExpression,
  type Expression,
  type Identifier,
  type NewExpression,
  type Node,
  type ObjectLiteralExpression,
  type ParameterDeclaration,
  type PropertyAccessExpression,
  type PropertyAssignment,
  type PropertyName,
  SyntaxKind,
  type VariableDeclaration,
  isArrowFunction,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isIdentifier,
  isNewExpression,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isReturnStatement,
  isShorthandPropertyAssignment,
  isStringLiteral,
  isVariableDeclaration,
} from "typescript/ast";

import { getPinByName } from "#boards";

import {
  type NodeHandlers,
  enclosingFunction,
  filledArray,
  handle,
  isArrayNode,
  isConst,
  isFunctionNode,
  isListed,
  outermost,
  unwrap,
} from "../ast.ts";
import { resolveBinding } from "../scope.ts";
import type {
  Analysis,
  ArrayNode,
  ArrayParamRef,
  ArrayRef,
  InstanceRef,
  PanioExport,
  RadioKind,
  Ref,
  SequenceFact,
  TypeFact,
  ValueDeclaration,
} from "../types.ts";
import { type ArrayCall, COPYING_METHODS, IN_PLACE_METHODS, arrayCallAt } from "./callbacks.ts";
import { isPure } from "./constants.ts";
import { returnedArray } from "./results.ts";

type ArrayOwner = VariableDeclaration | PropertyAssignment | ParameterDeclaration;

const BUS_NAME = /^(?<bus>i2c|spi|uart)(?<id>\d+)$/u;

function isBusKind(name: string | undefined): name is BusKind {
  return name === "i2c" || name === "spi" || name === "uart";
}

/** The value of `key` in an object literal; for `{ key }` shorthand, the name itself. */
export function recordProperty(node: ObjectLiteralExpression, key: string): Node | undefined {
  for (const property of node.properties) {
    const isNamed = isPropertyAssignment(property) || isShorthandPropertyAssignment(property);
    if (isNamed && propertyKey(property.name) === key) {
      return isPropertyAssignment(property) ? property.initializer : property.name;
    }
  }
  return undefined;
}

/** `name: value` or `name` in an object literal. */
export interface Entry {
  readonly node: Node;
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

export function propertyKey(name: Node): string | undefined {
  return isIdentifier(name) || isStringLiteral(name) ? name.text : undefined;
}

function externalRef({ module, name }: PanioExport): Ref {
  if (module === "@0xp/panio/board") {
    return { kind: "board" };
  }
  return { kind: "builtin", name };
}

function instanceRef(analysis: Analysis, node: NewExpression): Ref | undefined {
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

/** The object literal passed as `new Program(board, { [key]: ... })`. */
export function programConfig(
  analysis: Analysis,
  program: NewExpression,
  key: "state" | "devices",
): ObjectLiteralExpression | undefined {
  const argument = program.arguments?.[1];
  const config = argument && resolveRef(analysis, argument);
  const value = config?.kind === "record" ? recordProperty(config.node, key) : undefined;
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
  const value = record && recordProperty(record, name);
  return value && resolveRef(analysis, value);
}

/** A state field with an array stands for that array, any other for the value it holds. */
function stateMember(analysis: Analysis, program: NewExpression, name: string): Ref {
  const section = programConfig(analysis, program, "state");
  const value = section && recordProperty(section, name);
  const created = value && unwrap(value);
  return created !== undefined && isArrayNode(created)
    ? { kind: "array", node: created }
    : { kind: "stateField", name };
}

function objectMember(owner: Ref, name: string): Ref | undefined {
  if (owner.kind === "instance") {
    return instanceMember(owner, name);
  }
  return owner.kind === "global" || owner.kind === "member"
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
      return stateMember(analysis, owner.program, name);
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

export function bindingElementRef(analysis: Analysis, node: BindingElement): Ref | undefined {
  const pattern = node.parent;
  const owner = declarationRef(analysis, pattern.parent);
  const key = node.propertyName ?? node.name;
  const name = key && propertyKey(key);
  return owner && name !== undefined ? memberOf(analysis, owner, name) : undefined;
}

/** State fields and objects built inside functions are runtime values: a variable holds a copy. */
function aliased(ref: Ref | undefined, declaration: Node): Ref | undefined {
  const isCopy =
    ref?.kind === "stateField" ||
    (ref?.kind === "record" && enclosingFunction(declaration) !== undefined);
  return isCopy ? undefined : ref;
}

function variableRef(analysis: Analysis, node: VariableDeclaration): Ref | undefined {
  const { resolving } = analysis;
  if (!isConst(node) || node.initializer === undefined || resolving.has(node)) {
    return undefined;
  }
  resolving.add(node);
  const ref = aliased(resolveRef(analysis, node.initializer), node);
  resolving.delete(node);
  return ref;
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
    return aliased(bindingElementRef(analysis, node), node);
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
  const returned = callee?.kind === "function" ? returnedArray(analysis, callee.node) : undefined;
  return returned?.kind === "existing"
    ? existingRef(analysis, node, returned.ref)
    : returned && { kind: "array", node };
}

function propertyRef(
  analysis: Analysis,
  { expression, name }: PropertyAccessExpression,
): Ref | undefined {
  const isNew = isObjectLiteralExpression(unwrap(expression));
  const isLost = isNew && !isPure(analysis, expression);
  const owner = isLost ? undefined : resolveRef(analysis, expression);
  return owner && memberOf(analysis, owner, name.text);
}

const REFS: NodeHandlers<Analysis, Ref | undefined> = {
  [SyntaxKind.AwaitExpression]: handle(isAwaitExpression, (analysis, { expression }) =>
    resolveRef(analysis, expression),
  ),
  [SyntaxKind.CallExpression]: handle(isCallExpression, callRef),
  [SyntaxKind.Identifier]: handle(isIdentifier, identifierRef),
  [SyntaxKind.NewExpression]: handle(isNewExpression, instanceRef),
  [SyntaxKind.PropertyAccessExpression]: handle(isPropertyAccessExpression, propertyRef),
};

/** What an expression stands for, without running it. */
export function resolveRef(analysis: Analysis, node: Node): Ref | undefined {
  const target = unwrap(node);
  const resolve = REFS[target.kind];
  return resolve === undefined ? literalRef(target) : resolve(analysis, target);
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

/** The method that changes the array `node` in place, or the `await` around it. */
function passedThrough({ project }: Analysis, node: Node): Node | undefined {
  const { parent } = node;
  if (isAwaitExpression(parent)) {
    return parent;
  }
  const call = arrayCallAt(project, parent.parent);
  return call?.receiver === node && IN_PLACE_METHODS.has(call.method) ? call.call : undefined;
}

/** The largest expression that still stands for the array: `[2, 1].reverse()` for `[2, 1]`. */
function carrierOf(analysis: Analysis, node: ArrayNode): Node {
  let carrier = outermost(node);
  let next = passedThrough(analysis, carrier);
  while (next !== undefined) {
    carrier = outermost(next);
    next = passedThrough(analysis, carrier);
  }
  return carrier;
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
    isPropertyAccessExpression(target) &&
    resolveRef(analysis, target.expression)?.kind === "state";
  const ref = isField ? resolveRef(analysis, target) : undefined;
  return ref?.kind === "array" ? ref.node : undefined;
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
  return analysis.project.facts.ofNode.get(unwrap(carrierOf(analysis, node)));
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

function targetOf(analysis: Analysis, node: ArrayNode): ArrayTarget | undefined {
  const carrier = carrierOf(analysis, node);
  const { parent } = carrier;
  const owner = ownerOf(carrier);
  if (owner !== undefined) {
    return namedTarget(analysis, owner);
  }
  const parameter = parameterOf(analysis, carrier);
  if (parameter !== undefined) {
    return passedTarget(analysis, node, parameter);
  }
  const replaced = replacedArray(analysis, parent);
  return replaced === undefined
    ? returnTarget(analysis, carrier)
    : { fact: sequenceOf(analysis, replaced), isNamed: false, isAnnotated: true };
}

/** What the source says about the elements: where the array goes counts more than what it is. */
export function sequenceOf(analysis: Analysis, node: ArrayNode): SequenceFact | undefined {
  const target = targetOf(analysis, node);
  const fact = target === undefined ? ownFact(analysis, node) : target.fact;
  return fact?.kind === "sequence" ? fact : undefined;
}

/** Whether TypeScript only guesses the size of the elements, like `u8` for `bytes.concat(1000)`. */
export function hasGuessedElements(analysis: Analysis, node: ArrayNode): boolean {
  return !isListed(node) && targetOf(analysis, node)?.isAnnotated !== true;
}

/** Whether no expression may change the array: it is declared readonly, or nothing names it. */
export function isImmutable(analysis: Analysis, node: ArrayNode): boolean {
  if (carrierOf(analysis, node) !== outermost(node)) {
    return false;
  }
  const target = targetOf(analysis, node);
  return target === undefined
    ? isArrayNode(node)
    : target.isNamed && sequenceOf(analysis, node)?.isReadonly === true;
}

/** What messages and reports call an array; its method or function if it has no name. */
export function arrayName(analysis: Analysis, node: ArrayNode): string {
  return ownerOf(carrierOf(analysis, node))?.name.getText() ?? describeArray(node);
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

export function isReadonlyName({ project }: Analysis, name: Node | undefined): boolean {
  const fact = name && project.facts.ofNode.get(name);
  return fact?.kind === "sequence" && fact.isReadonly;
}

/** Whether a name between `node` and the array it stands for is declared readonly. */
export function namesReadonly(analysis: Analysis, node: Node): boolean {
  const target = unwrap(node);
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
