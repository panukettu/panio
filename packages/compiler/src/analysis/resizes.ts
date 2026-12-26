import {
  type CallExpression,
  type Node,
  type ParameterDeclaration,
  isCallExpression,
} from "typescript/ast";

import { descendants } from "../ast.ts";
import type { Analysis, ArraySource, Ref } from "../types.ts";
import { type Resize, arraySource, resizeAt } from "./arrays.ts";
import { evaluate } from "./constants.ts";
import { registrationMethod } from "./program.ts";
import { isImmutable, isReadonlyName, memberOf, namesReadonly, resolveRef } from "./refs.ts";
import { arraysFor, bindArrays, callsAt } from "./usage.ts";

/** The array that each parameter gets in one call. */
type Arguments = ReadonlyMap<ArraySource, ArraySource>;

/** Whether the array itself cannot change, whatever name an expression has for it. */
function isFixed(analysis: Analysis, ref: Ref | undefined): boolean {
  return ref?.kind === "arrayParam"
    ? isReadonlyName(analysis, ref.node.name)
    : ref?.kind === "array" && isImmutable(analysis, ref.node);
}

/** Reports a change of an array that is `readonly` or that nothing names. */
function checkMutable(analysis: Analysis, { receiver }: Resize): void {
  if (isFixed(analysis, resolveRef(analysis, receiver)) || namesReadonly(analysis, receiver)) {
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

function projectNodes({ project }: Analysis): readonly Node[] {
  return [...project.modules.values()].flatMap(({ file }) => descendants(file));
}

/** The arrays that every call passes, also that of a watcher. */
function passedArrays(analysis: Analysis, nodes: readonly Node[]) {
  return nodes
    .filter(isCallExpression)
    .flatMap((node) => [
      ...callsAt(analysis, node).map(({ arrays }) => arrays),
      watchedArray(analysis, node),
    ]);
}

/** Follows two names of one function to its callers, until they are the same array. */
function canMeet(
  calls: readonly Arguments[],
  a: ArraySource,
  b: ArraySource,
  seen = new Map<ArraySource, Set<ArraySource>>(),
): boolean {
  const known = seen.get(a) ?? new Set();
  if (a === b || known.has(b)) {
    return a === b;
  }
  seen.set(a, known.add(b));
  return calls
    .filter((call) => call.has(a) || call.has(b))
    .some((call) => canMeet(calls, call.get(a) ?? a, call.get(b) ?? b, seen));
}

/** Whether two names in a function stand for the same array in any call of it. */
export function canBeSame(analysis: Analysis, a: ArraySource, b: ArraySource): boolean {
  return a === b || canMeet(passedArrays(analysis, projectNodes(analysis)), a, b);
}

/** Finds the arrays whose length can change, also through the parameters that stand for them. */
export function resizedArrays(analysis: Analysis): ReadonlySet<ArraySource> {
  const nodes = projectNodes(analysis);
  const resizes = nodes
    .map((node) => resizeAt(analysis, node))
    .filter((found) => found !== undefined);
  for (const resize of resizes) {
    checkMutable(analysis, resize);
  }
  const bindings = bindArrays(passedArrays(analysis, nodes).flatMap((arrays) => [...arrays]));
  const resized = new Set<ArraySource>(
    resizes.flatMap(({ receiver }) => {
      const source = arraySource(resolveRef(analysis, receiver));
      return source === undefined ? [] : arraysFor(bindings, source);
    }),
  );
  const parameters = [...bindings].filter(([, arrays]) => !arrays.isDisjointFrom(resized));
  return new Set([...resized, ...parameters.map(([parameter]) => parameter)]);
}
