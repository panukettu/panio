import {
  type Node,
  SyntaxKind,
  isAwaitExpression,
  isBinaryExpression,
  isBlock,
  isCallExpression,
  isExpression,
  isExpressionStatement,
  isPrefixUnaryExpression,
  isReturnStatement,
  isSpreadElement,
  isVoidExpression,
} from "tsrs/ast";

import { contains, isLogicalAssignment, ownDescendants, unwrap, writtenTarget } from "../ast.ts";
import { integerAt, updateIn } from "../lower/counters.ts";
import type {
  Analysis,
  ArrayNode,
  FunctionNode,
  ProgramModel,
  WatchRegistration,
} from "../types.ts";
import { arraySource, changeAt } from "./arrays.ts";
import { arrayCallAt, bodyDescendants } from "./callbacks.ts";
import { type Place, placeAt } from "./clocks.ts";
import { arrayLength, evaluate } from "./constants.ts";
import { addAll } from "./length-steps.ts";
import { isArrayIndex, resolveRef } from "./refs.ts";
import { calledFunctions, fieldSource } from "./usage.ts";

type FieldWatcher = Pick<WatchRegistration, "field" | "handler">;

/** An assignment of `source + offset` or `!source`. */
interface Move {
  readonly node: Node;
  readonly target: Place | undefined;
  readonly source: Place | undefined;
  readonly offset: number | "flip";
}

function expandEffect(analysis: Analysis, node: Node, seen: Set<FunctionNode>): readonly Node[] {
  const effect = unwrap(node);
  if (isVoidExpression(effect)) {
    return expandEffect(analysis, effect.expression, seen);
  }
  if (isBinaryExpression(effect) && effect.operatorToken.kind === SyntaxKind.CommaToken) {
    return [
      ...expandEffect(analysis, effect.left, seen),
      ...expandEffect(analysis, effect.right, seen),
    ];
  }
  const callee = isCallExpression(effect) ? resolveRef(analysis, effect.expression) : undefined;
  if (callee?.kind !== "function") {
    return [effect];
  }
  return seen.has(callee.node) ? [] : certainEffects(analysis, callee.node, seen);
}

/** What a function does each time, before it waits or can end; `seen` holds each function once. */
function certainEffects(
  analysis: Analysis,
  node: FunctionNode,
  seen = new Set<FunctionNode>(),
): readonly Node[] {
  seen.add(node);
  const { body } = node;
  const parts = body && isBlock(body) ? [...body.statements] : [body ?? node];
  const end = parts.findIndex((part) =>
    [part, ...ownDescendants(part)].some(
      (child) => isReturnStatement(child) || isAwaitExpression(child),
    ),
  );
  return parts
    .slice(0, end === -1 ? parts.length : end)
    .flatMap((part) =>
      expandEffect(analysis, isExpressionStatement(part) ? part.expression : part, seen),
    );
}

function flipIn(analysis: Analysis, node: Node): Move | undefined {
  const isAssigned = isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken;
  const value = isAssigned ? unwrap(node.right) : undefined;
  if (!isAssigned || value === undefined || !isPrefixUnaryExpression(value)) {
    return undefined;
  }
  const [target, source] = [node.left, value.operand].map((side) => placeAt(analysis, side));
  const isFlip = value.operator === SyntaxKind.ExclamationToken;
  return isFlip ? { node, target, source, offset: "flip" } : undefined;
}

function stepIn(analysis: Analysis, node: Node): Move | undefined {
  const update = isExpression(node) ? updateIn(node) : undefined;
  if (update?.sign === undefined) {
    return undefined;
  }
  const { variables, sign, amount } = update;
  const places = variables.map((side) => placeAt(analysis, side));
  const [target, source] = [places[0], places.at(-1)];
  const step = amount === undefined ? 1 : (integerAt(analysis, amount) ?? 0);
  return step === 0 ? undefined : { node, target, source, offset: sign * step };
}

/** The write that always gives `target` a value one step from the one that started the watcher. */
function moveOf(
  analysis: Analysis,
  { field, handler }: FieldWatcher,
  target: string,
  writes: readonly Place[],
): Move | undefined {
  const [parameter] = handler.parameters;
  const isWatched = (source: Place | undefined): boolean =>
    source === field.name ||
    (source !== undefined && source === parameter && !writes.includes(source));
  const isOnlyWrite = writes.filter((place) => place === target).length === 1;
  return certainEffects(analysis, handler)
    .flatMap((node) => flipIn(analysis, node) ?? stepIn(analysis, node) ?? [])
    .filter((move) => isOnlyWrite && move.target === target && isWatched(move.source))
    .find(({ node, offset }) => offset !== "flip" || contains(handler, node));
}

/** How many elements an array always has, as far as the source tells. */
function fixedLength(analysis: Analysis, array: ArrayNode): number {
  return analysis.resized.has(array) ? 0 : (arrayLength(analysis, array) ?? 0);
}

const REWRITE_METHODS = new Set(["fill", "reverse", "sort"]);

function isCopyWithinWrite(analysis: Analysis, array: ArrayNode, values: readonly Node[]): boolean {
  if (fixedLength(analysis, array) <= 1) {
    return false;
  }
  const [target, start] = values;
  const to = target && evaluate(analysis, target);
  const from = start ? evaluate(analysis, start) : 0;
  return to === undefined || from === undefined || to !== from;
}

function isInPlaceWrite(
  analysis: Analysis,
  array: ArrayNode,
  method: string,
  values: readonly Node[],
): boolean {
  if (method === "copyWithin") {
    return isCopyWithinWrite(analysis, array, values);
  }
  return REWRITE_METHODS.has(method) && values.length < 2 && fixedLength(analysis, array) > 1;
}

/** Whether a method always writes to its array, which `sort` only does to two elements or more. */
function isRewrite(analysis: Analysis, array: ArrayNode, node: Node): boolean {
  const { call, method = "" } = arrayCallAt(analysis.project, node) ?? {};
  const values = [...(call?.arguments ?? [])];
  return method === "push"
    ? !values.every(isSpreadElement)
    : isInPlaceWrite(analysis, array, method, values);
}

/** Whether a change of `array` always is one, also to equal values. */
function isCertainWrite(analysis: Analysis, array: ArrayNode, node: Node): boolean {
  const target = writtenTarget(node);
  if (target === undefined || !isBinaryExpression(node)) {
    return isRewrite(analysis, array, node);
  }
  if (isLogicalAssignment(node.operatorToken.kind)) {
    return false;
  }
  if (isArrayIndex(analysis, target)) {
    const index = evaluate(analysis, target.argumentExpression);
    return typeof index === "number" && index < fixedLength(analysis, array);
  }
  const value = unwrap(node.right);
  const created = resolveRef(analysis, value);
  return created?.kind === "array" && created.node === value;
}

/** The write that a watcher of `array` always does to it. */
function rewriteOf(analysis: Analysis, array: ArrayNode, handler: FunctionNode): Node | undefined {
  const own = [array, fieldSource(analysis, array), handler.parameters[0]];
  return certainEffects(analysis, handler).find((node) => {
    const written = changeAt(analysis, node)?.receiver ?? writtenTarget(node);
    const source = written && arraySource(resolveRef(analysis, written));
    return source && own.includes(source) && isCertainWrite(analysis, array, node);
  });
}

function warn({ reporter }: Analysis, node: Node | undefined, message: string): void {
  if (node !== undefined) {
    reporter.warn(node, "WATCH_CYCLE", message);
  }
}

function checkOwn(analysis: Analysis, watch: FieldWatcher, writes: readonly Place[]): void {
  const { field, handler } = watch;
  const name = `\`${field.name}\``;
  if (field.kind === "array") {
    const message = `each run of the watcher of ${name} writes to ${name}, which schedules the next run even when the value is unchanged`;
    warn(analysis, rewriteOf(analysis, field.array, handler), message);
  } else {
    const message = `each run of the watcher of ${name} changes ${name}, which schedules the next run`;
    warn(analysis, moveOf(analysis, watch, field.name, writes)?.node, message);
  }
}

/** `a` writes `b` one step on and `b` does the same to `a`; opposite steps settle. */
function checkPair(
  analysis: Analysis,
  [a, b]: readonly [FieldWatcher, FieldWatcher],
  writes: readonly Place[],
): void {
  const there = moveOf(analysis, a, b.field.name, writes)?.offset;
  const back = moveOf(analysis, b, a.field.name, writes);
  if (typeof there === "number" && typeof back?.offset === "number" && there !== -back.offset) {
    const message = `each run of the watcher of \`${a.field.name}\` changes \`${b.field.name}\` and the other way round, so that the two watchers keep scheduling each other`;
    warn(analysis, back.node, message);
  }
}

/** Everything that a watcher and those that it starts can write, once for each place in the code. */
function writesAfter(
  analysis: Analysis,
  watches: readonly FieldWatcher[],
  { field }: FieldWatcher,
): readonly Place[] {
  const changed = new Set<Place>([field.name]);
  const writes: Place[] = [];
  for (const name of changed) {
    const handlers = watches.filter((watch) => watch.field.name === name);
    const functions = handlers.flatMap(({ handler }) => [...calledFunctions(analysis, handler)]);
    const written = [...new Set(functions)]
      .flatMap((node) => bodyDescendants(analysis.project, node))
      .flatMap((node) => writtenTarget(node) ?? [])
      .flatMap((target) => placeAt(analysis, target) ?? []);
    writes.push(...written);
    addAll(changed, written);
  }
  return writes;
}

/** Reports watchers that always start themselves again, which keeps the core busy. */
export function checkWatchers(analysis: Analysis, { registrations }: ProgramModel): void {
  const watches = registrations.flatMap((entry): FieldWatcher[] => {
    const field = entry.kind === "watch" || entry.kind === "value" ? entry.field : undefined;
    return field ? [{ field, handler: entry.handler }] : [];
  });
  for (const [index, watch] of watches.entries()) {
    const writes = writesAfter(analysis, watches, watch);
    checkOwn(analysis, watch, writes);
    for (const other of watches.slice(index + 1)) {
      checkPair(analysis, [watch, other], writes);
    }
  }
}
