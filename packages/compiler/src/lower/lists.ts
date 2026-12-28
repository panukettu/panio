import type { Node } from "typescript/ast";

import { headerElement } from "../ctypes.ts";
import type { Expr, FunctionScope } from "../types.ts";
import { calledValue } from "./calls.ts";
import { heapPlace } from "./items.ts";
import { heapCall } from "./managed.ts";
import { temporary } from "./values.ts";

/** The device uses the memory of its list again, so a program with a heap gets a copy. */
export function keepList(scope: FunctionScope, node: Node, result: Expr): Expr {
  const { codegen, lines } = scope;
  const { code, type } = result;
  const list =
    type.kind === "struct" ? type.fields.find(({ name }) => name === "value") : undefined;
  const element = list && headerElement(list.type);
  if (codegen.analysis.heap === undefined || list === undefined || element === undefined) {
    return result;
  }
  const source = temporary(scope, "list", list.type);
  const place = heapPlace(codegen, node);
  const copy = `${code}.value`;
  lines.push(
    `if (${code}.ok) {`,
    `${source} = ${copy};`,
    `${copy} = NULL;`,
    `${heapCall(codegen, "renew", element, [`&${copy}`, place])};`,
    `(void)${heapCall(codegen, "extend", element, [copy, `${source}->length`, place])};`,
    `if (${source}->length != 0) memcpy(${copy}->data, ${source}->data, ${source}->length * sizeof *${source}->data);`,
    "}",
  );
  return calledValue(scope, result);
}
