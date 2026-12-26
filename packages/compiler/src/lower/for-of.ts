import {
  type ForOfStatement,
  type Node,
  type VariableDeclaration,
  isIdentifier,
  isObjectBindingPattern,
  isVariableDeclarationList,
} from "typescript/ast";

import { resolveRef } from "../analysis/refs.ts";
import { containsAwait, unwrap } from "../ast.ts";
import { U16, declare } from "../ctypes.ts";
import type { ArrayInstance, Expr, FunctionScope } from "../types.ts";
import { arrayOf, createElements, readElement } from "./arrays.ts";
import { lowerLoopBody } from "./statements.ts";
import { fail, localName } from "./values.ts";
import { defineLocal, lowerPattern } from "./variables.ts";

function sourceOf(scope: FunctionScope, node: Node): ArrayInstance | undefined {
  const ref = resolveRef(scope.codegen.analysis, node);
  if (ref?.kind !== "array") {
    fail(scope, node, "only arrays can be iterated");
    return undefined;
  }
  const isCreatedHere = ref.node === unwrap(node);
  return isCreatedHere ? createElements(scope, ref.node) : arrayOf(scope, ref.node, node);
}

/** The loop position; it lives in the frame when the task can pause inside the loop. */
function indexOf(scope: FunctionScope, body: Node): readonly [code: string, start: string] {
  const name = localName(scope, "index");
  if (scope.unit?.suspends === true && containsAwait(body)) {
    scope.frameFields.push({ name, type: U16 });
    return [`f->${name}`, `f->${name} = 0`];
  }
  return [name, `uint16_t ${name} = 0`];
}

/** Structs in flash are copied by a function, once for all destructured fields. */
function readOnce(scope: FunctionScope, value: Expr): Expr {
  if (!value.code.includes("(")) {
    return value;
  }
  const code = localName(scope, "source");
  scope.lines.push(`${declare(value.type, code)} = ${value.code};`, `(void)${code};`);
  return { code, type: value.type };
}

function defineElement(scope: FunctionScope, { name }: VariableDeclaration, value: Expr): void {
  if (isObjectBindingPattern(name)) {
    const source = readOnce(scope, value);
    lowerPattern(scope, name, () => source);
  } else if (isIdentifier(name)) {
    defineLocal(scope, name, value.type, value.code);
  } else {
    fail(scope, name, "array destructuring is not supported");
  }
}

function lowerElements(
  scope: FunctionScope,
  { expression, statement }: ForOfStatement,
  variable: VariableDeclaration,
): void {
  const array = sourceOf(scope, expression);
  if (array === undefined) {
    return;
  }
  const [index, start] = indexOf(scope, statement);
  scope.lines.push(`for (${start}; ${index} != ${array.length}; ${index}++) {`);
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
  lowerElements(scope, node, variable);
}
