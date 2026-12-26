import type { Node } from "typescript/ast";

import {
  I64,
  POSITIVE_I32,
  WRAPPED_U32,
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
  TypeFact,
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
      log: { values: [] },
      ...(declared && { declared }),
    });
  return { ...type, log };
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

/**
 * The type of a place: the one that the source names, or else what its values need. TypeScript infers
 * `u8` for a sum of `u8` elements.
 */
export function placeType(codegen: Codegen, source: PlaceSource): CType | undefined {
  const { node, key, fact, isAnnotated } = source;
  const type = sizedType(fact);
  const value = type && numberIn(type);
  const isPlain = fact.kind === "number" || fact.kind === "maybeNumber";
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
function neededType({ declared, type, log: { values } }: Inference): ScalarType {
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

function checkElements({ analysis, checkedElements }: Codegen): void {
  for (const [source, type] of checkedElements) {
    if (type.log?.values.some((value) => !fitsElement(value, type)) === true) {
      const message = `this array can hold numbers that do not fit the shared element type \`${type.name}\``;
      analysis.reporter.error(source, "UNSUPPORTED", message);
    }
  }
}

/** Sizes every place for the values of this pass, and tells whether that changed nothing. */
export function settle(codegen: Codegen): boolean {
  followFlows(codegen);
  let isStable = true;
  for (const inference of allUnits(codegen.inferences)) {
    const next = neededType(inference);
    isStable &&= isSameType(next, inference.type);
    inference.type = next;
  }
  if (isStable) {
    checkElements(codegen);
  }
  return isStable;
}

export function forgetValues({ inferences }: Codegen): void {
  for (const { log } of allUnits(inferences)) {
    log.values.length = 0;
  }
}
