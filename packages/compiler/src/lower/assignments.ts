import {
  type BinaryExpression,
  type Node,
  SyntaxKind,
  isBinaryExpression,
  isIdentifier,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isPostfixUnaryExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isVariableDeclaration,
} from "typescript/ast";

import { resolveRef } from "../analysis/refs.ts";
import { ownDescendants, unwrap } from "../ast.ts";
import { resolveBinding } from "../scope.ts";
import type { CType, Expr, FunctionScope } from "../types.ts";
import { combineNumbers, lowerAs, lowerExpression } from "./expressions.ts";
import { checkOperandOrder } from "./order.ts";
import { INVALID, coerce, constantExpr, fail, group } from "./values.ts";

/** Something that can be assigned. */
interface Place {
  readonly type: CType;
  readonly store: (value: string) => string;
}

const COMPOUND: Partial<Record<SyntaxKind, SyntaxKind>> = {
  [SyntaxKind.PlusEqualsToken]: SyntaxKind.PlusToken,
  [SyntaxKind.MinusEqualsToken]: SyntaxKind.MinusToken,
  [SyntaxKind.AsteriskEqualsToken]: SyntaxKind.AsteriskToken,
  [SyntaxKind.SlashEqualsToken]: SyntaxKind.SlashToken,
  [SyntaxKind.PercentEqualsToken]: SyntaxKind.PercentToken,
  [SyntaxKind.AsteriskAsteriskEqualsToken]: SyntaxKind.AsteriskAsteriskToken,
  [SyntaxKind.AmpersandEqualsToken]: SyntaxKind.AmpersandToken,
  [SyntaxKind.BarEqualsToken]: SyntaxKind.BarToken,
  [SyntaxKind.CaretEqualsToken]: SyntaxKind.CaretToken,
  [SyntaxKind.LessThanLessThanEqualsToken]: SyntaxKind.LessThanLessThanToken,
  [SyntaxKind.GreaterThanGreaterThanEqualsToken]: SyntaxKind.GreaterThanGreaterThanToken,
  [SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken]:
    SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
};

const STEPS: Partial<Record<SyntaxKind, SyntaxKind>> = {
  [SyntaxKind.PlusPlusToken]: SyntaxKind.PlusToken,
  [SyntaxKind.MinusMinusToken]: SyntaxKind.MinusToken,
};

function readsField(user: Node): boolean {
  const isPattern = isVariableDeclaration(user) && isObjectBindingPattern(user.name);
  return isPattern || isPropertyAccessExpression(user);
}

/** C copies structs where JavaScript shares them, so only a struct nothing else holds may change. */
function isUnshared({ codegen }: FunctionScope, declaration: Node): boolean {
  const { project } = codegen.analysis;
  const isFresh =
    isVariableDeclaration(declaration) &&
    declaration.initializer !== undefined &&
    isObjectLiteralExpression(unwrap(declaration.initializer));
  return (
    isFresh &&
    ownDescendants(declaration.parent.parent.parent)
      .filter(isIdentifier)
      .filter((name) => {
        const binding = resolveBinding(project, name);
        return binding?.kind === "declaration" && binding.node === declaration;
      })
      .every(({ parent }) => parent === declaration || readsField(parent))
  );
}

function statePlace(scope: FunctionScope, name: string): Place | undefined {
  const { model, watched } = scope.codegen;
  const field = model.state.get(name);
  return (
    field && {
      type: field.type,
      store: (value) =>
        watched.has(name)
          ? `state_set_${field.cName}(${value})`
          : `g_state.${field.cName} = ${value}`,
    }
  );
}

function memberPlace(scope: FunctionScope, target: Node): Place | undefined {
  let root = target;
  while (isPropertyAccessExpression(root)) {
    root = unwrap(root.expression);
  }
  const binding = isIdentifier(root)
    ? resolveBinding(scope.codegen.analysis.project, root)
    : undefined;
  if (binding?.kind !== "declaration" || !isUnshared(scope, binding.node)) {
    return undefined;
  }
  const { code, type } = lowerExpression(scope, target);
  return { type, store: (value) => `${code} = ${value}` };
}

function localPlace(scope: FunctionScope, target: Node): Place | undefined {
  const { project } = scope.codegen.analysis;
  const binding = isIdentifier(target) ? resolveBinding(project, target) : undefined;
  const local = binding?.kind === "declaration" ? scope.locals.get(binding.node) : undefined;
  return local && { type: local.type, store: (value) => `${local.code} = ${value}` };
}

function placeOf(scope: FunctionScope, node: Node): Place | undefined {
  const target = unwrap(node);
  const ref = resolveRef(scope.codegen.analysis, target);
  const place =
    ref?.kind === "stateField" ? statePlace(scope, ref.name) : localPlace(scope, target);
  const isMember = ref === undefined && isPropertyAccessExpression(target);
  const found = place ?? (isMember ? memberPlace(scope, target) : undefined);
  if (found === undefined) {
    const message =
      "only `let` variables, `program.state` fields and fields of unshared local structs can be assigned";
    fail(scope, node, message);
  }
  return found;
}

function update(scope: FunctionScope, target: Node, operator: SyntaxKind, right: Expr): void {
  const place = placeOf(scope, target);
  if (place === undefined) {
    return;
  }
  const left = lowerExpression(scope, target);
  const result = combineNumbers(scope, target, operator, { left, right });
  if (result !== INVALID) {
    scope.lines.push(`${place.store(coerce(scope, target, result, place.type))};`);
  }
}

function assign(scope: FunctionScope, { left, right }: BinaryExpression): void {
  const place = placeOf(scope, left);
  if (place !== undefined) {
    const value = lowerAs(scope, right, place.type);
    scope.lines.push(`${place.store(value)};`);
  }
}

function lowerAssignment(scope: FunctionScope, node: BinaryExpression): boolean {
  const { kind } = node.operatorToken;
  const operator = COMPOUND[kind];
  if (kind === SyntaxKind.EqualsToken) {
    assign(scope, node);
  } else if (operator !== undefined) {
    checkOperandOrder(scope, node, [node.left, node.right]);
    update(scope, node.left, operator, lowerExpression(scope, node.right));
  }
  return kind === SyntaxKind.EqualsToken || operator !== undefined;
}

function lowerStep(scope: FunctionScope, node: Node): boolean {
  const isUnary = isPrefixUnaryExpression(node) || isPostfixUnaryExpression(node);
  const operator = isUnary ? STEPS[node.operator] : undefined;
  if (isUnary && operator !== undefined) {
    update(scope, node.operand, operator, constantExpr(scope, 1));
  }
  return operator !== undefined;
}

/** Lowers an expression whose value is not used. */
export function lowerEffect(scope: FunctionScope, node: Node): void {
  const target = unwrap(node);
  const isDone = isBinaryExpression(target)
    ? lowerAssignment(scope, target)
    : lowerStep(scope, target);
  if (isDone) {
    return;
  }
  const { code, type } = lowerExpression(scope, target);
  if (code !== "") {
    scope.lines.push(type.kind === "void" ? `${code};` : `(void)${group(code)};`);
  }
}
