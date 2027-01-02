import {
  type ElementAccessExpression,
  type Identifier,
  type Node,
  type ParameterDeclaration,
  SyntaxKind,
  isAwaitExpression,
  isBinaryExpression,
  isCallExpression,
  isConditionalExpression,
  isExpression,
  isIdentifier,
} from "tsrs/ast";

import { arraySource, isFusedFilter } from "../analysis/arrays.ts";
import { MAX_ELEMENTS, evaluate } from "../analysis/constants.ts";
import { isHeldRead } from "../analysis/held.ts";
import { accessKey, isImmutable, namesReadonly, resolveRef } from "../analysis/refs.ts";
import { canBeSame } from "../analysis/resizes.ts";
import {
  descendants,
  isArrayNode,
  isFunctionNode,
  isMemberNode,
  outermost,
  unwrap,
  writtenTarget,
} from "../ast.ts";
import {
  I64,
  U16,
  U32,
  abiOf,
  bare,
  describeType,
  headerElement,
  headerOf,
  intOf,
  layoutOf,
  pointerTo,
  spell,
  valueType,
} from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type {
  ArrayParam,
  ArrayView,
  CType,
  Expr,
  FunctionScope,
  OptionalExpr,
  Ref,
  ScalarType,
  ValueLog,
} from "../types.ts";
import { createElements, elementType, slotOf } from "./arrays.ts";
import { combineNumbers, lowerExpression } from "./expressions.ts";
import { commonNumber, isWide } from "./numbers.ts";
import { checkOperandOrder } from "./order.ts";
import { chosenArray, currentArray, describePointer, findSlot, heldView } from "./pointers.ts";
import { calledArray } from "./results.ts";
import { countMatches } from "./transforms.ts";
import { INVALID, capture, cast, constantExpr, fail, group, temporary, use } from "./values.ts";

/** A checked position in an array. */
interface Slot {
  readonly array: ArrayView;
  readonly index: string;
  /** C condition for an index inside the array; absent for constant indices. */
  readonly isInside?: string;
}

/** Runs the C expression that evaluates an index, and returns what the condition has to include. */
type RunIndex = (code: string) => string;

const STABLE_INDEX = /^(?:f->)?v_\w+$/u;

/* ---- Views ---- */

/** The array that a parameter stands for; inline callbacks share those of the function around them. */
function paramView(
  scope: FunctionScope,
  node: Node,
  parameter: ParameterDeclaration,
): ArrayParam | undefined {
  const view = scope.unit?.arrayParams.get(parameter) ?? findSlot(scope, parameter);
  if (view === undefined) {
    fail(scope, node, "this array belongs to another function");
  }
  return view;
}

/** The storage of the array that `node` stands for, whose code has run already. */
export function viewOf(
  scope: FunctionScope,
  node: Node,
  ref: Ref | undefined,
): ArrayView | undefined {
  if (ref?.kind === "arrayParam") {
    return paramView(scope, node, ref.node);
  }
  if (ref?.kind === "array") {
    return slotOf(scope, ref.node, node);
  }
  if (ref?.kind === "arrayPointer") {
    return currentArray(scope, node, ref.node);
  }
  fail(scope, node, "only arrays that are named or created here can be used like this");
  return undefined;
}

/** The array that `node` names, creates or results in; emits the code that has to run for it. */
export function arrayView(scope: FunctionScope, node: Node): ArrayView | undefined {
  const target = unwrap(node);
  const view = evaluatedView(scope, target);
  if (view !== undefined) {
    scope.views.set(target, view);
  }
  return view;
}

/** The array that an expression itself makes or chooses. */
function ownView(scope: FunctionScope, node: Node, ref: Ref | undefined): ArrayView | undefined {
  if (isConditionalExpression(node)) {
    return chosenArray(scope, node);
  }
  return isArrayNode(node) ? createElements(scope, node) : viewOf(scope, node, ref);
}

function evaluatedView(scope: FunctionScope, target: Node): ArrayView | undefined {
  if (isExpression(target) && isHeldRead(scope.codegen.analysis, target)) {
    return heldView(scope, target);
  }
  if (isAwaitExpression(target) || (isCallExpression(target) && !isArrayNode(target))) {
    return calledArray(scope, target);
  }
  const ref = resolveRef(scope.codegen.analysis, target);
  return arraySource(ref) === target ? ownView(scope, target, ref) : viewOf(scope, target, ref);
}

/** Whether only the header knows how many elements there are. */
export function hasHeader(view: ArrayView): boolean {
  return view.storage === "param" || view.isGrowable;
}

export function lengthOf(view: ArrayView): string {
  if (view.storage === "param") {
    return `${view.code}->length`;
  }
  return view.isGrowable ? `${view.header}.length` : String(view.length);
}

export function capacityOf(view: ArrayView): string {
  return view.storage === "param" ? `${view.code}->capacity` : String(view.capacity);
}

/** The most elements that the array can have, as far as this function knows. */
export function maxLength(view: ArrayView): number {
  return view.storage === "param" ? MAX_ELEMENTS : view.capacity;
}

/** The number that a name for an array has instead of its elements. */
function namedCount(scope: FunctionScope, node: Identifier): Expr {
  const binding = resolveBinding(scope.codegen.analysis.project, node);
  const count = binding?.kind === "declaration" ? scope.locals.get(binding.node) : undefined;
  return count ?? INVALID;
}

/** The length of the array that `node` stands for, after its code has run. */
export function lowerLength(scope: FunctionScope, node: Node): Expr {
  const { analysis } = scope.codegen;
  const target = unwrap(node);
  const source = arraySource(resolveRef(analysis, target));
  if (source !== undefined && isFusedFilter(analysis, source)) {
    return isIdentifier(target) ? namedCount(scope, target) : countMatches(scope, source);
  }
  const view = arrayView(scope, target);
  if (view === undefined) {
    return INVALID;
  }
  return view.storage === "param" || view.isGrowable
    ? { code: lengthOf(view), type: U16 }
    : constantExpr(scope, view.length);
}

/** Byte length of a typed array from its element count, widened to `u32` when element size > 1. */
export function byteLengthFrom(scope: FunctionScope, length: Expr, bytes: number): Expr {
  if (length === INVALID) {
    return INVALID;
  }
  if (typeof length.constant === "number") {
    return constantExpr(scope, length.constant * bytes);
  }
  return bytes === 1
    ? length
    : { code: `((uint32_t)${group(length.code)} * ${bytes}u)`, type: U32 };
}

export function lowerByteLength(scope: FunctionScope, node: Node, bytes: number): Expr {
  return byteLengthFrom(scope, lowerLength(scope, node), bytes);
}

export function lowerBytesPerElement(scope: FunctionScope, node: Node, bytes: number): Expr {
  return arrayView(scope, node) === undefined ? INVALID : constantExpr(scope, bytes);
}

/** The variable with the slot of the first element, if that is not always the first slot. */
export function headOf(view: ArrayView): string | undefined {
  return view.storage === "param" ? undefined : view.head;
}

/** Puts the first element in the first slot again, for an array that is empty or starts over. */
export function rewind(view: ArrayView): readonly string[] {
  const head = headOf(view);
  return head === undefined ? [] : [`${head} = 0;`];
}

/** The slot of a ring for an index, which goes around the end. */
export function ringSlot(view: ArrayView, head: string, index: string): string {
  return `panio_ring_at(${head}, ${index}, ${capacityOf(view)})`;
}

export function placeAt(view: ArrayView, index: string): string {
  const head = headOf(view);
  const slot = head === undefined ? index : ringSlot(view, head, index);
  return `${view.code}${view.storage === "param" ? "->data" : ""}[${slot}]`;
}

/* ---- Reading ---- */

/** On AVR, flash has its own address space and needs its own instructions. */
function readFlash(scope: FunctionScope, place: string, element: CType): string {
  const spelled = spell(element);
  if (element.kind === "scalar" && layoutOf(element, abiOf("avr")).size === 1) {
    return `(${spelled})PANIO_READ_U8(&${place})`;
  }
  const reader = `panio_read_${spelled.replaceAll(/\W+/gu, "_")}`;
  scope.codegen.flashReads.set(reader, element);
  return `${reader}(&${place})`;
}

/** An array that a function cannot change may be in flash, which only its header tells. */
function readHeader({ codegen }: FunctionScope, view: ArrayParam, index: string): string {
  const reader = `panio_arr_read_${describeType(view.element)}`;
  codegen.headerReads.set(reader, bare(view.element));
  return `${reader}(${view.code}, ${index})`;
}

export function readElement(scope: FunctionScope, view: ArrayView, index: string): Expr {
  const type = valueType(view.element);
  const place = placeAt(view, index);
  if (scope.codegen.analysis.project.board.hal !== "avr") {
    return { code: place, type };
  }
  if (view.storage === "param" && view.isReadonly) {
    return { code: readHeader(scope, view, index), type };
  }
  return { code: view.storage === "flash" ? readFlash(scope, place, view.element) : place, type };
}

/* ---- Indices ---- */

function constantSlot(scope: FunctionScope, node: Node, array: ArrayView, index: number): Slot {
  const isParam = array.storage === "param";
  if (!Number.isInteger(index) || index < 0 || index >= maxLength(array)) {
    const count = hasHeader(array) ? `at most ${maxLength(array)}` : String(maxLength(array));
    const size = isParam ? "no element" : `${count} elements, so there is none`;
    const message = `\`${array.name}\` has ${size} at ${index}`;
    scope.codegen.analysis.reporter.error(node, "ARRAY_INDEX", message);
    return { array, index: "0" };
  }
  const slot = { array, index: String(index) };
  return hasHeader(array) ? { ...slot, isInside: `${lengthOf(array)} > ${index}` } : slot;
}

/** Negative indices become large ones, so that one comparison finds both. */
function unsignedType(type: CType): ScalarType {
  const name = intOf(type);
  return name === "u32" || name === "i32" ? U32 : U16;
}

const EXACT = new Set([SyntaxKind.PlusToken, SyntaxKind.MinusToken, SyntaxKind.AsteriskToken]);

function storeIndexLeft(scope: FunctionScope, left: Expr, setup: readonly string[]): Expr {
  const isKept = left !== INVALID && left.constant === undefined && left.type.kind !== "void";
  const kept = isKept ? temporary(scope, "left", left.type) : undefined;
  if (kept !== undefined) {
    scope.lines.push(`${kept} = ${left.code};`);
  }
  scope.lines.push(...setup);
  return kept === undefined ? left : { code: kept, type: left.type };
}

/** Calculates with a `u32` in 64 bits: a sum that wrapped could name an existing element. */
function lowerIndex(scope: FunctionScope, node: Node): Expr {
  const target = unwrap(node);
  const isExact = isBinaryExpression(target) && EXACT.has(target.operatorToken.kind);
  if (!isExact || evaluate(scope.codegen.analysis, target) !== undefined) {
    return lowerExpression(scope, target);
  }
  checkOperandOrder(scope, target, [target.left, target.right]);
  const left = lowerIndex(scope, target.left);
  const right = capture(scope, () => lowerIndex(scope, target.right));
  const kept = right.setup.length === 0 ? left : storeIndexLeft(scope, left, right.setup);
  const isUnsigned = commonNumber([kept, right.value]).name === "u32";
  const operands = {
    left: isUnsigned ? { code: cast(kept, I64), type: I64 } : kept,
    right: right.value,
  };
  return combineNumbers(scope, target, target.operatorToken.kind, operands);
}

/** An index as an integer, which can still be outside any array. */
export function integerIndex(
  scope: FunctionScope,
  node: Node,
  index = lowerIndex(scope, node),
): Expr {
  if (index === INVALID || intOf(index.type) !== undefined) {
    return index;
  }
  const message = "an index must be an integer; use `Math.floor` or `| 0`";
  scope.codegen.analysis.reporter.error(node, "LOSSY_NUMBER", message);
  return INVALID;
}

function narrowIndex(scope: FunctionScope, index: Expr): Expr {
  return isWide(index)
    ? { code: `${use(scope.codegen, "panio_index_i64")}(${index.code})`, type: U16 }
    : index;
}

/** Whether a callback or assignment in the stored value can change the index. */
function canStillChange(index: Node): boolean {
  const target = outermost(index.parent);
  const { parent } = target;
  const isTarget = isBinaryExpression(parent) && parent.left === target;
  return (
    isTarget &&
    [parent.right, ...descendants(parent.right)].some(
      (node) => isFunctionNode(node) || writtenTarget(node) !== undefined,
    )
  );
}

/**
 * An index that is only known at run time; `run` makes sure that it is evaluated once, and before the
 * length that it can change.
 */
function dynamicSlot(scope: FunctionScope, node: Node, array: ArrayView, run: RunIndex): Slot {
  const { code, type } = narrowIndex(scope, integerIndex(scope, node));
  if (!hasHeader(array) && maxLength(array) === 0) {
    const evaluated = run(`(void)${group(code)}`);
    return { array, index: "0", isInside: evaluated === "" ? "false" : `(${evaluated}, false)` };
  }
  const unsigned = unsignedType(type);
  if (STABLE_INDEX.test(code) && !canStillChange(node)) {
    return { array, index: code, isInside: `(${spell(unsigned)})${code} < ${lengthOf(array)}` };
  }
  const index = temporary(scope, "at", unsigned);
  const evaluated = run(`${index} = (${spell(unsigned)})${group(code)}`);
  const test = `${index} < ${lengthOf(array)}`;
  return { array, index, isInside: evaluated === "" ? test : `(${evaluated}, ${test})` };
}

function slotAt(
  scope: FunctionScope,
  { argumentExpression }: ElementAccessExpression,
  array: ArrayView,
  run: RunIndex,
): Slot {
  const constant = evaluate(scope.codegen.analysis, argumentExpression);
  return typeof constant === "number"
    ? constantSlot(scope, argumentExpression, array, constant)
    : dynamicSlot(scope, argumentExpression, array, run);
}

/** `xs[i]` as a value that is missing outside the array. */
export function elementAt(
  scope: FunctionScope,
  node: ElementAccessExpression,
  view = arrayView(scope, node.expression),
): OptionalExpr | undefined {
  const slot = view && slotAt(scope, node, view, (code) => `(${code})`);
  return (
    slot && {
      value: readElement(scope, slot.array, slot.index),
      ...(slot.isInside !== undefined && { isPresent: `(${slot.isInside})` }),
    }
  );
}

/* ---- Writing ---- */

/** An element that can be assigned. */
export interface ElementTarget {
  readonly type: CType;
  readonly code: string;
  readonly isInside?: string;
  /** The expression that tells the watchers of the array that it changed; empty without any. */
  readonly mark: string;
}

export function markChange({ codegen }: FunctionScope, view: ArrayView): string {
  if (view.storage !== "param") {
    return view.watchBit === undefined ? "" : `panio_rt_mark_dirty(&g_rt0, ${view.watchBit})`;
  }
  const isWatching =
    view.isObserved &&
    codegen.model.registrations.some(
      (entry) => entry.kind === "watch" && entry.field.kind === "array",
    );
  return isWatching ? `${use(codegen, "panio_arr_mark")}(${view.code}->watch)` : "";
}

/** Whether nothing on the way to the array is `readonly`, which a cast does not change. */
export function isWritable(
  { codegen: { analysis } }: FunctionScope,
  node: Node,
  view: ArrayView,
): boolean {
  if (namesReadonly(analysis, node)) {
    return false;
  }
  const ref = resolveRef(analysis, node);
  return view.storage === "param"
    ? !view.isReadonly
    : ref?.kind !== "array" || !isImmutable(analysis, ref.node);
}

/** Whether `node` is written as the length of the array that `array` can name in some call. */
function isLengthOf({ codegen: { analysis } }: FunctionScope, node: Node, array: Node): boolean {
  const target = unwrap(node);
  const isLength = isMemberNode(target) && accessKey(analysis, target) === "length";
  const measured = isLength ? arraySource(resolveRef(analysis, target.expression)) : undefined;
  const written = arraySource(resolveRef(analysis, array));
  return measured !== undefined && written !== undefined && canBeSame(analysis, measured, written);
}

/** The array whose element an assignment changes, unless that is not possible. */
function writtenArray(scope: FunctionScope, node: ElementAccessExpression): ArrayView | undefined {
  const { expression, argumentExpression } = node;
  const view = arrayView(scope, expression);
  if (view === undefined) {
    return undefined;
  }
  if (!isWritable(scope, expression, view)) {
    fail(scope, node, "this array is `readonly` or has no name, so its elements cannot change");
    return undefined;
  }
  if (isLengthOf(scope, argumentExpression, expression)) {
    const message = `this adds an element to \`${view.name}\`; use \`${view.name}.push(...)\``;
    scope.codegen.analysis.reporter.error(node, "ARRAY_INDEX", message);
    return undefined;
  }
  return view;
}

/** `xs[i]` as the target of an assignment, whose index is evaluated first. */
export function elementTarget(
  scope: FunctionScope,
  node: ElementAccessExpression,
): ElementTarget | undefined {
  const view = writtenArray(scope, node);
  if (view === undefined) {
    return undefined;
  }
  const { index, isInside } = slotAt(scope, node, view, (code) => {
    scope.lines.push(`${code};`);
    return "";
  });
  return {
    type: view.element,
    code: placeAt(view, index),
    mark: markChange(scope, view),
    ...(isInside !== undefined && { isInside }),
  };
}

/* ---- Arguments ---- */

function elementOf(scope: FunctionScope, ref: Ref | undefined): CType | undefined {
  switch (ref?.kind) {
    case "arrayParam": {
      return scope.unit?.arrayParams.get(ref.node)?.element;
    }
    case "arrayPointer": {
      return describePointer(scope.codegen, ref.node).element;
    }
    case "array": {
      return elementType(scope, ref.node);
    }
    default: {
      return undefined;
    }
  }
}

/** The type of an array argument, which decides what copy of the function is called. */
export function arrayArgument(
  scope: FunctionScope,
  { name }: ParameterDeclaration,
  value: Node,
): CType | undefined {
  const { analysis } = scope.codegen;
  const isArray = analysis.project.facts.ofNode.get(name)?.kind === "sequence";
  const element = isArray ? elementOf(scope, resolveRef(analysis, value)) : undefined;
  return element && pointerTo(headerOf(element));
}

/** What a function gets instead of the array: a pointer to its header. */
export function pointerOf(view: ArrayView): string {
  return view.storage === "param" ? view.code : `&${view.header ?? ""}`;
}

export function headerPointer(view: ArrayView): Expr {
  return { code: pointerOf(view), type: pointerTo(headerOf(view.element)) };
}

/** What records the numbers in elements, also in those of arrays inside them. */
function logOf(element: CType): ValueLog | undefined {
  const inner = headerElement(element);
  if (inner !== undefined) {
    return logOf(inner);
  }
  return element.kind === "scalar" ? element.log : undefined;
}

/** What a function stores in `parameter` belongs to the array that was passed. */
export function connectArrays(
  { codegen }: FunctionScope,
  view: ArrayView,
  { element }: ArrayParam,
): void {
  const [from, to] = [logOf(element), logOf(view.element)];
  if (from !== undefined && to !== undefined) {
    codegen.flows.push({ from, to });
  }
}

/** Passes an array to a function, which gets a pointer to the header. */
export function passArray(
  scope: FunctionScope,
  node: Node,
  parameter: ArrayParam,
  view = arrayView(scope, node),
): string {
  if (view === undefined) {
    return INVALID.code;
  }
  if (!parameter.isReadonly && !isWritable(scope, node, view)) {
    const message = `\`${unwrap(node).getText()}\` is \`readonly\`, but the function could change it; declare the parameter as \`readonly\``;
    return fail(scope, node, message).code;
  }
  connectArrays(scope, view, parameter);
  return pointerOf(view);
}
