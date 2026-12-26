import {
  type BinaryExpression,
  type ElementAccessExpression,
  type Node,
  SyntaxKind,
  isBinaryExpression,
  isElementAccessExpression,
  isObjectLiteralExpression,
  isPostfixUnaryExpression,
  isPrefixUnaryExpression,
} from "typescript/ast";

import { arrayElements, enclosingFunction, unwrap } from "../ast.ts";
import { canSuspend } from "../lower/promises.ts";
import type { Analysis, ArrayNode, ArrayStorage, ArrayUse } from "../types.ts";
import { evaluate } from "./constants.ts";
import { entryOf, isImmutable, resolveRef } from "./refs.ts";

const REPEATED_SCOPES = new Set([
  SyntaxKind.ArrowFunction,
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.FunctionExpression,
  SyntaxKind.Block,
  SyntaxKind.ForStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
  SyntaxKind.SwitchStatement,
]);
const STEPS = new Set([SyntaxKind.PlusPlusToken, SyntaxKind.MinusMinusToken]);

/** Whether C can store the value before the program starts. */
function isConstantValue(analysis: Analysis, node: Node): boolean {
  const target = unwrap(node);
  if (evaluate(analysis, target) !== undefined) {
    return true;
  }
  const ref = resolveRef(analysis, target);
  const record = ref?.kind === "record" ? ref.node : target;
  return (
    isObjectLiteralExpression(record) &&
    record.properties.every((property) => {
      const entry = entryOf(property);
      return entry !== undefined && isConstantValue(analysis, entry.value);
    })
  );
}

export function isConstantArray(analysis: Analysis, node: ArrayNode): boolean {
  return arrayElements(node).every((element) => isConstantValue(analysis, element));
}

/** Whether `node` is evaluated exactly once: at module level, outside blocks and loops. */
export function runsOnce(node: Node): boolean {
  let { parent } = node;
  while (!REPEATED_SCOPES.has(parent.kind) && parent.kind !== SyntaxKind.SourceFile) {
    ({ parent } = parent);
  }
  return parent.kind === SyntaxKind.SourceFile;
}

/** Arrays that nothing can change need no SRAM; a local array lives as long as its function runs. */
export function arrayStorage(analysis: Analysis, node: ArrayNode): ArrayStorage {
  if (isImmutable(analysis.project, node) && isConstantArray(analysis, node)) {
    return "flash";
  }
  const home = enclosingFunction(node);
  return home !== undefined && canSuspend(analysis, home) ? "frame" : "static";
}

/** Whether all runs of a function share the storage of this array. */
export function isSharedSlot(analysis: Analysis, node: ArrayNode): boolean {
  return enclosingFunction(node) !== undefined && arrayStorage(analysis, node) === "static";
}

function isAssignment(node: Node): node is BinaryExpression {
  const kind = isBinaryExpression(node) ? node.operatorToken.kind : SyntaxKind.Unknown;
  return kind >= SyntaxKind.FirstAssignment && kind <= SyntaxKind.LastAssignment;
}

function writtenTarget(node: Node): Node | undefined {
  if (isPrefixUnaryExpression(node) || isPostfixUnaryExpression(node)) {
    return STEPS.has(node.operator) ? unwrap(node.operand) : undefined;
  }
  return isAssignment(node) ? unwrap(node.left) : undefined;
}

/** The element that `node` assigns to or steps. */
function writtenElement(node: Node): ElementAccessExpression | undefined {
  const target = writtenTarget(node);
  return target && isElementAccessExpression(target) ? target : undefined;
}

/** Records the array that an expression names or changes. */
export function recordArray(analysis: Analysis, uses: Map<ArrayNode, ArrayUse>, node: Node): void {
  const written = writtenElement(node);
  const ref = resolveRef(analysis, written?.expression ?? node);
  if (ref?.kind === "array") {
    const isWritten = written !== undefined || uses.get(ref.node)?.isWritten === true;
    uses.set(ref.node, { node, isWritten });
  }
}
