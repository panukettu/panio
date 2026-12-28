import type { Node } from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { BOOL, U16, U8, VOID, isManaged, isSlice, resultOf, spell } from "../ctypes.ts";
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

function isBytes({ element }: ArrayView): boolean {
  return spell(element) === spell(U8);
}

function byteCount(view: ArrayView, length: string): string {
  return isBytes(view) ? length : `${length} * sizeof(${spell(view.element)})`;
}

export function receivingData({ codegen }: FunctionScope, call: Node, view: ArrayView): string {
  return canMove(view)
    ? `panio_heap_alloc(${byteCount(view, lengthOf(view))}, ${heapPlace(codegen, call)})`
    : dataOf(view);
}

/** What the HAL has received. */
export interface Received {
  /** The operation in C, whose `data` points to the elements. */
  readonly op: string;
  /** The number of elements there. */
  readonly length: string;
  /** Where the result tells the program that number, if it does. */
  readonly count?: string;
}

/** What is in the array of an operation, unless that has failed. */
export function receivedBy(op: string, count?: string): Received {
  const length = `${op}.result.ok ? ${op}.len : 0`;
  return { op, length, ...(count !== undefined && { count: `${op}.result.${count}` }) };
}

/** Puts the elements in the array, and returns how many of them that still has room for. */
function takeReceived(
  scope: FunctionScope,
  view: ArrayView,
  { op, length, count }: Received,
): string {
  const { codegen, lines } = scope;
  const sizes = [byteCount(view, lengthOf(view)), `${op}.data`, byteCount(view, `(${length})`)];
  const take = `${use(codegen, "panio_bytes_take")}(${[dataOf(view), ...sizes].join(", ")})`;
  const taken = temporary(scope, "taken", U16);
  const elements = isBytes(view) ? take : `(${take} / sizeof(${spell(view.element)}))`;
  lines.push(`${taken} = (uint16_t)${elements};`);
  lines.push(count === undefined ? `(void)${taken};` : `if (${op}.result.ok) ${count} = ${taken};`);
  return taken;
}

export function finishReceiving(scope: FunctionScope, view: ArrayView, received: Received): void {
  const length = canMove(view) ? takeReceived(scope, view, received) : `(${received.length})`;
  const mark = markChange(scope, view);
  if (mark !== "") {
    scope.lines.push(`if (${length} != 0) ${mark};`);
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
