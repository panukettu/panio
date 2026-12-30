import {
  type BinaryExpression,
  type Node,
  SyntaxKind,
  isBinaryExpression,
  isConditionalExpression,
  isIdentifier,
  isIfStatement,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isSpreadAssignment,
  isVariableDeclaration,
} from "typescript/ast";

import { bodyDescendants } from "../analysis/callbacks.ts";
import { isWrittenAsJson } from "../analysis/json.ts";
import { entryOf, propertyKey } from "../analysis/refs.ts";
import { isMemberName, outermost, unwrap } from "../ast.ts";
import { isOptional, optionalPlace } from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type { CType, FunctionScope, TypeFact } from "../types.ts";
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

/** The longest `a.b.c` that starts with the name, and its type. */
function accessFrom(name: Node, declared: CType | undefined): readonly [Node, CType | undefined] {
  let node = name;
  let type = declared;
  while (isPropertyAccessExpression(node.parent) && node.parent.expression === node) {
    const { parent } = node;
    type = isOptional(type) ? optionalPlace(type) : type;
    type &&= memberType(type, parent.name.text);
    node = parent;
  }
  return [node, type];
}

function keepsPrivate(scope: FunctionScope, name: Node, declared: CType | undefined): boolean {
  const [access, type] = accessFrom(name, declared);
  if (type === undefined || !isReference(type)) {
    return true;
  }
  return (
    isCopied(access, type) ||
    isReplaced(scope, access) ||
    isWrittenAsJson(scope.codegen.analysis, access) ||
    isTested(scope, access)
  );
}

/** Reads that copy every value they take, which holds unless one of them is a struct. */
function isCopied({ parent }: Node, type: CType): boolean {
  const record = isOptional(type) ? optionalPlace(type) : type;
  if (isVariableDeclaration(parent) && isObjectBindingPattern(parent.name)) {
    return parent.name.elements.every((element) => {
      const key = element.propertyName ?? element.name;
      return !isReference(memberType(record, (key && propertyKey(key)) ?? ""));
    });
  }
  return isSpreadAssignment(parent) && !holdsReference(record);
}

function isReplaced(scope: FunctionScope, access: Node): boolean {
  const { parent } = access;
  return (
    isBinaryExpression(parent) &&
    parent.left === access &&
    parent.operatorToken.kind === SyntaxKind.EqualsToken &&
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
