import {
  type CallExpression,
  type Expression,
  type Node,
  type ParameterDeclaration,
  isArrayLiteralExpression,
  isBinaryExpression,
  isParameterDeclaration,
  isSpreadElement,
} from "typescript/ast";

import {
  arrayElements,
  enclosingFunction,
  isCreatedArray,
  isFunctionNode,
  isListed,
  unwrap,
} from "../ast.ts";
import type {
  Analysis,
  ArrayNode,
  ArraySource,
  ArrayTerm,
  BleChar,
  FunctionNode,
  LengthSteps,
  ResizeStep,
} from "../types.ts";
import { arrayHome, arraySource, assignedLength, isFusedFilter, isInlined } from "./arrays.ts";
import { type ArrayCall, isInlineCallback } from "./callbacks.ts";
import { arrayLength, evaluate } from "./constants.ts";
import { sumOf } from "./length-steps.ts";
import { type Draft, stepsOf } from "./lengths.ts";
import { replacedArray, resolveRef } from "./refs.ts";
import { isElided, returnedArray } from "./results.ts";

/* ---- Terms ---- */

/** Arrays on the heap can get longer, and pointers can stand for any of them: they share one index. */
export function indexOf(draft: Draft, source: ArraySource): number {
  const isLimited = isCreatedArray(source) && draft.analysis.heap?.arrays.has(source) !== true;
  return measuredIndex(draft, isLimited ? source : undefined);
}

export function measuredIndex({ arrays }: Draft, key: ArrayNode | BleChar | undefined): number {
  const index = arrays.get(key) ?? arrays.size;
  arrays.set(key, index);
  return index;
}

/** The array that a function fills for its caller comes after its parameters. */
function outTerm({ parameters }: FunctionNode): ArrayTerm {
  return { param: parameters.length };
}

/** With a heap, the array that an inline callback gets is an element, which can have any length. */
function parameterTerm(draft: Draft, node: ParameterDeclaration): ArrayTerm | undefined {
  const { heap, project } = draft.analysis;
  const { parent } = node;
  if (heap !== undefined && isInlineCallback(project, parent)) {
    return indexOf(draft, node);
  }
  return isFunctionNode(parent) ? { param: [...parent.parameters].indexOf(node) } : undefined;
}

export function termOf(draft: Draft, node: Node): ArrayTerm | undefined {
  const { analysis } = draft;
  const source = arraySource(resolveRef(analysis, node));
  if (source === undefined) {
    return undefined;
  }
  if (isParameterDeclaration(source)) {
    return parameterTerm(draft, source);
  }
  const isResult = isCreatedArray(source) && isElided(analysis, source);
  const home = isResult ? arrayHome(analysis, source) : undefined;
  return home === undefined ? indexOf(draft, source) : outTerm(home);
}

/** What the out parameter of the function stands for in a call. */
export function resultTerms(
  draft: Draft,
  callee: FunctionNode,
  call: CallExpression,
): readonly (ArrayTerm | undefined)[] {
  return returnedArray(draft.analysis, callee)?.kind === "new" ? [termOf(draft, call)] : [];
}

/* ---- Elements that are added ---- */

type Added = Pick<ResizeStep, "from" | "add">;

function addedByItem(draft: Draft, item: Expression, isConcat: boolean): Added {
  const isSpread = isSpreadElement(item);
  const value = unwrap(isSpread ? item.expression : item);
  if (isArrayLiteralExpression(value) && isInlined(draft.analysis, value)) {
    return { from: [], add: value.elements.length };
  }
  const term = isSpread || isConcat ? termOf(draft, value) : undefined;
  return { from: term === undefined ? [] : [term], add: term === undefined ? 1 : 0 };
}

/** What the items add: the elements of other arrays, and values. `concat` spreads arrays itself. */
function addedBy(draft: Draft, items: readonly Expression[], isConcat = false): Added {
  const added = items.map((item) => addedByItem(draft, item, isConcat));
  return { from: added.flatMap(({ from }) => from), add: sumOf(added.map(({ add }) => add)) };
}

/** Each element of a literal is copied before the next one is evaluated. */
function spreadSteps(draft: Draft, node: ArrayNode, to: ArrayTerm): LengthSteps {
  return [
    { kind: "resize", to, from: [], add: 0 },
    ...arrayElements(node).flatMap((element): LengthSteps => {
      const { from, add } = addedBy(draft, [element]);
      return [...stepsOf(draft, element), { kind: "resize", to, from: [to, ...from], add, node }];
    }),
  ];
}

export function creationSteps(draft: Draft, node: ArrayNode): LengthSteps {
  const { analysis } = draft;
  const to = analysis.resized.has(node) ? termOf(draft, node) : undefined;
  if (to !== undefined && !isListed(node)) {
    return spreadSteps(draft, node, to);
  }
  const elements = arrayElements(node).flatMap((element) => stepsOf(draft, element));
  const add = arrayLength(analysis, node) ?? 0;
  return to === undefined ? elements : [...elements, { kind: "resize", to, from: [], add, node }];
}

/* ---- Methods ---- */

interface MethodLengths {
  readonly node: CallExpression;
  readonly args: readonly Expression[];
  /** The array of the method. */
  readonly on: ArrayTerm;
  /** The array that it creates. */
  readonly to: ArrayTerm;
}

type MethodSteps = (draft: Draft, method: MethodLengths) => LengthSteps;

/** How many elements a part of an array has, from the number in the whole. */
type Part = Pick<ResizeStep, "add" | "atMost">;

function integerAt(analysis: Analysis, node: Expression | undefined): number | undefined {
  const value = node && evaluate(analysis, node);
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

/** Leaves out what is before the start and behind the end, as far as those are constant. */
function slicePart(analysis: Analysis, [first, last]: readonly Expression[]): Part {
  const start = integerAt(analysis, first) ?? 0;
  const end = integerAt(analysis, last);
  const [before, behind] = [Math.max(0, start), Math.max(0, -(end ?? 0))];
  const fromEnd = start < 0 ? -start - behind : Infinity;
  const fromStart = end !== undefined && end >= 0 ? end - before : Infinity;
  return { add: 0 - before - behind, atMost: Math.max(0, Math.min(fromEnd, fromStart)) };
}

/** What `splice` leaves at least out: only a start from the end, or at 0, tells how many there are. */
function keptPart(start: number | undefined, count: number | undefined): Part {
  if (start === undefined || count === undefined) {
    return { add: 0 };
  }
  if (count === Infinity && start >= 0) {
    return { add: 0, atMost: start };
  }
  const reach = start === 0 ? count : Math.min(-start, count);
  return { add: start > 0 ? 0 : 0 - Math.max(0, reach) };
}

const splice: MethodSteps = (draft, { node, args, on, to }) => {
  const { analysis } = draft;
  const [start, count, ...items] = args;
  const removable = count === undefined ? Infinity : integerAt(analysis, count);
  const { add, atMost = Infinity } = slicePart(analysis, start ? [start] : []);
  const removed = Math.min(atMost, Math.max(0, removable ?? Infinity));
  const added = addedBy(draft, items);
  return [
    { kind: "resize", to, from: [on], add, atMost: removed, node },
    {
      kind: "resize",
      to: on,
      from: [on],
      ...keptPart(integerAt(analysis, start), removable),
      node,
    },
    { kind: "resize", to: on, from: [on, ...added.from], add: added.add, node },
  ];
};

const grow: MethodSteps = (draft, { node, args, on }) => {
  const { from, add } = addedBy(draft, args);
  return [{ kind: "resize", to: on, from: [on, ...from], add, node }];
};

const remove: MethodSteps = (_, { node, on }) => [
  { kind: "resize", to: on, from: [on], add: -1, node },
];

const copy: MethodSteps = (_, { node, on, to }) => [
  { kind: "resize", to, from: [on], add: 0, node },
];

const METHODS: Readonly<Record<string, MethodSteps>> = {
  push: grow,
  unshift: grow,
  pop: remove,
  shift: remove,
  map: copy,
  filter: copy,
  slice: ({ analysis }, { node, args, on, to }) => [
    { kind: "resize", to, from: [on], ...slicePart(analysis, args), node },
  ],
  concat: (draft, { node, args, on, to }) => {
    const { from, add } = addedBy(draft, args, true);
    return [{ kind: "resize", to, from: [on, ...from], add, node }];
  },
  splice,
};

/** What a method does to its array, and to the one that it creates. */
export function methodLengths(draft: Draft, { call, method, receiver }: ArrayCall): LengthSteps {
  const on = isFusedFilter(draft.analysis, call) ? undefined : termOf(draft, receiver);
  const steps = Object.hasOwn(METHODS, method) ? METHODS[method] : undefined;
  if (on === undefined || steps === undefined) {
    return [];
  }
  return steps(draft, { node: call, args: [...call.arguments], on, to: termOf(draft, call) ?? on });
}

/* ---- Whole arrays ---- */

/** `xs.length = 0` and `program.state.xs = ...` */
export function assignmentSteps(draft: Draft, node: Node): LengthSteps {
  const { analysis } = draft;
  const emptied = assignedLength(analysis, node);
  const replaced = replacedArray(analysis, node);
  const to = emptied ? termOf(draft, emptied) : replaced && indexOf(draft, replaced);
  if (to === undefined) {
    return [];
  }
  const value = replaced && isBinaryExpression(node) ? termOf(draft, node.right) : undefined;
  return [{ kind: "resize", to, from: value === undefined ? [] : [value], add: 0, node }];
}

/** A returned array that is not built where the caller wants it is copied there. */
export function returnSteps(draft: Draft, value: Node): LengthSteps {
  const { analysis } = draft;
  const home = enclosingFunction(value);
  const returned = home && returnedArray(analysis, home);
  const array = returned?.kind === "new" ? returned.arrays.get(value) : undefined;
  return home === undefined || array === undefined || isElided(analysis, array)
    ? []
    : [
        {
          kind: "resize",
          to: outTerm(home),
          from: [indexOf(draft, array)],
          add: 0,
          node: value,
        },
      ];
}
