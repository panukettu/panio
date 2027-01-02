import {
  type BinaryExpression,
  type Node,
  SyntaxKind,
  isBinaryExpression,
  isBindingElement,
} from "tsrs/ast";

import { descendants } from "../ast.ts";
import type { Analysis } from "../types.ts";
import { evaluate } from "./constants.ts";
import { DIVISIONS, isTested, sourcesOf } from "./guards.ts";
import { accessKey, elementKey } from "./refs.ts";

const QUOTIENTS = new Set([SyntaxKind.SlashToken, SyntaxKind.SlashEqualsToken]);

/** `xs.length`, or `length` in `const { length } = xs`. */
function isLength(analysis: Analysis, node: Node): boolean {
  return isBindingElement(node)
    ? elementKey(node, analysis) === "length"
    : accessKey(analysis, node) === "length";
}

/** Nothing divides by the length of an empty array while the array is empty on purpose. */
function readsLength(analysis: Analysis, divisor: Node): boolean {
  return [...sourcesOf(analysis, [divisor])]
    .flatMap((source) => [source, ...descendants(source)])
    .some((node) => isLength(analysis, node));
}

/** People write `1 / 0` on purpose, for infinity. */
function dividesByZero(analysis: Analysis, { left, operatorToken, right }: BinaryExpression) {
  const { kind } = operatorToken;
  return (
    DIVISIONS.has(kind) &&
    evaluate(analysis, right) === 0 &&
    (!QUOTIENTS.has(kind) || (evaluate(analysis, left) ?? 0) === 0)
  );
}

function divisionMessage({ operatorToken }: BinaryExpression): string {
  const result = QUOTIENTS.has(operatorToken.kind)
    ? "the result is never a finite number"
    : "there is no remainder: Bun gets `NaN`, and integers on the device get 0";
  return `this divisor is always 0, so ${result}`;
}

export function checkDivisions(analysis: Analysis, nodes: readonly Node[]): void {
  for (const node of nodes.filter(isBinaryExpression)) {
    const { right } = node;
    const isMistake =
      dividesByZero(analysis, node) && !readsLength(analysis, right) && !isTested(analysis, right);
    if (isMistake) {
      analysis.reporter.warn(right, "DIVISION_BY_ZERO", divisionMessage(node));
    }
  }
}
