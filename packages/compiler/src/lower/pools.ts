import { type Node, isArrayLiteralExpression, isCallExpression } from "typescript/ast";

import { arrayHome, isDefaultValue, isSharedSlot } from "../analysis/arrays.ts";
import { addAll } from "../analysis/length-steps.ts";
import { routeHandlers } from "../analysis/routes.ts";
import { calledFunctions, registeredFunctions } from "../analysis/usage.ts";
import { abiOf, isManaged, layoutOf, typeName } from "../ctypes.ts";
import type { ArrayInstance, Codegen, FunctionNode } from "../types.ts";
import { arrayType } from "./arrays.ts";

/** An array that only holds something while its function runs. */
interface LocalArray {
  readonly array: ArrayInstance;
  readonly home: FunctionNode;
}

/** What each function can run, by the function. */
type Reach = ReadonlyMap<FunctionNode, ReadonlySet<FunctionNode>>;

/** A helper used at boot and on core 1 cannot join either core's pools. */
function arraysByCore(
  { analysis, model }: Codegen,
  locals: readonly LocalArray[],
): readonly (readonly LocalArray[])[] {
  if (!model.registrations.some(({ kind }) => kind === "spawn1")) {
    return [locals];
  }
  const core0 = new Set<FunctionNode>();
  const core1 = new Set<FunctionNode>();
  for (const registration of model.registrations) {
    for (const node of registeredFunctions(registration)) {
      addAll(registration.kind === "spawn1" ? core1 : core0, calledFunctions(analysis, node));
    }
  }
  for (const node of [...model.boot, ...routeHandlers(model.http)]) {
    addAll(core0, calledFunctions(analysis, node));
  }
  const exclusive = locals.filter(({ home }) => core0.has(home) !== core1.has(home));
  return [...Map.groupBy(exclusive, ({ home }) => core1.has(home)).values()];
}

/** The function that an array is local to, if nothing outside its runs can use the array. */
function homeOf({ analysis }: Codegen, node: Node): FunctionNode | undefined {
  const isLocal =
    (isArrayLiteralExpression(node) || isCallExpression(node)) &&
    isSharedSlot(analysis, node) &&
    !isDefaultValue(node) &&
    analysis.heap?.shared.has(node) !== true;
  return isLocal ? arrayHome(analysis, node) : undefined;
}

function localArrays(codegen: Codegen): readonly LocalArray[] {
  return [...codegen.arrays].flatMap(([node, units]) => {
    const home = homeOf(codegen, node);
    const arrays = [...units.values()].filter(({ element }) => !isManaged(element));
    return home === undefined ? [] : arrays.map((array) => ({ array, home }));
  });
}

/** GCC cannot see that two headers lead to one room, so it only expects that for equal elements. */
function haveSafeTypes(a: ArrayInstance, b: ArrayInstance): boolean {
  const isDirect = a.header === undefined && b.header === undefined;
  return isDirect || typeName(a.element) === typeName(b.element);
}

function canShare(reach: Reach, a: LocalArray, b: LocalArray): boolean {
  const canOverlap =
    reach.get(a.home)?.has(b.home) === true || reach.get(b.home)?.has(a.home) === true;
  return !canOverlap && haveSafeTypes(a.array, b.array);
}

/** Puts each array into the first pool where it can never meet another one, the largest first. */
function fillPools(
  reach: Reach,
  arrays: readonly LocalArray[],
): readonly (readonly LocalArray[])[] {
  const pools: LocalArray[][] = [];
  for (const local of arrays) {
    const pool = pools.find((others) => others.every((other) => canShare(reach, local, other)));
    if (pool === undefined) {
      pools.push([local]);
    } else {
      pool.push(local);
    }
  }
  return pools.filter(({ length }) => length > 1);
}

/** The room that arrays of functions share which never run at the same time, by the C name of each. */
export function poolArrays(codegen: Codegen): ReadonlyMap<string, string> {
  const { analysis } = codegen;
  const abi = abiOf(analysis.project.board.hal);
  const sizeOf = ({ array }: LocalArray): number => layoutOf(arrayType(array), abi).size;
  const locals = localArrays(codegen).toSorted((a, b) => sizeOf(b) - sizeOf(a));
  const homes = new Set(locals.map(({ home }) => home));
  const reach: Reach = new Map([...homes].map((home) => [home, calledFunctions(analysis, home)]));
  const pools = arraysByCore(codegen, locals).flatMap((arrays) => fillPools(reach, arrays));
  return new Map(
    pools.flatMap((pool, index) => pool.map(({ array }) => [array.code, `g_pool_${index}`])),
  );
}
