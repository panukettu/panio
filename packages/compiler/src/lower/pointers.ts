import {
  type BinaryExpression,
  type BindingElement,
  type ConditionalExpression,
  type Expression,
  type Node,
  type PropertyAssignment,
  type VariableDeclaration,
  isPropertyAssignment,
  type ParameterDeclaration,
  isParameterDeclaration,
} from "typescript/ast";

import { bodyDescendants } from "../analysis/callbacks.ts";
import { canBeOnHeap } from "../analysis/pointers.ts";
import {
  assignedPointer,
  isDeclaredConst,
  isReadonlySource,
  pointerFact,
} from "../analysis/refs.ts";
import { contains, isFunctionNode } from "../ast.ts";
import { I32, arrayPointer, headerElement, sizedType } from "../ctypes.ts";
import type {
  Analysis,
  ArrayParam,
  ArrayPointer,
  ArraySource,
  ArrayView,
  CType,
  Codegen,
  Expr,
  FunctionScope,
  Region,
} from "../types.ts";
import { arrayView, headerPointer } from "./elements.ts";
import { lowerCondition } from "./expressions.ts";
import { declaredName } from "./functions.ts";
import { heapPlace } from "./items.ts";
import {
  defineOwned,
  heapCall,
  isThreatened,
  putValue,
  regionFor,
  runsUserCode,
  useOf,
} from "./managed.ts";
import { lowerPresent } from "./optionals.ts";
import { checkedElement, inferredType, sizedElement } from "./sizes.ts";
import { capture, coerce, fail, temporary, ungroup, uniqueName } from "./values.ts";

/** What a variable points to. */
export type Pointer = Omit<ArrayParam, "storage" | "code">;

/* ---- Types ---- */

/** The type of the elements of all arrays that one pointer can stand for. */
export function sharedElement(
  codegen: Codegen,
  source: ArraySource,
  inferred = false,
): CType | undefined {
  const known = codegen.elements.get(source);
  if (known === undefined) {
    return undefined;
  }
  const { node, type, nested, guess } = known;
  if (type !== undefined) {
    return inferred ? checkedElement(codegen, source, type) : type;
  }
  return nested === undefined
    ? inferredType(codegen, node, "", guess)
    : sizedElement(codegen, { node, key: "", element: nested, isGuessed: true });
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
  const code = defineOwned(scope, kind, {
    name: stemOf(pointer.name),
    type: arrayPointer(pointer.element),
    isCounted: pointer.isHeap,
  });
  const slot: ArrayParam = { ...pointer, storage: "param", code };
  regionFor(scope, kind)?.slots.set(node, slot);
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

/** An empty array on the heap, which the statement gives back when it ends. */
export function defineNew(
  scope: FunctionScope,
  node: Node,
  { name, element }: Pick<Pointer, "name" | "element">,
): ArrayParam {
  const type = arrayPointer(element);
  const code = defineOwned(scope, "statement", { name: "made", type, isCounted: true });
  const flags = { isReadonly: false, isHeap: true, isObserved: false };
  const made: ArrayParam = { name, element, ...flags, storage: "param", code };
  scope.lines.push(`${renewCall(scope.codegen, node, made)};`);
  return made;
}

/** Lets `slot` stand for `array`, whose elements then have the same type. */
export function setPointer(
  scope: FunctionScope,
  node: Node,
  slot: ArrayParam,
  array: ArrayView,
): void {
  const { codegen, lines } = scope;
  const value = coerce(scope, node, headerPointer(array), arrayPointer(slot.element));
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
  const described = describePointer(codegen, node);
  const isNamed = codegen.elements.get(node) !== undefined || value === undefined;
  const pointer = isNamed ? described : { ...described, element: value.element };
  const isGlobal = unit === undefined && isDeclaredConst(node);
  const slot = isGlobal
    ? defineGlobal(codegen, node, pointer)
    : defineSlot(scope, node, "block", pointer);
  if (value !== undefined) {
    setPointer(scope, node, slot, value);
  }
}

/** A name for an array that an element or a field holds. */
export function defineHeldName(
  scope: FunctionScope,
  node: BindingElement | ParameterDeclaration | VariableDeclaration,
  { code, type }: Expr,
): void {
  const { analysis, elements } = scope.codegen;
  const inferred = elements.get(node) && !isParameterDeclaration(node);
  const element = inferred ? undefined : headerElement(type);
  const described = isParameterDeclaration(node)
    ? {
        name: node.name.getText(),
        element: I32,
        isReadonly: isReadonlySource(analysis, node),
        isHeap: canBeOnHeap(analysis, node),
        isObserved: analysis.observed.has(node),
      }
    : describePointer(scope.codegen, node);
  const slot = defineSlot(scope, node, "block", { ...described, ...(element && { element }) });
  const value = coerce(scope, node, { code, type }, arrayPointer(slot.element));
  scope.lines.push(
    `${slot.isHeap ? putCall(scope.codegen, node, slot, value) : `${slot.code} = ${value}`};`,
  );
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
    setPointer(scope, left, slot, next);
    return;
  }
  const value = coerce(scope, right, headerPointer(next), arrayPointer(slot.element));
  const args = [`&${slot.code}`, value, String(bit), heapPlace(codegen, left)];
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
  setPointer(scope, node, held, view);
  return held;
}

/** The array that an expression reads out of an element or a field, evaluated once. */
export function heldView(scope: FunctionScope, node: Expression): ArrayParam | undefined {
  const { codegen, lines } = scope;
  const { code: value, type } = lowerPresent(scope, node);
  const element = headerElement(type);
  if (element === undefined) {
    return undefined;
  }
  const isCounted = isThreatened(scope, node);
  const name = isCounted
    ? defineOwned(scope, "statement", { name: "array", type, isCounted })
    : temporary(scope, "array", type);
  const stored = { node, type, value: ungroup(value) };
  lines.push(isCounted ? `${putValue(codegen, name, stored)};` : `${name} = ${stored.value};`);
  const { isReadonly, isHeap, isObserved } = describePointer(codegen, node);
  const array = { name: node.getText(), element, isReadonly, isHeap, isObserved };
  return { ...array, storage: "param", code: name };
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
        setPointer(scope, value, chosen, view);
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
  { code, type }: Expr,
): ArrayParam {
  const { codegen, lines } = scope;
  const { element = I32 } = { element: headerElement(type) };
  const pointer = { ...describePointer(codegen, callee), element };
  const slot = defineSlot(scope, node, "statement", pointer);
  const moved = slot.isHeap
    ? heapCall(codegen, "move", slot.element, [`&${slot.code}`, code])
    : `${slot.code} = ${code}`;
  lines.push(`${moved};`);
  return slot;
}
