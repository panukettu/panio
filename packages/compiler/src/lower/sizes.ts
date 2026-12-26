import type { Node } from "typescript/ast";

import { addAll } from "../analysis/length-steps.ts";
import {
  I64,
  POSITIVE_I32,
  WRAPPED_U32,
  arrayPointer,
  headerElement,
  intOf,
  intRange,
  isMaybe,
  isNumeric,
  isOptional,
  optionalPlace,
  optionalWith,
  sizedType,
  typeName,
} from "../ctypes.ts";
import type {
  ArraySource,
  CType,
  Codegen,
  Expr,
  Inference,
  ScalarType,
  SequenceFact,
  TypeFact,
  ValueLog,
} from "../types.ts";
import { commonNumber, mayBeNegative, mayWrap } from "./numbers.ts";
import { allUnits, findUnit, saveUnit } from "./per-unit.ts";

/** Something that holds a value, and what TypeScript knows about it. */
export interface PlaceSource {
  readonly node: Node;
  readonly key: string;
  readonly fact: TypeFact;
  /** Whether the source names the type. */
  readonly isAnnotated: boolean;
}

/** Whether a place of the given type holds the value without changing it. */
export function fits({ type, constant }: Expr, target: ScalarType): boolean {
  const name = intOf(target);
  if (typeof constant !== "number" || name === undefined) {
    return typeName(type) === typeName(target) || typeof constant === "number";
  }
  const [min, max] = intRange(name);
  return Number.isInteger(constant) && constant >= min && constant <= max;
}

/** The size of a place without one in the source, which records every value it gets. */
export function inferredType(
  codegen: Codegen,
  node: Node,
  key: string,
  declared?: ScalarType,
): ScalarType {
  const { inferences } = codegen;
  const { type, log } =
    findUnit(inferences, node, key) ??
    saveUnit(inferences, node, key, {
      type: declared ?? POSITIVE_I32,
      log: { values: [], isOpen: true },
      ...(declared && { declared }),
    });
  return { ...type, log };
}

/** What the elements of an array are, and the array or the name that they belong to. */
export interface ElementSource {
  readonly node: Node;
  readonly key: string;
  readonly element: SequenceFact["element"];
  /** Whether TypeScript only guesses the size of the numbers. */
  readonly isGuessed: boolean;
}

/** Plain numbers take the size of all values that the array ever gets, however deep they are. */
export function sizedElement(codegen: Codegen, source: ElementSource): CType | undefined {
  const { node, key, element, isGuessed } = source;
  if (element.kind === "number") {
    return inferredType(codegen, node, key);
  }
  if (element.kind === "sequence") {
    const inner = { ...source, key: `${key}[]`, element: element.element };
    const type = sizedElement(codegen, inner);
    return type && arrayPointer(type);
  }
  const isInferred = isGuessed && element.kind === "scalar" && isNumeric(element);
  return isInferred ? inferredType(codegen, node, key, element) : element;
}

/** Whether the values of a place still decide its size. */
function isOpen(log: ValueLog | undefined): log is ValueLog {
  return log?.isOpen === true;
}

/** Gives a place the size of one that has it from the source, which can only happen once. */
function requireSize(log: ValueLog, node: Node, fixed: ScalarType): boolean {
  const { log: _, ...type } = fixed;
  const isSame = log.required === undefined || log.required.type.name === type.name;
  log.required = { type, node };
  return isSame;
}

function matchNumbers(
  { flows, matches }: Codegen,
  node: Node,
  [left, right]: readonly [ScalarType, ScalarType],
): boolean {
  const [from, to] = [left.log, right.log];
  if (isOpen(from) && isOpen(to)) {
    matches.push({ from, to }, { from: to, to: from });
    return true;
  }
  if (from !== undefined && to !== undefined) {
    flows.push({ from, to }, { from: to, to: from });
  }
  const [log, fixed] = isOpen(from) ? [from, right] : [to, left];
  return isOpen(log) ? requireSize(log, node, fixed) : left.name === right.name;
}

/** Whether one array can be in two places, whose numbers get the same size if one has none yet. */
export function matchTypes(codegen: Codegen, node: Node, left: CType, right: CType): boolean {
  const [from, to] = [headerElement(left), headerElement(right)];
  if (from === undefined || to === undefined) {
    return typeName(left) === typeName(right);
  }
  const areNumbers =
    from.kind === "scalar" && to.kind === "scalar" && isNumeric(from) && isNumeric(to);
  return areNumbers ? matchNumbers(codegen, node, [from, to]) : matchTypes(codegen, node, from, to);
}

/** A sized alias fixes the layout, but stores through a plain number array must still fit. */
export function checkedElement(
  { checkedElements }: Codegen,
  source: ArraySource,
  type: CType,
): CType {
  if (type.kind !== "scalar" || !isNumeric(type)) {
    return type;
  }
  const checked = checkedElements.get(source) ?? { ...type, log: { values: [] } };
  checkedElements.set(source, checked);
  return checked;
}

function numberIn(type: CType): ScalarType | undefined {
  const value = isOptional(type) ? optionalPlace(type) : type;
  return value.kind === "scalar" && isNumeric(value) ? value : undefined;
}

/** The type of a place that can be without the array. */
function maybeArray(
  codegen: Codegen,
  { node, key, isAnnotated }: PlaceSource,
  { element }: SequenceFact,
): CType | undefined {
  const inner = sizedElement(codegen, { node, key, element, isGuessed: !isAnnotated });
  return inner && optionalWith(codegen.analysis.project.structs, arrayPointer(inner));
}

function isPlainNumber({ kind }: TypeFact): boolean {
  return kind === "number" || kind === "maybeNumber";
}

/**
 * The type of a place: the one that the source names, or else what its values need. TypeScript infers
 * `u8` for a sum of `u8` elements.
 */
export function placeType(codegen: Codegen, source: PlaceSource): CType | undefined {
  const { node, key, fact, isAnnotated } = source;
  if (fact.kind === "maybeArray") {
    return maybeArray(codegen, source, fact.array);
  }
  const type = sizedType(fact);
  const value = type && numberIn(type);
  const isPlain = isPlainNumber(fact);
  if (value === undefined || (isAnnotated && !isPlain)) {
    return type;
  }
  const inferred = inferredType(codegen, node, key, isPlain ? undefined : value);
  return isMaybe(fact) ? optionalWith(codegen.analysis.project.structs, inferred) : inferred;
}

/** Makes room for a total that its own values can outgrow: each round adds to a wrapped `u32`. */
export function widenTotal(type: CType): void {
  const values = numberIn(type)?.log?.values;
  if (values?.some(mayWrap) === true) {
    values.push({ code: "", type: I64 });
  }
}

/* ---- Between passes ---- */

/** Sizes only grow, so a pass in which none did is the last one. */
function neededType({ declared, type, log: { values, required } }: Inference): ScalarType {
  if (required !== undefined) {
    return required.type;
  }
  const all = [...values, { code: "", type }];
  const isDeclared = declared !== undefined && type.name === declared.name;
  if (isDeclared && values.every((value) => fits(value, declared))) {
    return all.some(mayWrap) ? WRAPPED_U32 : declared;
  }
  const needed = commonNumber(all);
  return needed.name === "i32" && !all.some(mayBeNegative) ? POSITIVE_I32 : needed;
}

/** What a function stores in its parameter ends up in the array that the caller passed. */
function followFlows({ flows }: Codegen): void {
  let isStable = false;
  while (!isStable) {
    isStable = true;
    for (const { from, to } of flows) {
      const missing = from.values.filter((value) => !to.values.includes(value));
      to.values.push(...missing);
      isStable &&= missing.length === 0;
    }
  }
}

function isSameType(a: ScalarType, b: ScalarType): boolean {
  return a.name === b.name && a.isPositive === b.isPositive && a.mayWrap === b.mayWrap;
}

/** Constant stores are range-checked by coerceNumber. Runtime integers need their whole range. */
function fitsElement(value: Expr, target: ScalarType): boolean {
  if (typeof value.constant === "number" || fits(value, target)) {
    return true;
  }
  const from = intOf(value.type);
  const to = intOf(target);
  if (from === undefined || to === undefined) {
    return false;
  }
  const [min, max] = intRange(from);
  const [low, high] = intRange(to);
  return low <= (mayBeNegative(value) ? min : 0) && max <= high;
}

function checkElements({ analysis, checkedElements, inferences }: Codegen): void {
  const checked = [...checkedElements].map(([node, type]) => ({ node, type, log: type.log }));
  const required = allUnits(inferences).flatMap(({ log }) =>
    log.required ? [{ ...log.required, log }] : [],
  );
  for (const { node, type, log } of [...checked, ...required]) {
    if (log?.values.some((value) => !fitsElement(value, type)) === true) {
      const message = `this array can hold numbers that do not fit the shared element type \`${type.name}\``;
      analysis.reporter.error(node, "UNSUPPORTED", message);
    }
  }
}

/** The size for all places that share an array. */
function widerType(places: readonly Inference[]): ScalarType {
  const values = places.map(({ type }) => ({ code: "", type }));
  const [first] = values;
  if (first && values.every(({ type }) => type.name === first.type.name)) {
    return (values.find(mayWrap) ?? values.find(mayBeNegative) ?? first).type;
  }
  const type = commonNumber(values);
  return type.name === "i32" && !values.some(mayBeNegative) ? POSITIVE_I32 : type;
}

function joinGroup({ analysis }: Codegen, places: readonly Inference[]): void {
  const sizes = places.flatMap(({ log }) => log.required ?? []);
  const [required] = sizes;
  const conflict = sizes.find(({ type }) => type.name !== required?.type.name);
  if (required && conflict) {
    const message = `one array cannot have both \`${required.type.name}\` and \`${conflict.type.name}\` elements`;
    analysis.reporter.error(conflict.node, "UNSUPPORTED", message);
    return;
  }
  const type = required?.type ?? widerType(places);
  for (const place of places) {
    place.type = type;
    if (required) {
      place.log.required = required;
    }
  }
}

/** Collect each connected component before choosing its element size. */
function joinMatches(codegen: Codegen): void {
  const byLog = new Map(allUnits(codegen.inferences).map((place) => [place.log, place]));
  const neighbors = Map.groupBy(codegen.matches, ({ from }) => from);
  for (const start of neighbors.keys()) {
    const group = new Set([start]);
    for (const log of group) {
      addAll(
        group,
        (neighbors.get(log) ?? []).map(({ to }) => to),
      );
      neighbors.delete(log);
    }
    joinGroup(
      codegen,
      [...group].flatMap((log) => byLog.get(log) ?? []),
    );
  }
}

/** Sizes every place for the values of this pass, and tells whether that changed nothing. */
export function settle(codegen: Codegen): boolean {
  followFlows(codegen);
  const known = allUnits(codegen.inferences).map((inference) => ({
    inference,
    before: inference.type,
  }));
  for (const { inference } of known) {
    inference.type = neededType(inference);
  }
  joinMatches(codegen);
  const isStable = known.every(({ inference, before }) => isSameType(inference.type, before));
  if (isStable) {
    checkElements(codegen);
  }
  return isStable;
}

export function forgetValues({ inferences }: Codegen): void {
  for (const { log } of allUnits(inferences)) {
    log.values.length = 0;
    delete log.required;
  }
}
