import {
  type ForOfStatement,
  type Node,
  type VariableDeclaration,
  isIdentifier,
  isObjectBindingPattern,
  isVariableDeclarationList,
} from "typescript/ast";

import { U16, declare, headerElement } from "../ctypes.ts";
import type { Expr, FunctionScope } from "../types.ts";
import { arrayView, hasHeader, lengthOf, readElement } from "./elements.ts";
import { defineHeldName } from "./pointers.ts";
import { canPause } from "./promises.ts";
import { inRegion } from "./regions.ts";
import { lowerLoopBody } from "./statements.ts";
import { fail, localName } from "./values.ts";
import { defineFromValue, lowerPattern } from "./variables.ts";

/** The loop position; it lives in the frame when the task can pause inside the loop. */
function indexOf(scope: FunctionScope, body: Node): readonly [code: string, start: string] {
  const name = localName(scope, "index");
  if (scope.unit?.suspends === true && canPause(scope.codegen.analysis, body)) {
    scope.frameFields.push({ name, type: U16 });
    return [`f->${name}`, `f->${name} = 0`];
  }
  return [name, `uint16_t ${name} = 0`];
}

/** Structs in flash are copied by a function, once for all destructured fields. */
export function readOnce(scope: FunctionScope, value: Expr): Expr {
  if (!value.code.includes("(")) {
    return value;
  }
  const code = localName(scope, "source");
  scope.lines.push(`${declare(value.type, code)} = ${value.code};`, `(void)${code};`);
  return { code, type: value.type };
}

function defineElement(scope: FunctionScope, node: VariableDeclaration, value: Expr): void {
  const { name } = node;
  if (headerElement(value.type) !== undefined) {
    defineHeldName(scope, node, value);
  } else if (isObjectBindingPattern(name)) {
    const source = readOnce(scope, value);
    lowerPattern(scope, name, () => source);
  } else if (isIdentifier(name)) {
    defineFromValue(scope, name, name, value);
  } else {
    fail(scope, name, "array destructuring is not supported");
  }
}

function lowerElements(
  scope: FunctionScope,
  { expression, statement }: ForOfStatement,
  variable: VariableDeclaration,
): void {
  const array = arrayView(scope, expression);
  if (array === undefined) {
    return;
  }
  const [index, start] = indexOf(scope, statement);
  const test = `${index} ${hasHeader(array) ? "<" : "!="} ${lengthOf(array)}`;
  scope.lines.push(`for (${start}; ${test}; ${index}++) {`);
  defineElement(scope, variable, readElement(scope, array, index));
  lowerLoopBody(scope, statement);
  scope.lines.push("}");
}

export function lowerForOf(scope: FunctionScope, node: ForOfStatement): void {
  const { initializer, awaitModifier } = node;
  const variable = isVariableDeclarationList(initializer) ? initializer.declarations[0] : undefined;
  if (awaitModifier !== undefined || variable === undefined) {
    fail(scope, node, "write this loop as `for (const value of values)`");
    return;
  }
  inRegion(scope, "block", node, () => lowerElements(scope, node, variable));
}
