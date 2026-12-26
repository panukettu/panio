import {
  type Node,
  SyntaxKind,
  isBinaryExpression,
  isCallExpression,
  isTemplateExpression,
  isTemplateSpan,
} from "typescript/ast";

import { outermost } from "../ast.ts";
import { isScalar, isString } from "../ctypes.ts";
import type { Analysis, TypeFact } from "../types.ts";
import { arrayCallAt } from "./callbacks.ts";
import { evaluate } from "./constants.ts";
import { resolveRef, rootOf } from "./refs.ts";

function isText(fact: TypeFact | undefined): boolean {
  return fact !== undefined && (isString(fact) || isScalar(fact, "symbol"));
}

/** Whether `+` or `+=` concatenates here. */
export function isConcatenation({ project }: Analysis, node: Node): boolean {
  if (!isBinaryExpression(node)) {
    return false;
  }
  const { left, operatorToken, right } = node;
  const { ofNode } = project.facts;
  const isSum =
    operatorToken.kind === SyntaxKind.PlusToken ||
    operatorToken.kind === SyntaxKind.PlusEqualsToken;
  return isSum && [left, right].some((side) => isText(ofNode.get(side)));
}

export function isJoin({ project }: Analysis, node: Node): boolean {
  return arrayCallAt(project, node)?.method === "join";
}

/** The text that has `node` as one of its parts. */
function enclosingText(analysis: Analysis, node: Node): Node | undefined {
  const { parent } = outermost(node);
  if (isTemplateSpan(parent)) {
    return parent.parent;
  }
  const isPart =
    isConcatenation(analysis, parent) &&
    isBinaryExpression(parent) &&
    parent.operatorToken.kind === SyntaxKind.PlusToken;
  return isPart ? parent : undefined;
}

/** Whether a device or the log takes the text right away, so that nothing has to keep it. */
function isConsumed(analysis: Analysis, node: Node): boolean {
  const { parent } = outermost(node);
  const callee = isCallExpression(parent) ? resolveRef(analysis, parent.expression) : undefined;
  if (callee?.kind === "builtin") {
    return callee.name === "log";
  }
  const root = callee?.kind === "member" ? rootOf(callee) : undefined;
  return root?.kind === "instance" && root.className !== "Channel";
}

/** Whether `node` builds a string that the program keeps, for which it needs memory. */
export function buildsText(analysis: Analysis, node: Node): boolean {
  const isBuilt =
    isTemplateExpression(node) || isConcatenation(analysis, node) || isJoin(analysis, node);
  return (
    isBuilt &&
    evaluate(analysis, node) === undefined &&
    enclosingText(analysis, node) === undefined &&
    !isConsumed(analysis, node)
  );
}

/** Without a heap, a text can only go straight to a device or to the log. */
export function checkTexts(analysis: Analysis, nodes: readonly Node[]): boolean {
  const { heap, reporter } = analysis;
  const built = heap === undefined ? nodes.filter((node) => buildsText(analysis, node)) : [];
  for (const node of built) {
    const message =
      "a string that is built at runtime and kept lives on the heap; set `memory.heap` in panio.config.ts, or log it right here";
    reporter.error(node, "DYNAMIC_ALLOC", message);
  }
  return built.length === 0;
}
