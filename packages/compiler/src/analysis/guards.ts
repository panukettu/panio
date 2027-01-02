import {
  type BinaryExpression,
  type DoStatement,
  type Identifier,
  type IfStatement,
  type Node,
  type SwitchStatement,
  SyntaxKind,
  type WhileStatement,
  isBinaryExpression,
  isBindingElement,
  isConditionalExpression,
  isDoStatement,
  isForStatement,
  isIdentifier,
  isIfStatement,
  isNewExpression,
  isPropertyAssignment,
  isSwitchStatement,
  isVariableDeclaration,
  isWhileStatement,
} from "tsrs/ast";

import { children, isMemberName, isMemberNode } from "../ast.ts";
import { COMPARISONS } from "../lower/numbers.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis } from "../types.ts";
import { accessKey, recordProperty, resolveRef } from "./refs.ts";
import { projectNodes } from "./resizes.ts";

export const DIVISIONS = new Set([
  SyntaxKind.SlashToken,
  SyntaxKind.SlashEqualsToken,
  SyntaxKind.PercentToken,
  SyntaxKind.PercentEqualsToken,
]);
const LOGICAL = new Set([
  SyntaxKind.AmpersandAmpersandToken,
  SyntaxKind.BarBarToken,
  SyntaxKind.AmpersandAmpersandEqualsToken,
  SyntaxKind.BarBarEqualsToken,
]);

function isBranching(
  node: Node,
): node is IfStatement | WhileStatement | DoStatement | SwitchStatement {
  return (
    isIfStatement(node) || isWhileStatement(node) || isDoStatement(node) || isSwitchStatement(node)
  );
}

/** What decides whether the right side runs. */
function shortCircuit({ left, operatorToken }: BinaryExpression): Node | undefined {
  return LOGICAL.has(operatorToken.kind) ? left : undefined;
}

function conditionOf(node: Node): Node | undefined {
  if (isBinaryExpression(node)) {
    const { kind } = node.operatorToken;
    return COMPARISONS[kind] !== undefined || kind === SyntaxKind.InKeyword
      ? node
      : shortCircuit(node);
  }
  if (isConditionalExpression(node) || isForStatement(node)) {
    return node.condition;
  }
  return isBranching(node) ? node.expression : undefined;
}

/** What a constant record has for `config.pixel`, which says nothing about its other properties. */
function propertyAt(analysis: Analysis, node: Node): Node | undefined {
  const key = accessKey(analysis, node);
  const owner =
    key !== undefined && isMemberNode(node) ? resolveRef(analysis, node.expression) : undefined;
  return owner?.kind === "record" && key !== undefined
    ? recordProperty(owner.node, key, analysis)
    : undefined;
}

/**
 * `node` and its parts without divisors: `i % EVERY === 0` does not ask whether `EVERY` is 0. What an
 * object is created with does not count either, or all of `new Program(...)` would with its state.
 */
function readNodes(analysis: Analysis, node: Node): readonly Node[] {
  if (isNewExpression(node)) {
    return [];
  }
  if (propertyAt(analysis, node) !== undefined) {
    return [node];
  }
  const isDivision = isBinaryExpression(node) && DIVISIONS.has(node.operatorToken.kind);
  const parts = isDivision ? [node.left] : children(node);
  return [node, ...parts.flatMap((part) => readNodes(analysis, part))];
}

function variableAt({ project }: Analysis, name: Identifier): Node | undefined {
  const binding = isMemberName(name) ? undefined : resolveBinding(project, name);
  let declaration: Node | undefined = binding?.kind === "declaration" ? binding.node : undefined;
  while (declaration !== undefined && isBindingElement(declaration)) {
    declaration = declaration.parent.parent;
  }
  return declaration && isVariableDeclaration(declaration) ? declaration : undefined;
}

/** A record that is read as a whole gives all of its properties. */
function sourceAt(analysis: Analysis, node: Node): Node | undefined {
  if (isIdentifier(node)) {
    return variableAt(analysis, node);
  }
  return isPropertyAssignment(node) ? node.initializer : propertyAt(analysis, node);
}

/** `nodes`, the variables and properties that they read, and those that these values come from. */
export function sourcesOf(analysis: Analysis, nodes: readonly Node[]): ReadonlySet<Node> {
  const found = new Set(nodes);
  for (const node of found) {
    for (const part of readNodes(analysis, node)) {
      found.add(sourceAt(analysis, part) ?? node);
    }
  }
  return found;
}

/** What the conditions of a program read, which stays the same while it is checked. */
const testedSources = new WeakMap<Analysis, ReadonlySet<Node>>();

function testedIn(analysis: Analysis): ReadonlySet<Node> {
  const known = testedSources.get(analysis);
  if (known !== undefined) {
    return known;
  }
  const conditions = projectNodes(analysis)
    .map(conditionOf)
    .filter((condition) => condition !== undefined);
  const tested = sourcesOf(analysis, conditions);
  testedSources.set(analysis, tested);
  return tested;
}

/** Whether some condition reads a constant behind `node`, which can switch the code around it off. */
export function isTested(analysis: Analysis, node: Node): boolean {
  return !sourcesOf(analysis, [node]).isDisjointFrom(testedIn(analysis));
}
