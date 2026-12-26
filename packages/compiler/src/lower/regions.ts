import type { Node } from "typescript/ast";

import type { FunctionScope, Region } from "../types.ts";

/** What code results in, and the statements that give its references back. */
interface Finished<T> {
  readonly value: T;
  readonly drops: readonly string[];
}

/** Statements after which nothing runs; they gave the references back themselves. */
const EXIT = /^(?:return\b|break;|continue;|goto )/u;

/** Gives back the references that code inside the regions from `depth` on holds. */
export function dropsFrom({ regions }: FunctionScope, depth = 0): readonly string[] {
  return regions
    .slice(depth)
    .toReversed()
    .flatMap(({ drops }) => drops);
}

/** Runs `lower`, whose variables end where the caller puts the `drops`. */
export function openRegion<T>(
  { regions }: FunctionScope,
  kind: Region["kind"],
  node: Node,
  lower: () => T,
): Finished<T> {
  const region: Region = { kind, node, slots: new Map(), drops: [] };
  regions.push(region);
  const value = lower();
  regions.pop();
  return { value, drops: region.drops };
}

/** Runs `lower`, and then gives back the references of the variables that it defined. */
export function inRegion(
  scope: FunctionScope,
  kind: Region["kind"],
  node: Node,
  lower: () => void,
): void {
  const { drops } = openRegion(scope, kind, node, lower);
  if (!EXIT.test(scope.lines.at(-1) ?? "")) {
    scope.lines.push(...drops);
  }
}
