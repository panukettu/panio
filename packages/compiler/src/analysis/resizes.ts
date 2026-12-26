import {
  type CallExpression,
  type Node,
  type ParameterDeclaration,
  isBinaryExpression,
  isCallExpression,
} from "typescript/ast";

import { descendants, isArrayPointer, isListed } from "../ast.ts";
import type { Analysis, ArrayBindings, ArrayNode, ArraySource, Ref } from "../types.ts";
import { type ArrayChange, arraySource, changeAt, isFusedFilter } from "./arrays.ts";
import { evaluate } from "./constants.ts";
import { registrationMethod } from "./program.ts";
import { isReadonlySource, memberOf, namesReadonly, replacedArray, resolveRef } from "./refs.ts";
import { isElided } from "./results.ts";
import { arraysFor, callsAt } from "./usage.ts";

/** The array that each parameter gets in one call. */
type Arguments = ReadonlyMap<ArraySource, ArraySource>;

/** What every call passes, and what each name can stand for. */
interface Passed {
  readonly calls: readonly Arguments[];
  readonly bindings: ArrayBindings;
}

/** Reports a change of an array that is `readonly` or that nothing names. */
function checkMutable(analysis: Analysis, { receiver }: ArrayChange): void {
  const isReplaced =
    isBinaryExpression(receiver.parent) && replacedArray(analysis, receiver.parent);
  if (isReplaced) {
    return;
  }
  const source = arraySource(resolveRef(analysis, receiver));
  const isFixed = source !== undefined && isReadonlySource(analysis, source);
  if (isFixed || namesReadonly(analysis, receiver)) {
    const message = "this array is `readonly` or has no name, so its length cannot change";
    analysis.reporter.error(receiver, "UNSUPPORTED", message);
  }
}

/** The state field that a call of `program.watch` names. */
function watchedField(analysis: Analysis, node: CallExpression): Ref | undefined {
  const callee = resolveRef(analysis, node.expression);
  const [key] = node.arguments;
  const name = key && evaluate(analysis, key);
  return callee?.kind === "member" &&
    callee.owner.kind === "instance" &&
    registrationMethod(analysis, node) === "watch" &&
    typeof name === "string"
    ? memberOf(analysis, { kind: "state", program: callee.owner.node }, name)
    : undefined;
}

/** A watcher gets the array of its state field. */
function watchedArray(
  analysis: Analysis,
  node: CallExpression,
): ReadonlyMap<ParameterDeclaration, ArraySource> {
  const source = arraySource(watchedField(analysis, node));
  const [, argument] = node.arguments;
  const handler = argument && resolveRef(analysis, argument);
  const parameter = handler?.kind === "function" ? handler.node.parameters[0] : undefined;
  return new Map(parameter && source ? [[parameter, source]] : []);
}

export function projectNodes({ project }: Analysis): readonly Node[] {
  return [...project.modules.values()].flatMap(({ file }) => descendants(file));
}

/** The arrays that every call passes, also that of a watcher. */
export function passedArrays(analysis: Analysis, nodes: readonly Node[]) {
  return nodes
    .filter(isCallExpression)
    .flatMap((node) => [
      ...callsAt(analysis, node).map(({ arrays }) => arrays),
      watchedArray(analysis, node),
    ]);
}

/** Follows two names of one function to its callers, until they are the same array. */
function canMeet(
  passed: Passed,
  a: ArraySource,
  b: ArraySource,
  seen = new Map<ArraySource, Set<ArraySource>>(),
): boolean {
  const { calls, bindings } = passed;
  if (isArrayPointer(a) || isArrayPointer(b)) {
    return !new Set(arraysFor(bindings, a)).isDisjointFrom(new Set(arraysFor(bindings, b)));
  }
  const known = seen.get(a) ?? new Set();
  if (a === b || known.has(b)) {
    return a === b;
  }
  seen.set(a, known.add(b));
  return calls
    .filter((call) => call.has(a) || call.has(b))
    .some((call) => canMeet(passed, call.get(a) ?? a, call.get(b) ?? b, seen));
}

/** Whether two names in a function stand for the same array in any call of it. */
export function canBeSame(analysis: Analysis, a: ArraySource, b: ArraySource): boolean {
  const { bindings } = analysis;
  const calls = passedArrays(analysis, projectNodes(analysis));
  return a === b || canMeet({ calls, bindings }, a, b);
}

/** The array that `node` creates, if only the device knows how many elements it starts with. */
function openArray(analysis: Analysis, node: Node): readonly ArrayNode[] {
  const ref = resolveRef(analysis, node);
  const isCreated = ref?.kind === "array" && ref.node === node && !isFusedFilter(analysis, node);
  return isCreated && (!isListed(ref.node) || isElided(analysis, ref.node)) ? [ref.node] : [];
}

/**
 * Finds the arrays whose length can change or is not known from the source, and the names that stand
 * for them. A pointer can also get an array with another length.
 */
export function resizedArrays(analysis: Analysis): ReadonlySet<ArraySource> {
  const { bindings, flows } = analysis;
  const nodes = projectNodes(analysis);
  const changes = nodes
    .map((node) => changeAt(analysis, node))
    .filter((change) => change !== undefined)
    .filter(({ resizes }) => resizes);
  for (const change of changes) {
    checkMutable(analysis, change);
  }
  const resized = new Set<ArraySource>([
    ...nodes.flatMap((node) => openArray(analysis, node)),
    ...changes.flatMap(({ receiver }) => {
      const source = arraySource(resolveRef(analysis, receiver));
      return source === undefined ? [] : arraysFor(bindings, source);
    }),
  ]);
  const names = [...bindings].filter(([, arrays]) => !arrays.isDisjointFrom(resized));
  return new Set([...resized, ...names.map(([name]) => name), ...flows.map(({ to }) => to)]);
}
