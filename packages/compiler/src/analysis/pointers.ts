import {
  type BindingElement,
  type ConditionalExpression,
  type Node,
  type ObjectLiteralExpression,
  isBinaryExpression,
  isBindingElement,
  isConditionalExpression,
  isExpression,
  isNewExpression,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isPropertyAssignment,
  isVariableDeclaration,
} from "tsrs/ast";

import {
  contains,
  isArrayNode,
  isCreatedArray,
  isFunctionNode,
  outermost,
  unwrap,
} from "../ast.ts";
import { isNumeric, sizedType, typeName } from "../ctypes.ts";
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
  SequenceFact,
  TypeFact,
} from "../types.ts";
import { arraySource, arrayStorage, hasOwnSlot, runsOnce } from "./arrays.ts";
import { isInlineCallback } from "./callbacks.ts";
import { hasManagedElements, heldArrays, heldValues, isHeldRead } from "./held.ts";
import { readsArrays } from "./json.ts";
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

function arraysIn(fields: ObjectLiteralExpression): readonly ArrayNode[] {
  return fields.properties.flatMap((property) => {
    const value = isPropertyAssignment(property) ? unwrap(property.initializer) : undefined;
    if (value !== undefined && isObjectLiteralExpression(value)) {
      return arraysIn(value);
    }
    return value && isArrayNode(value) ? [value] : [];
  });
}

/** The arrays that the state fields of a program start with. */
function stateArrays(analysis: Analysis, node: Node): readonly ArrayNode[] {
  const program = isNewExpression(node) ? resolveInstance(analysis, node, "Program") : undefined;
  const section = program && programConfig(analysis, program.node, "state");
  return section ? arraysIn(section) : [];
}

function initialFlows(analysis: Analysis, node: Node): readonly ArrayFlow[] {
  return stateArrays(analysis, node).flatMap((array) => {
    const field = dynamicField(analysis, array);
    return field ? [{ to: field, from: array, value: array }] : [];
  });
}

/** Gives `to` any of the arrays that elements and fields hold. */
function heldFlow({ project }: Analysis, to: ArrayFlow["to"]): readonly ArrayFlow[] {
  const from = heldArrays(project);
  return from === undefined ? [] : [{ to, from, value: to }];
}

function bindingPointerFlows(analysis: Analysis, node: BindingElement): readonly ArrayFlow[] {
  const ref = bindingElementRef(analysis, node);
  const primary = ref ? flowTo(node, node, ref) : heldFlow(analysis, node);
  const fallback = node.initializer
    ? flowTo(node, node.initializer, resolveRef(analysis, node.initializer))
    : [];
  return [...primary, ...fallback];
}

function declaredFlows(analysis: Analysis, node: Node): readonly ArrayFlow[] {
  const isName = isVariableDeclaration(node) || isBindingElement(node);
  if (!isName || declarationRef(analysis, node)?.kind !== "arrayPointer") {
    return [];
  }
  if (isBindingElement(node)) {
    return bindingPointerFlows(analysis, node);
  }
  const { initializer } = node;
  return initializer
    ? flowTo(node, initializer, resolveRef(analysis, initializer))
    : heldFlow(analysis, node);
}

/** The arrays that an inline callback gets are elements of the array that it is for. */
function calledBackFlows(analysis: Analysis, node: Node): readonly ArrayFlow[] {
  const { project } = analysis;
  const isElement =
    isParameterDeclaration(node) &&
    project.facts.ofNode.get(node.name)?.kind === "sequence" &&
    isInlineCallback(project, node.parent);
  return isElement ? heldFlow(analysis, node) : [];
}

/** What `node` puts in other values, and what it reads out of them. */
function heldFlows(analysis: Analysis, node: Node): readonly ArrayFlow[] {
  const root = heldArrays(analysis.project);
  const stored = root ? heldValues(analysis, node) : [];
  return [
    ...stored.flatMap((value) => (root ? flowTo(root, value, resolveRef(analysis, value)) : [])),
    ...(isExpression(node) && isHeldRead(analysis, node) ? heldFlow(analysis, node) : []),
    ...calledBackFlows(analysis, node),
  ];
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

function namedFlows(analysis: Analysis, node: Node): readonly ArrayFlow[] {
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
  return analysis.heap === undefined
    ? []
    : nodes.flatMap((node) => [...namedFlows(analysis, node), ...heldFlows(analysis, node)]);
}

/** Pointers keep their arrays from one handler to the next, unlike parameters. */
export function pointerBindings({ project, bindings }: Analysis): ArrayBindings {
  const isPassed = (source: ArraySource): boolean =>
    isParameterDeclaration(source) && !isInlineCallback(project, source.parent);
  return new Map([...bindings].filter(([source]) => !isPassed(source)));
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

/** Whether clients or devices can send arrays, which are on the heap if there is one. */
function getsArrays(analysis: Analysis): boolean {
  const { getsPayloads, readsLists, project } = analysis;
  return readsArrays(analysis) || getsPayloads || readsLists || project.facts.receives.size > 0;
}

/** Whether any array of the program is on the heap. */
export function hasHeapArrays(analysis: Analysis): boolean {
  const { heap } = analysis;
  return heap !== undefined && (heap.arrays.size > 0 || getsArrays(analysis));
}

/**
 * Whether `source` can stand for an array on the heap; a result is where the caller wants it. The
 * source does not write the arrays of a client, so those can be anywhere.
 */
export function canBeOnHeap(analysis: Analysis, source: ArraySource): boolean {
  const { heap, bindings } = analysis;
  const isPlanned = (array: ArrayNode): boolean =>
    heap?.arrays.has(array) === true || isElided(analysis, array);
  return (
    hasHeapArrays(analysis) && (getsArrays(analysis) || arraysFor(bindings, source).some(isPlanned))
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
  const isKept =
    replaced !== undefined &&
    (analysis.heap?.shared.has(replaced) === true || hasManagedElements(analysis, replaced));
  return replaced && (isKept || !isCopied(analysis, node)) ? outermost(replaced).parent : undefined;
}

/** Local arrays give back what their elements hold when they go, which only those on the heap do. */
function managedArrays(analysis: Analysis, nodes: readonly Node[]): readonly ArrayNode[] {
  return nodes.flatMap((node) => {
    const ref = resolveRef(analysis, node);
    const isCreated = ref?.kind === "array" && ref.node === node && hasOwnSlot(analysis, ref.node);
    const isLocal = isCreated && !runsOnce(ref.node) && hasManagedElements(analysis, ref.node);
    return isLocal ? [ref.node] : [];
  });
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
  addAll(heap.arrays, managedArrays(analysis, nodes));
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
  nested?: SequenceFact;
  guess?: ScalarType;
  isConflict?: true;
}

/** What elements and fields hold has the type of its place, whatever else is held somewhere. */
function isHeldFlow({ project }: Analysis, { to, from }: ArrayFlow): boolean {
  const root = heldArrays(project);
  return to === root || from === root;
}

function namedArrays({ project, bindings }: Analysis, source: ArraySource): readonly ArrayNode[] {
  const root = heldArrays(project);
  const held = new Set(root && bindings.get(root));
  return arraysFor(bindings, source).filter((array) => !held.has(array));
}

/** Pointers and the arrays that they can stand for, by the first one of each group. */
function groupSources(analysis: Analysis): ReadonlyMap<ArraySource, ArraySource> {
  const { flows } = analysis;
  const groups = new Map<ArraySource, ArraySource>();
  for (const { to, from } of flows.filter((flow) => !isHeldFlow(analysis, flow))) {
    const isPointer = !isCreatedArray(from) && !isParameterDeclaration(from);
    const members = [to, ...(isPointer ? [from] : []), ...namedArrays(analysis, to)];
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

/** Whether values decide the type of the numbers in an element. */
function isOpen(element: SequenceFact["element"]): boolean {
  return element.kind === "sequence" ? isOpen(element.element) : element.kind === "number";
}

/** The type of an element that has the same one whatever values it gets. */
function closedType(element: SequenceFact["element"] | undefined): CType | undefined {
  return element === undefined || isOpen(element) ? undefined : sizedType(element);
}

/** A sized annotation constrains every array that the pointer can hold. */
function annotatedElement(analysis: Analysis, to: ArrayFlow["to"]): CType | undefined {
  const annotated = !isParameterDeclaration(to) && isAnnotatedPointer(to);
  const fact = annotated ? pointerFact(analysis, to) : undefined;
  return fact?.kind === "sequence" ? closedType(fact.element) : undefined;
}

function acceptType(draft: ElementDraft, element: CType): boolean {
  draft.type ??= element;
  return typeName(draft.type) === typeName(element);
}

function addElement(analysis: Analysis, draft: ElementDraft, array: ArrayNode): boolean {
  const element = sequenceOf(analysis, array)?.element;
  const type = closedType(element);
  if (type === undefined) {
    if (element?.kind === "sequence") {
      draft.nested ??= element;
    }
    return true;
  }
  const guess = guessedType(analysis, array, type);
  if (guess !== undefined) {
    draft.guess ??= guess;
    return true;
  }
  return acceptType(draft, type);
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
  const { reporter } = analysis;
  const element = annotatedElement(analysis, to);
  const isSame =
    (element === undefined || acceptType(draft, element)) &&
    namedArrays(analysis, from).every((array) => addElement(analysis, draft, array));
  if (!isSame && draft.isConflict !== true) {
    draft.isConflict = true;
    const message =
      "one name cannot stand for arrays whose elements have different types; give both the same type";
    reporter.error(value, "UNSUPPORTED", message);
  }
}

function declaredElement(
  analysis: Analysis,
  source: Exclude<ArraySource, ArrayNode>,
): SequenceFact["element"] | undefined {
  const fact = isParameterDeclaration(source) ? undefined : pointerFact(analysis, source);
  return fact?.kind === "sequence" ? fact.element : undefined;
}

/** A guess holds only if TypeScript guesses the same size for every array. */
function checkGuess(analysis: Analysis, draft: ElementDraft, array: ArrayNode): void {
  if (!isGuess(analysis, draft, array)) {
    delete draft.guess;
  }
}

/** A pointer to arrays that only elements and fields hold has elements of the type it declares. */
function completeDraft(
  analysis: Analysis,
  draft: ElementDraft,
  member: Exclude<ArraySource, ArrayNode>,
): void {
  const isKnown = (draft.type ?? draft.nested ?? draft.guess) !== undefined;
  const element = isKnown ? undefined : declaredElement(analysis, member);
  const type = closedType(element);
  if (type !== undefined) {
    draft.type = type;
  } else if (element?.kind === "sequence") {
    draft.nested = element;
  }
}

/** All arrays that one pointer can stand for have elements of one type. */
export function elementClasses(analysis: Analysis): ReadonlyMap<ArraySource, ElementClass> {
  const classes = draftClasses(analysis);
  for (const flow of analysis.flows.filter((entry) => !isHeldFlow(analysis, entry))) {
    const draft = classes.get(flow.to);
    if (draft !== undefined) {
      joinElements(analysis, draft, flow);
    }
  }
  for (const [member, draft] of classes) {
    if (isCreatedArray(member)) {
      checkGuess(analysis, draft, member);
    } else {
      completeDraft(analysis, draft, member);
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
