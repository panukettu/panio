import {
  type BinaryExpression,
  type Node,
  type ObjectBindingPattern,
  SyntaxKind,
  isBinaryExpression,
  isConditionalExpression,
  isIdentifier,
  isIfStatement,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isPrefixUnaryExpression,
  isSpreadAssignment,
  isVariableDeclaration,
} from "tsrs/ast";

import { bodyDescendants } from "../analysis/callbacks.ts";
import { isWrittenAsJson } from "../analysis/json.ts";
import { accessKey, entryOf, propertyKey } from "../analysis/refs.ts";
import { isMemberName, isMemberNode, isValueAssignment, outermost, unwrap } from "../ast.ts";
import { isOptional, optionalPlace } from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis, CType, FunctionScope, TypeFact } from "../types.ts";
import { memberType } from "./expressions.ts";
import { COMPARISONS } from "./numbers.ts";
import { isUndefined } from "./presence.ts";
import { recordsOf } from "./unions.ts";

/** Whether JavaScript passes a value of this type by reference. */
function isReference(type: CType | TypeFact | undefined): boolean {
  if (type?.kind !== "struct") {
    return false;
  }
  return type.role !== "optional" || isReference(memberType(type, "value"));
}

/** Whether a copy of the struct still shares some of its parts. */
function holdsReference(type: CType | TypeFact | undefined): boolean {
  return (
    type?.kind !== "struct" ||
    recordsOf(type).some(({ fields }) => fields.some((field) => isReference(field.type)))
  );
}

/** A literal of literals: nothing else can hold any part of it. */
function isFresh(scope: FunctionScope, node: Node | undefined): boolean {
  const literal = node && unwrap(node);
  if (literal === undefined || !isObjectLiteralExpression(literal)) {
    return false;
  }
  const { ofNode } = scope.codegen.analysis.project.facts;
  return literal.properties.every((property) => {
    if (isSpreadAssignment(property)) {
      return !holdsReference(ofNode.get(property.expression));
    }
    const entry = entryOf(property);
    return (
      entry !== undefined && (!isReference(ofNode.get(entry.name)) || isFresh(scope, entry.value))
    );
  });
}

/** The longest `a.b.c` or `a[K]` chain that starts with the name, and its type. */
function accessFrom(
  analysis: Analysis,
  name: Node,
  declared: CType | undefined,
): readonly [Node, CType | undefined] {
  let node = name;
  let type = declared;
  while (isMemberNode(node.parent) && node.parent.expression === node) {
    const { parent } = node;
    const key = accessKey(analysis, parent);
    if (key === undefined) {
      break;
    }
    type = isOptional(type) ? optionalPlace(type) : type;
    type &&= memberType(type, key);
    node = parent;
  }
  return [node, type];
}

function keepsPrivate(scope: FunctionScope, name: Node, declared: CType | undefined): boolean {
  const { analysis } = scope.codegen;
  const [access, type] = accessFrom(analysis, name, declared);
  if (type === undefined || !isReference(type)) {
    return true;
  }
  return (
    isCopied(analysis, access, type) ||
    isReplaced(scope, access) ||
    isWrittenAsJson(analysis, access) ||
    isTested(scope, access)
  );
}

function isPatternCopied(analysis: Analysis, pattern: ObjectBindingPattern, type: CType): boolean {
  const record = isOptional(type) ? optionalPlace(type) : type;
  return pattern.elements.every((element) => {
    const key = element.propertyName ?? element.name;
    const field = memberType(record, (key && propertyKey(key, analysis)) ?? "");
    if (element.name !== undefined && isObjectBindingPattern(element.name) && field !== undefined) {
      return isPatternCopied(analysis, element.name, field);
    }
    return !isReference(field);
  });
}

/** Reads that copy every value they take, which holds unless one of them is a struct. */
function isCopied(analysis: Analysis, { parent }: Node, type: CType): boolean {
  const record = isOptional(type) ? optionalPlace(type) : type;
  if (isVariableDeclaration(parent) && isObjectBindingPattern(parent.name)) {
    return isPatternCopied(analysis, parent.name, record);
  }
  return isSpreadAssignment(parent) && !holdsReference(record);
}

function isReplaced(scope: FunctionScope, access: Node): boolean {
  const { parent } = access;
  return (
    isBinaryExpression(parent) &&
    parent.left === access &&
    isValueAssignment(parent.operatorToken.kind) &&
    (isFresh(scope, parent.right) || isUndefined(scope, parent.right))
  );
}

/** `a.b && c`, `a.b === undefined`, `"k" in a` */
function isTestedBy(
  scope: FunctionScope,
  { left, operatorToken: { kind }, right }: BinaryExpression,
  value: Node,
): boolean {
  const isGuard = kind === SyntaxKind.AmpersandAmpersandToken && left === value;
  const isIn = kind === SyntaxKind.InKeyword && right === value;
  const isCompared = COMPARISONS[kind] !== undefined;
  return isGuard || isIn || (isCompared && [left, right].some((side) => isUndefined(scope, side)));
}

/** Whether the source only looks if there is a value, as `if (a.b)` and `!a.b` do. */
function isTested(scope: FunctionScope, node: Node): boolean {
  const value = outermost(node);
  const { parent } = value;
  return (
    (isBinaryExpression(parent) && isTestedBy(scope, parent, value)) ||
    (isIfStatement(parent) && parent.expression === value) ||
    (isConditionalExpression(parent) && parent.condition === value) ||
    (isPrefixUnaryExpression(parent) && parent.operator === SyntaxKind.ExclamationToken)
  );
}

/** C copies structs where JavaScript shares them, so only a struct nothing else holds may change. */
export function isUnshared(scope: FunctionScope, declaration: Node): boolean {
  const { project } = scope.codegen.analysis;
  if (!isVariableDeclaration(declaration) || !isFresh(scope, declaration.initializer)) {
    return false;
  }
  const type = scope.locals.get(declaration)?.type;
  return bodyDescendants(project, declaration.parent.parent.parent)
    .filter(isIdentifier)
    .filter((name) => {
      const binding = isMemberName(name) ? undefined : resolveBinding(project, name);
      return binding?.kind === "declaration" && binding.node === declaration;
    })
    .every((name) => name.parent === declaration || keepsPrivate(scope, name, type));
}
