import {
  type BinaryExpression,
  type BindingElement,
  type ConditionalExpression,
  type Node,
  type PropertyAssignment,
  SyntaxKind,
  type VariableDeclaration,
  isAwaitExpression,
  isCallExpression,
  isForOfStatement,
  isPropertyAssignment,
} from "typescript/ast";

import { bodyDescendants, isInlineCallback } from "../analysis/callbacks.ts";
import { canBeOnHeap } from "../analysis/pointers.ts";
import {
  assignedPointer,
  isDeclaredConst,
  isReadonlySource,
  pointerFact,
  resolveRef,
} from "../analysis/refs.ts";
import { contains, isFunctionNode } from "../ast.ts";
import { I32, bare, declare, describeType, headerOf, pointerTo, sizedType } from "../ctypes.ts";
import type {
  Analysis,
  ArrayParam,
  ArrayPointer,
  ArraySource,
  ArrayView,
  CType,
  Codegen,
  FunctionScope,
  Project,
  Region,
} from "../types.ts";
import { arrayView, pointerOf } from "./elements.ts";
import { lowerCondition } from "./expressions.ts";
import { declaredName } from "./functions.ts";
import { heapPlace } from "./items.ts";
import { callsNamed } from "./order.ts";
import { canPause } from "./promises.ts";
import { checkedElement, inferredType } from "./sizes.ts";
import { capture, fail, localName, ungroup, uniqueName } from "./values.ts";

/** What a variable points to. */
export type Pointer = Omit<ArrayParam, "storage" | "code">;

/** Calls a helper of `heap.c` for arrays whose elements have the given type. */
export function heapCall(
  { heapElements }: Codegen,
  helper: string,
  element: CType,
  args: readonly string[],
): string {
  const name = describeType(element);
  heapElements.set(name, bare(element));
  return `panio_arr_${helper}_${name}(${args.join(", ")})`;
}

/* ---- Types ---- */

/** The type of the elements of all arrays that one pointer can stand for. */
export function sharedElement(
  codegen: Codegen,
  source: ArraySource,
  inferred = false,
): CType | undefined {
  const known = codegen.elements.get(source);
  if (known?.type !== undefined && inferred) {
    return checkedElement(codegen, source, known.type);
  }
  return known && (known.type ?? inferredType(codegen, known.node, "", known.guess));
}

function pointerName(source: ArrayPointer): string {
  if (isFunctionNode(source)) {
    return `${declaredName(source) ?? "array"}()`;
  }
  return "name" in source ? (source.name?.getText() ?? "array") : "array";
}

export function describePointer(codegen: Codegen, source: ArrayPointer): Pointer {
  const { analysis } = codegen;
  const fact = pointerFact(analysis, source);
  const element = fact?.kind === "sequence" ? fact.element : undefined;
  const shared = sharedElement(codegen, source, element?.kind === "number");
  return {
    name: pointerName(source),
    element: shared ?? (element && sizedType(element)) ?? I32,
    isReadonly: isReadonlySource(analysis, source),
    isHeap: canBeOnHeap(analysis, source),
    isObserved: analysis.observed.has(source),
  };
}

/* ---- Variables ---- */

/** Frames are used again without being cleared, and share their memory with others. */
function frameSlot(scope: FunctionScope, name: string, { element, isHeap }: Pointer): string {
  scope.frameFields.push({ name, type: pointerTo(headerOf(element)) });
  if (isHeap) {
    scope.resets.push(`f->${name} = NULL;`);
  }
  return `f->${name}`;
}

function localSlot(scope: FunctionScope, name: string, { element, isHeap }: Pointer): string {
  const declared = declare(pointerTo(headerOf(element)), name);
  scope.temporaries.push(`${declared} = NULL;`, ...(isHeap ? [] : [`(void)${name};`]));
  return name;
}

/** `history_filter` for an array that reports call `history.filter()`. */
export function stemOf(name: string): string {
  return name.replaceAll(/[ ().]+/gu, "_").replace(/_$/u, "");
}

/** Declares a variable that keeps the array of `node` until the block or the statement ends. */
export function defineSlot(
  scope: FunctionScope,
  node: Node,
  kind: Region["kind"],
  pointer: Pointer,
): ArrayParam {
  const { codegen, unit } = scope;
  const region = scope.regions.findLast((entry) => kind === "statement" || entry.kind === "block");
  const canWait = region !== undefined && canPause(codegen.analysis, region.node);
  const define = unit?.suspends === true && canWait ? frameSlot : localSlot;
  const code = define(scope, localName(scope, stemOf(pointer.name)), pointer);
  const slot: ArrayParam = { ...pointer, storage: "param", code };
  region?.slots.set(node, slot);
  if (slot.isHeap) {
    region?.drops.push(`${heapCall(codegen, "drop", slot.element, [`&${code}`])};`);
  }
  return slot;
}

/** A variable for an array that code of all functions can use, and that is never given back. */
export function defineGlobal(codegen: Codegen, node: Node, pointer: Pointer): ArrayParam {
  const code = uniqueName(codegen, "arr", stemOf(pointer.name));
  const slot: ArrayParam = { ...pointer, storage: "param", code };
  codegen.pointers.set(node, slot);
  return slot;
}

export function findSlot({ codegen, regions }: FunctionScope, node: Node): ArrayParam | undefined {
  const region = regions.findLast(({ slots }) => slots.has(node));
  return region?.slots.get(node) ?? codegen.pointers.get(node);
}

/** Puts a new array without elements in the variable. */
export function renewCall(codegen: Codegen, node: Node, { code, element }: ArrayParam): string {
  return heapCall(codegen, "renew", element, [`&${code}`, heapPlace(codegen, node)]);
}

/** Stores a pointer to an array that something else keeps too. */
export function putCall(
  codegen: Codegen,
  node: Node,
  { code, element }: ArrayParam,
  value: string,
): string {
  return heapCall(codegen, "put", element, [`&${code}`, value, heapPlace(codegen, node)]);
}

export function setPointer(
  { codegen, lines }: FunctionScope,
  node: Node,
  slot: ArrayParam,
  value: string,
): void {
  const put = slot.isHeap ? putCall(codegen, node, slot, value) : `${slot.code} = ${value}`;
  lines.push(`${put};`);
}

/** `let xs = ys`, or a name for what a pointer stands for now. */
export function definePointer(
  scope: FunctionScope,
  node: BindingElement | VariableDeclaration,
  value: ArrayView | undefined,
): void {
  const { codegen, unit } = scope;
  const pointer = describePointer(codegen, node);
  const isGlobal = unit === undefined && isDeclaredConst(node);
  const slot = isGlobal
    ? defineGlobal(codegen, node, pointer)
    : defineSlot(scope, node, "block", pointer);
  if (value !== undefined) {
    setPointer(scope, node, slot, pointerOf(value));
  }
}

/* ---- State fields ---- */

/** A state field that keeps a pointer, because it can get another array. */
export function fieldPointer(
  codegen: Codegen,
  field: PropertyAssignment | undefined,
): ArrayParam | undefined {
  const { cName } = [...codegen.model.state.values()].find(({ node }) => node === field) ?? {};
  return field && cName !== undefined
    ? { ...describePointer(codegen, field), storage: "param", code: `g_state.${cName}` }
    : undefined;
}

function watchBit({ model, watched }: Codegen, field: Node): number | undefined {
  const { name = "" } = [...model.state.values()].find(({ node }) => node === field) ?? {};
  return watched.get(name);
}

/** `xs = ys`; a watched field also tells its array which watchers to wake. */
export function assignPointer(
  scope: FunctionScope,
  { left, right }: BinaryExpression,
  source: ArrayPointer,
): void {
  const { codegen, lines } = scope;
  const next = arrayView(scope, right);
  const slot = pointerView(scope, left, source);
  const bit = watchBit(codegen, source);
  if (next === undefined || slot === undefined) {
    return;
  }
  if (bit === undefined) {
    setPointer(scope, left, slot, pointerOf(next));
    return;
  }
  const args = [`&${slot.code}`, pointerOf(next), String(bit), heapPlace(codegen, left)];
  lines.push(`${heapCall(codegen, "replace", slot.element, args)};`);
}

/* ---- Reading ---- */

/** The variable or the state field that `source` declares. */
export function pointerView(
  scope: FunctionScope,
  node: Node,
  source: ArrayPointer,
): ArrayParam | undefined {
  const view = isPropertyAssignment(source)
    ? fieldPointer(scope.codegen, source)
    : findSlot(scope, source);
  if (view === undefined) {
    fail(scope, node, "this array belongs to another function");
  }
  return view;
}

const STATEMENTS = new Set([
  SyntaxKind.Block,
  SyntaxKind.CaseClause,
  SyntaxKind.DefaultClause,
  SyntaxKind.DoStatement,
  SyntaxKind.ExpressionStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.ForStatement,
  SyntaxKind.IfStatement,
  SyntaxKind.ReturnStatement,
  SyntaxKind.SourceFile,
  SyntaxKind.SwitchStatement,
  SyntaxKind.VariableDeclarationList,
  SyntaxKind.WhileStatement,
]);

function isCalledLater(project: Project, node: Node): boolean {
  return isFunctionNode(node) && !isInlineCallback(project, node);
}

/** Everything that runs before nothing needs the value of `node` any more. */
function useOf({ project }: Analysis, node: Node): Node {
  let current = node;
  while (!STATEMENTS.has(current.parent.kind) && !isCalledLater(project, current.parent)) {
    current = current.parent;
  }
  const { parent } = current;
  return isForOfStatement(parent) && parent.expression === current ? parent : current;
}

function runsUserCode(analysis: Analysis, node: Node): boolean {
  const callee = isCallExpression(node) ? resolveRef(analysis, node.expression) : undefined;
  return isAwaitExpression(node) || callee?.kind === "function" || callsNamed(analysis, node);
}

/** Whether `source` can get another array while the expression around `node` uses this one. */
function canChange(analysis: Analysis, node: Node, source: ArrayPointer): boolean {
  const use = useOf(analysis, node);
  return [use, ...bodyDescendants(analysis.project, use)].some((other) => {
    const isAssigned = assignedPointer(analysis, other) === source && !contains(other, node);
    return isAssigned || (isPropertyAssignment(source) && runsUserCode(analysis, other));
  });
}

/** The array that `source` stands for now, whatever the expression around `node` does to `source`. */
export function currentArray(
  scope: FunctionScope,
  node: Node,
  source: ArrayPointer,
): ArrayParam | undefined {
  const view = pointerView(scope, node, source);
  if (view === undefined || !canChange(scope.codegen.analysis, node, source)) {
    return view;
  }
  const held = defineSlot(scope, node, "statement", view);
  setPointer(scope, node, held, view.code);
  return held;
}

/** `test ? xs : ys` */
export function chosenArray(
  scope: FunctionScope,
  node: ConditionalExpression,
): ArrayParam | undefined {
  const chosen = defineSlot(scope, node, "statement", describePointer(scope.codegen, node));
  const test = lowerCondition(scope, node.condition);
  const [whenTrue, whenFalse] = [node.whenTrue, node.whenFalse].map((value) =>
    capture(scope, () => {
      const view = arrayView(scope, value);
      if (view !== undefined) {
        setPointer(scope, value, chosen, pointerOf(view));
      }
    }),
  );
  scope.lines.push(
    `if (${ungroup(test)}) {`,
    ...(whenTrue?.setup ?? []),
    "} else {",
    ...(whenFalse?.setup ?? []),
    "}",
  );
  return chosen;
}

/** Keeps the array that a call gave back, together with its reference. */
export function keepResult(
  scope: FunctionScope,
  node: Node,
  callee: ArrayPointer,
  code: string,
): ArrayParam {
  const { codegen, lines } = scope;
  const slot = defineSlot(scope, node, "statement", describePointer(codegen, callee));
  const moved = slot.isHeap
    ? heapCall(codegen, "move", slot.element, [`&${slot.code}`, code])
    : `${slot.code} = ${code}`;
  lines.push(`${moved};`);
  return slot;
}
