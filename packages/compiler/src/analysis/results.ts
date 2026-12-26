import {
  type Node,
  isBlock,
  isCallExpression,
  isFunctionDeclaration,
  isReturnStatement,
} from "typescript/ast";

import {
  contains,
  descendants,
  isFunctionNode,
  outermost,
  ownDescendants,
  unwrap,
} from "../ast.ts";
import type {
  Analysis,
  ArrayNode,
  ArrayParamRef,
  ArrayRef,
  FunctionNode,
  Ref,
  ReturnedArray,
} from "../types.ts";
import { arraySource } from "./arrays.ts";
import { ownerFunction } from "./callbacks.ts";
import { resolveRef } from "./refs.ts";

/** Callbacks and handlers without a name have no caller that could take an array. */
function isArgument(node: FunctionNode): boolean {
  return !isFunctionDeclaration(node) && isCallExpression(outermost(node).parent);
}

export function returnsArrays({ project }: Analysis, node: FunctionNode): boolean {
  return project.facts.ofFunction.get(node)?.returns.kind === "sequence" && !isArgument(node);
}

export function returnedValues({ body }: FunctionNode): readonly Node[] {
  if (body === undefined || !isBlock(body)) {
    return body === undefined ? [] : [body];
  }
  return ownDescendants(body)
    .filter(isReturnStatement)
    .flatMap(({ expression }) => expression ?? []);
}

function isArrayRef(ref: Ref | undefined): ref is ArrayRef | ArrayParamRef {
  return ref?.kind === "array" || ref?.kind === "arrayParam";
}

function isArray({ ref }: Returned): boolean {
  return arraySource(ref) !== undefined;
}

/** The value of a `return` with the array it stands for. */
interface Returned {
  readonly value: Node;
  readonly ref: Ref | undefined;
}

function returnedRefs(analysis: Analysis, node: FunctionNode): readonly Returned[] {
  return returnedValues(node).map((value) => ({ value, ref: resolveRef(analysis, value) }));
}

/** Whether only the function knows the array, so that it can be built where the caller wants it. */
function isCreatedIn(
  { project, heap }: Analysis,
  node: FunctionNode,
  ref: Ref | undefined,
): boolean {
  return (
    ref?.kind === "array" &&
    ownerFunction(project, ref.node) === node &&
    heap?.shared.has(ref.node) !== true
  );
}

/** The first `return` that does not give the same kind of array as those before it. */
function conflictIn(
  analysis: Analysis,
  node: FunctionNode,
  returned: readonly Returned[],
): Returned | undefined {
  const [first] = returned;
  const isNew = isCreatedIn(analysis, node, first?.ref);
  return returned.find(({ ref }) => {
    const isSame = isArrayRef(ref) && isArrayRef(first?.ref) && ref.node === first.ref.node;
    return !(isNew ? isCreatedIn(analysis, node, ref) : isSame);
  });
}

/** One of several arrays, which needs a heap to give each of them back when nothing uses it. */
function chosenArray({ heap }: Analysis, returned: readonly Returned[]): ReturnedArray | undefined {
  const isPointer = heap !== undefined && returned.length > 0 && returned.every(isArray);
  return isPointer ? { kind: "pointer" } : undefined;
}

/** An array that the function did not create for its caller; its own ones do not exist without it. */
function sharedArray(
  { project }: Analysis,
  node: FunctionNode,
  ref: ArrayRef | ArrayParamRef,
): ReturnedArray {
  const isOwn = ref.kind === "array" && ownerFunction(project, ref.node) === node;
  return isOwn ? { kind: "pointer" } : { kind: "existing", ref };
}

function classify(analysis: Analysis, node: FunctionNode): ReturnedArray | undefined {
  const returned = returnedRefs(analysis, node);
  const ref = returned[0]?.ref;
  if (!isArrayRef(ref) || conflictIn(analysis, node, returned) !== undefined) {
    return chosenArray(analysis, returned);
  }
  if (!isCreatedIn(analysis, node, ref)) {
    return sharedArray(analysis, node, ref);
  }
  const arrays = returned.flatMap(({ value, ref: created }) =>
    created?.kind === "array" ? [[value, created.node] as const] : [],
  );
  return { kind: "new", arrays: new Map(arrays) };
}

/** What a call of the function results in, if that is an array that is known before it runs. */
export function returnedArray(analysis: Analysis, node: FunctionNode): ReturnedArray | undefined {
  const { returned, resolving } = analysis;
  if (returned.has(node) || resolving.has(node) || !returnsArrays(analysis, node)) {
    return returned.get(node);
  }
  resolving.add(node);
  const result = classify(analysis, node);
  resolving.delete(node);
  returned.set(node, result);
  return result;
}

/**
 * Whether the array is built right where the caller wants it: every `return` gives this one, or it
 * is created by the `return` itself.
 */
export function isElided(analysis: Analysis, node: ArrayNode): boolean {
  const home = ownerFunction(analysis.project, node);
  const returned = home && returnedArray(analysis, home);
  if (returned?.kind !== "new") {
    return false;
  }
  const arrays = [...returned.arrays];
  return (
    arrays.every(([, array]) => array === node) ||
    arrays.some(([value, array]) => array === node && contains(value, node))
  );
}

/** Whether the value is what another function returns, which then has the problem. */
function isPassedOn(analysis: Analysis, value: Node): boolean {
  const call = unwrap(value);
  const callee = isCallExpression(call) ? resolveRef(analysis, call.expression) : undefined;
  return callee?.kind === "function" && returnsArrays(analysis, callee.node);
}

/** Without a heap, a caller has to know which array a call results in. */
function problemIn(analysis: Analysis, node: FunctionNode): Returned | undefined {
  const returned = returnedRefs(analysis, node);
  return analysis.heap === undefined
    ? conflictIn(analysis, node, returned)
    : returned.find((entry) => !isArray(entry));
}

export function checkReturns(analysis: Analysis): void {
  const problems = [...analysis.project.modules.values()]
    .flatMap(({ file }) => descendants(file))
    .filter(isFunctionNode)
    .filter((node) => returnsArrays(analysis, node))
    .map((node) => problemIn(analysis, node))
    .filter((problem) => problem !== undefined);
  const causes = problems.filter(({ value, ref }) => ref || !isPassedOn(analysis, value));
  for (const { value } of causes.length > 0 ? causes : problems) {
    const message =
      "a function must always return a new array, or always the same one; to choose between arrays, return a copy such as `[...xs]`, or set `memory.heap` in panio.config.ts";
    analysis.reporter.error(value, "UNSUPPORTED", message);
  }
}
