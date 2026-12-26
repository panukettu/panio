import {
  type ConditionalExpression,
  type Node,
  isBinaryExpression,
  isBindingElement,
  isConditionalExpression,
  isNewExpression,
  isParameterDeclaration,
  isPropertyAssignment,
  isVariableDeclaration,
} from "typescript/ast";

import {
  contains,
  isArrayNode,
  isCreatedArray,
  isFunctionNode,
  outermost,
  unwrap,
} from "../ast.ts";
import { isNumeric, typeName } from "../ctypes.ts";
import type {
  Analysis,
  ArrayBindings,
  ArrayFlow,
  ArrayNode,
  ArraySource,
  CType,
  ElementClass,
  FunctionNode,
  HeapPlan,
  ProgramModel,
  Ref,
  ScalarType,
  TypeFact,
} from "../types.ts";
import { arraySource, arrayStorage, runsOnce } from "./arrays.ts";
import { addAll } from "./length-steps.ts";
import {
  assignedPointer,
  bindingElementRef,
  declarationRef,
  dynamicField,
  hasGuessedElements,
  isAnnotatedPointer,
  pointerFact,
  programConfig,
  replacedArray,
  resolveInstance,
  resolveRef,
  sequenceOf,
} from "./refs.ts";
import { isElided, returnedArray, returnedValues } from "./results.ts";
import { type PassedArray, arraysFor, fieldSource } from "./usage.ts";

export function createPlan(bytes: number): HeapPlan {
  return { bytes, arrays: new Set(), fields: new Set(), shared: new Set() };
}

/** Sets only grow, so a plan with the same size is the same plan. */
export function planSize(heap: HeapPlan | undefined): number {
  return heap === undefined ? 0 : heap.arrays.size + heap.fields.size + heap.shared.size;
}

/* ---- Where pointers get their arrays ---- */

function flowTo(to: ArrayFlow["to"], value: Node, ref: Ref | undefined): readonly ArrayFlow[] {
  const from = arraySource(ref);
  return from === undefined ? [] : [{ to, from, value }];
}

/** The arrays that the state fields of a program start with. */
function stateArrays(analysis: Analysis, node: Node): readonly ArrayNode[] {
  const program = isNewExpression(node) ? resolveInstance(analysis, node, "Program") : undefined;
  const section = program && programConfig(analysis, program.node, "state");
  return (section?.properties ?? []).flatMap((property) => {
    const value = isPropertyAssignment(property) ? unwrap(property.initializer) : undefined;
    return value && isArrayNode(value) ? [value] : [];
  });
}

function initialFlows(analysis: Analysis, node: Node): readonly ArrayFlow[] {
  return stateArrays(analysis, node).flatMap((array) => {
    const field = dynamicField(analysis, array);
    return field ? [{ to: field, from: array, value: array }] : [];
  });
}

function declaredFlows(analysis: Analysis, node: Node): readonly ArrayFlow[] {
  const isName = isVariableDeclaration(node) || isBindingElement(node);
  if (!isName || declarationRef(analysis, node)?.kind !== "arrayPointer") {
    return [];
  }
  if (isBindingElement(node)) {
    return flowTo(node, node, bindingElementRef(analysis, node));
  }
  const { initializer } = node;
  return initializer ? flowTo(node, initializer, resolveRef(analysis, initializer)) : [];
}

/** The arrays that a function or a `?:` can result in, if only the device knows which one. */
function choicesOf(
  analysis: Analysis,
  node: ConditionalExpression | FunctionNode,
): readonly Node[] {
  if (isFunctionNode(node)) {
    return returnedArray(analysis, node)?.kind === "pointer" ? returnedValues(node) : [];
  }
  const isPointer = resolveRef(analysis, node)?.kind === "arrayPointer";
  return isPointer ? [node.whenTrue, node.whenFalse] : [];
}

function flowsAt(analysis: Analysis, node: Node): readonly ArrayFlow[] {
  if (isFunctionNode(node) || isConditionalExpression(node)) {
    return choicesOf(analysis, node).flatMap((value) =>
      flowTo(node, value, resolveRef(analysis, value)),
    );
  }
  const pointer = assignedPointer(analysis, node);
  return isBinaryExpression(node) && pointer !== undefined
    ? flowTo(pointer, node.right, resolveRef(analysis, node.right))
    : [...declaredFlows(analysis, node), ...initialFlows(analysis, node)];
}

export function pointerFlows(analysis: Analysis, nodes: readonly Node[]): readonly ArrayFlow[] {
  return analysis.heap === undefined ? [] : nodes.flatMap((node) => flowsAt(analysis, node));
}

/** Pointers keep their arrays from one handler to the next, unlike parameters. */
export function pointerBindings({ bindings }: Analysis): ArrayBindings {
  return new Map([...bindings].filter(([source]) => !isParameterDeclaration(source)));
}

/** Follows the arrays of all state fields to the names that they get. */
export function observedSources(
  analysis: Analysis,
  nodes: readonly Node[],
  passed: readonly PassedArray[],
): ReadonlySet<ArraySource> {
  const arrays = nodes.flatMap((node) => stateArrays(analysis, node));
  const observed = new Set(arrays.map((array) => fieldSource(analysis, array)));
  let size = 0;
  while (size !== observed.size) {
    ({ size } = observed);
    for (const [to] of passed.filter(([, from]) => observed.has(from))) {
      observed.add(to);
    }
  }
  return observed;
}

/* ---- What needs the heap ---- */

/** Whether `source` can stand for an array on the heap; a result is where the caller wants it. */
export function canBeOnHeap(analysis: Analysis, source: ArraySource): boolean {
  const { heap, bindings } = analysis;
  return (
    heap !== undefined &&
    heap.arrays.size > 0 &&
    arraysFor(bindings, source).some((array) => heap.arrays.has(array) || isElided(analysis, array))
  );
}

/** Whether `program.state.xs = value` only needs the elements of a new array. */
function isCopied(analysis: Analysis, node: Node): boolean {
  const source = isBinaryExpression(node)
    ? arraySource(resolveRef(analysis, node.right))
    : undefined;
  return source === undefined || (isCreatedArray(source) && contains(node, source));
}

/** A field needs a pointer if other names can keep its array, or if it gets the array of another. */
function pointerField(analysis: Analysis, node: Node): Node | undefined {
  const replaced = replacedArray(analysis, node);
  const isShared = replaced !== undefined && analysis.heap?.shared.has(replaced) === true;
  return replaced && (isShared || !isCopied(analysis, node))
    ? outermost(replaced).parent
    : undefined;
}

/** A pointer can outlive the array of a function or a loop, unless that is on the heap. */
export function planPointers(analysis: Analysis, nodes: readonly Node[]): void {
  const { heap, flows, bindings } = analysis;
  if (heap === undefined) {
    return;
  }
  const shared = flows.flatMap(({ to }) => arraysFor(bindings, to));
  addAll(heap.shared, shared);
  addAll(
    heap.arrays,
    shared.filter((array) => arrayStorage(analysis, array) !== "flash" && !runsOnce(array)),
  );
  addAll(
    heap.fields,
    nodes.flatMap((node) => pointerField(analysis, node) ?? []),
  );
}

/** Nothing counts the elements that are added through a pointer. */
export function planResized({ heap, resized }: Analysis): void {
  for (const array of heap?.shared.intersection(resized) ?? []) {
    heap?.arrays.add(array);
  }
}

/* ---- Elements ---- */

interface ElementDraft extends ElementClass {
  type?: CType;
  guess?: ScalarType;
  isConflict?: true;
}

/** Pointers and the arrays that they can stand for, by the first one of each group. */
function groupSources({ flows, bindings }: Analysis): ReadonlyMap<ArraySource, ArraySource> {
  const groups = new Map<ArraySource, ArraySource>();
  for (const { to } of flows) {
    const members = [to, ...arraysFor(bindings, to)];
    const known = new Set(members.map((member) => groups.get(member) ?? member));
    const [first = to] = known;
    for (const [member, group] of groups) {
      groups.set(member, known.has(group) ? first : group);
    }
    for (const member of members) {
      groups.set(member, first);
    }
  }
  return groups;
}

/** The type of the elements if TypeScript derived it from their values. */
function guessedType(
  analysis: Analysis,
  array: ArrayNode,
  element: TypeFact,
): ScalarType | undefined {
  const isGuessed =
    element.kind === "scalar" && isNumeric(element) && hasGuessedElements(analysis, array);
  return isGuessed ? element : undefined;
}

/** A sized annotation constrains every array that the pointer can hold. */
function annotatedElement(analysis: Analysis, to: ArrayFlow["to"]): CType | undefined {
  const annotated = !isParameterDeclaration(to) && isAnnotatedPointer(to);
  const fact = annotated ? pointerFact(analysis, to) : undefined;
  return fact?.kind === "sequence" && fact.element.kind !== "number" ? fact.element : undefined;
}

function acceptType(draft: ElementDraft, element: CType): boolean {
  draft.type ??= element;
  return typeName(draft.type) === typeName(element);
}

function addElement(analysis: Analysis, draft: ElementDraft, array: ArrayNode): boolean {
  const element = sequenceOf(analysis, array)?.element;
  if (element === undefined || element.kind === "number") {
    return true;
  }
  const guess = guessedType(analysis, array, element);
  if (guess !== undefined) {
    draft.guess ??= guess;
    return true;
  }
  return acceptType(draft, element);
}

/** Whether every array of plain numbers has elements of the size that TypeScript guesses. */
function isGuess(analysis: Analysis, { guess }: ElementDraft, array: ArrayNode): boolean {
  const element = sequenceOf(analysis, array)?.element;
  return guess !== undefined && element?.kind === "scalar" && element.name === guess.name;
}

/** One draft for each group, which all of its sources refer to. */
function draftClasses(analysis: Analysis): ReadonlyMap<ArraySource, ElementDraft> {
  const byGroup = Map.groupBy(groupSources(analysis), ([, group]) => group);
  return new Map(
    [...byGroup].flatMap(([node, members]) => {
      const draft: ElementDraft = { node };
      return members.map(([member]) => [member, draft] as const);
    }),
  );
}

function joinElements(
  analysis: Analysis,
  draft: ElementDraft,
  { to, from, value }: ArrayFlow,
): void {
  const { bindings, reporter } = analysis;
  const element = annotatedElement(analysis, to);
  const isSame =
    (element === undefined || acceptType(draft, element)) &&
    arraysFor(bindings, from).every((array) => addElement(analysis, draft, array));
  if (!isSame && draft.isConflict !== true) {
    draft.isConflict = true;
    const message =
      "one name cannot stand for arrays whose elements have different types; give both the same type";
    reporter.error(value, "UNSUPPORTED", message);
  }
}

/** All arrays that one pointer can stand for have elements of one type. */
export function elementClasses(analysis: Analysis): ReadonlyMap<ArraySource, ElementClass> {
  const classes = draftClasses(analysis);
  for (const flow of analysis.flows) {
    const draft = classes.get(flow.to);
    if (draft !== undefined) {
      joinElements(analysis, draft, flow);
    }
  }
  for (const [member, draft] of classes) {
    if (isCreatedArray(member) && !isGuess(analysis, draft, member)) {
      delete draft.guess;
    }
  }
  return classes;
}

/* ---- Watched fields ---- */

/** An array knows one watcher list, so it cannot be the value of two watched fields. */
export function checkWatched(analysis: Analysis, { registrations }: ProgramModel): void {
  const { flows, bindings, reporter } = analysis;
  const watched = new Map(
    registrations.flatMap((entry) =>
      entry.kind === "watch" && entry.field.kind === "array"
        ? [[entry.field.node, entry.field.array] as const]
        : [],
    ),
  );
  const heldBy = (field: Node, array: ArrayNode): ReadonlySet<ArrayNode> => {
    const pointer = dynamicField(analysis, array);
    return new Set(pointer && pointer === field ? arraysFor(bindings, pointer) : [array]);
  };
  for (const { to, from, value } of flows.filter(({ to: field }) => watched.has(field))) {
    const arrays = new Set(arraysFor(bindings, from));
    const other = [...watched].find(
      ([field, array]) => field !== to && !heldBy(field, array).isDisjointFrom(arrays),
    );
    if (other !== undefined) {
      const message =
        "this array can also be the value of another watched state field; store a copy such as `[...xs]`";
      reporter.error(value, "UNSUPPORTED", message);
    }
  }
}
