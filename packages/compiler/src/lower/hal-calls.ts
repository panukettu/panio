import type { Node } from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { BOOL, U8, VOID, isManaged, isSlice, resultOf, spell } from "../ctypes.ts";
import type {
  ArrayView,
  CType,
  Expr,
  FunctionScope,
  StructType,
  TextPart,
  TextTarget,
} from "../types.ts";
import { awaitWhile } from "./await.ts";
import { lengthOf, markChange } from "./elements.ts";
import { heapPlace } from "./items.ts";
import { formatInto } from "./text.ts";
import { dataOf } from "./transfers.ts";
import { stringLiteral, temporary, use } from "./values.ts";

/** What an operation tells the program when it is done. */
export function resultType({ fields }: StructType): CType {
  return fields.find(({ name }) => name === "result")?.type ?? VOID;
}

/** A call that is done when it returns; `run` gets the place for the reason of a failure. */
export function checkedCall(scope: FunctionScope, run: (error: string) => string): Expr {
  const type = resultOf(scope.codegen.analysis.project.structs, VOID);
  const result = temporary(scope, "done", type);
  scope.lines.push(`${result}.ok = ${run(`&${result}.error`)};`);
  return { code: result, type };
}

/** Waits until `fn` of a driver is done, which gets `args` and the task. */
export function awaitDriver(
  scope: FunctionScope,
  call: Node,
  fn: string,
  args: readonly string[],
): void {
  const poll = `${use(scope.codegen, fn)}(${[...args, "ctx"].join(", ")})`;
  awaitWhile(scope, call, `${poll} == PANIO_POLL_PENDING`);
}

/* ---- Arrays ---- */

/** An array on the heap moves when another handler adds to it, which the HAL would not notice. */
function canMove(view: ArrayView): boolean {
  return view.storage === "param" && view.isHeap;
}

function byteCount({ element }: ArrayView, length: string): string {
  return element === U8 || spell(element) === spell(U8)
    ? length
    : `${length} * sizeof(${spell(element)})`;
}

export function receivingData({ codegen }: FunctionScope, call: Node, view: ArrayView): string {
  return canMove(view)
    ? `panio_heap_alloc(${byteCount(view, lengthOf(view))}, ${heapPlace(codegen, call)})`
    : dataOf(view);
}

/** What the HAL has received: a C pointer, and the number of elements there. */
export interface Received {
  readonly data: string;
  readonly length: string;
}

/** What is in the array of an operation, unless that has failed. */
export function receivedBy(op: string): Received {
  return { data: `${op}.data`, length: `${op}.result.ok ? ${op}.len : 0` };
}

export function finishReceiving(
  scope: FunctionScope,
  view: ArrayView,
  { data, length }: Received,
): void {
  const { codegen, lines } = scope;
  if (canMove(view)) {
    const sizes = [byteCount(view, lengthOf(view)), data, byteCount(view, `(${length})`)];
    lines.push(`${use(codegen, "panio_bytes_take")}(${[dataOf(view), ...sizes].join(", ")});`);
  }
  const mark = markChange(scope, view);
  if (mark !== "") {
    lines.push(`if ((${length}) != 0) ${mark};`);
  }
}

export function sendingData({ codegen }: FunctionScope, call: Node, view: ArrayView): string {
  const args = [dataOf(view), byteCount(view, lengthOf(view)), heapPlace(codegen, call)];
  return canMove(view) ? `${use(codegen, "panio_bytes_copy")}(${args.join(", ")})` : dataOf(view);
}

/** `data` is where the operation has the pointer to what it has sent. */
export function finishSending({ lines }: FunctionScope, view: ArrayView, data: string): void {
  if (canMove(view)) {
    lines.push(`panio_heap_free((void *)${data});`);
  }
}

/* ---- Texts ---- */

/** Formats the parts of a text into the frame of an operation, and returns the flag for one that does not fit. */
export function formatText(
  scope: FunctionScope,
  parts: readonly TextPart[],
  { chars, length }: Pick<TextTarget, "chars" | "length">,
): string {
  const overflow = temporary(scope, "cut", BOOL);
  scope.lines.push(`${overflow} = false;`);
  const target = { chars, capacity: `sizeof ${chars}`, overflow };
  formatInto(scope, parts, length === undefined ? target : { ...target, length });
  return overflow;
}

/** The text in C, unless it has to be formatted. */
export function constantText({ codegen }: FunctionScope, node: Node): string | undefined {
  const constant = evaluate(codegen.analysis, node);
  return typeof constant === "string" ? stringLiteral(constant) : undefined;
}

/** Without a heap, a text of a device is only borrowed until a task reads the next one. */
export function deviceText({ codegen }: FunctionScope, call: Node, chars: string): string {
  const { text } = codegen.analysis.project.facts;
  if (isManaged(text)) {
    return `${use(codegen, "panio_string_copy")}(${chars}, ${heapPlace(codegen, call)})`;
  }
  return isSlice(text) ? `${use(codegen, "panio_slice_of")}(${chars})` : chars;
}
