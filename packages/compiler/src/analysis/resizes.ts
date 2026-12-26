import { type CallExpression, isCallExpression } from "typescript/ast";

import { descendants } from "../ast.ts";
import type { Analysis, ArraySource, Ref } from "../types.ts";
import { type Resize, arraySource, resizeAt } from "./arrays.ts";
import { evaluate } from "./constants.ts";
import { registrationMethod } from "./program.ts";
import { isImmutable, memberOf, namesReadonly, resolveRef } from "./refs.ts";
import { type PassedArray, arraysFor, bindArrays, callsAt } from "./usage.ts";

/** Reports a change of an array that is `readonly` or that nothing names. */
function checkMutable(analysis: Analysis, { receiver }: Resize): void {
  const ref = resolveRef(analysis, receiver);
  const isFixed = ref?.kind === "array" && isImmutable(analysis, ref.node);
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
function watchedArray(analysis: Analysis, node: CallExpression): readonly PassedArray[] {
  const source = arraySource(watchedField(analysis, node));
  const [, argument] = node.arguments;
  const handler = argument && resolveRef(analysis, argument);
  const parameter = handler?.kind === "function" ? handler.node.parameters[0] : undefined;
  return parameter && source ? [[parameter, source]] : [];
}

/** Finds the arrays whose length can change, also through the parameters that stand for them. */
export function resizedArrays(analysis: Analysis): ReadonlySet<ArraySource> {
  const nodes = [...analysis.project.modules.values()].flatMap(({ file }) => descendants(file));
  const resizes = nodes
    .map((node) => resizeAt(analysis, node))
    .filter((found) => found !== undefined);
  for (const resize of resizes) {
    checkMutable(analysis, resize);
  }
  const bindings = bindArrays(
    nodes
      .filter(isCallExpression)
      .flatMap((node) => [
        ...callsAt(analysis, node).flatMap(({ arrays }) => [...arrays]),
        ...watchedArray(analysis, node),
      ]),
  );
  const resized = new Set<ArraySource>(
    resizes.flatMap(({ receiver }) => {
      const source = arraySource(resolveRef(analysis, receiver));
      return source === undefined ? [] : arraysFor(bindings, source);
    }),
  );
  const parameters = [...bindings].filter(([, arrays]) => !arrays.isDisjointFrom(resized));
  return new Set([...resized, ...parameters.map(([parameter]) => parameter)]);
}
