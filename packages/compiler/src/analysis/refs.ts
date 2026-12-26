import type { BusKind } from "@0xp/panio/hal";
import {
  type BindingElement,
  type Expression,
  type Identifier,
  type NewExpression,
  type Node,
  type ObjectLiteralExpression,
  type ParameterDeclaration,
  type PropertyAssignment,
  type PropertyName,
  type VariableDeclaration,
  isBindingElement,
  isCallExpression,
  isIdentifier,
  isNewExpression,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
  isStringLiteral,
  isVariableDeclaration,
} from "typescript/ast";

import { getPinByName } from "#boards";

import {
  enclosingFunction,
  isArrayNode,
  isConst,
  isFunctionNode,
  outermost,
  unwrap,
} from "../ast.ts";
import { resolveBinding } from "../scope.ts";
import type {
  Analysis,
  ArrayNode,
  InstanceRef,
  PanioExport,
  RadioKind,
  Ref,
  SequenceFact,
  ValueDeclaration,
} from "../types.ts";
import { isPure } from "./constants.ts";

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

export function resolveRef(analysis: Analysis, node: Node): Ref | undefined {
  const target = unwrap(node);
  if (isIdentifier(target)) {
    return identifierRef(analysis, target);
  }
  if (isPropertyAccessExpression(target)) {
    const { expression, name } = target;
    const isNew = isObjectLiteralExpression(unwrap(expression));
    const owner =
      isNew && !isPure(analysis, expression) ? undefined : resolveRef(analysis, expression);
    return owner && memberOf(analysis, owner, name.text);
  }
  return isNewExpression(target) ? instanceRef(analysis, target) : literalRef(target);
}

/** The variable, property or parameter that an array was created for; other arrays have no name. */
export function arrayOwner(node: ArrayNode): ArrayOwner | undefined {
  const { parent } = outermost(node);
  const isOwner =
    isVariableDeclaration(parent) || isPropertyAssignment(parent) || isParameterDeclaration(parent);
  return isOwner ? parent : undefined;
}

/** The parameter that `node` is the argument for, if it is one of a user function. */
function parameterOf(analysis: Analysis, node: Node): ParameterDeclaration | undefined {
  const argument = outermost(node);
  const { parent } = argument;
  const callee = isCallExpression(parent) ? resolveRef(analysis, parent.expression) : undefined;
  if (!isCallExpression(parent) || callee?.kind !== "function") {
    return undefined;
  }
  const values: readonly Node[] = parent.arguments;
  return callee.node.parameters[values.indexOf(argument)];
}

/** Where an array without a name goes counts like the name that others have. */
function arrayTarget(analysis: Analysis, node: ArrayNode): ArrayOwner | undefined {
  return arrayOwner(node) ?? parameterOf(analysis, node);
}

export function sequenceOf(analysis: Analysis, node: ArrayNode): SequenceFact | undefined {
  const fact = analysis.project.facts.ofNode.get(arrayTarget(analysis, node)?.name ?? node);
  return fact?.kind === "sequence" ? fact : undefined;
}

/** Whether no expression may change the array: it is declared readonly, or nothing names it. */
export function isImmutable(analysis: Analysis, node: ArrayNode): boolean {
  const isNamed = arrayTarget(analysis, node) !== undefined;
  return !isNamed || sequenceOf(analysis, node)?.isReadonly === true;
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
