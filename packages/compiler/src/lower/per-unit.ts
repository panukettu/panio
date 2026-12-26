import type { Node } from "typescript/ast";

import type { PerUnit } from "../types.ts";

export function findUnit<T>(results: PerUnit<T>, node: Node, key: string): T | undefined {
  return results.get(node)?.get(key);
}

export function saveUnit<T>(results: PerUnit<T>, node: Node, key: string, result: T): T {
  const known = results.get(node) ?? new Map<string, T>();
  results.set(node, known.set(key, result));
  return result;
}

export function allUnits<T>(results: PerUnit<T>): readonly T[] {
  return [...results.values()].flatMap((units) => [...units.values()]);
}
