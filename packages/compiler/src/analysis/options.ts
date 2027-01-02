import type { NewExpression, Node, ObjectLiteralExpression } from "tsrs/ast";

import { cIdentifier } from "../ctypes.ts";
import type { Analysis, Constant, DeviceBase, PinClaim } from "../types.ts";
import { evaluate } from "./constants.ts";
import { entryOf, recordProperty, resolveRef } from "./refs.ts";

/** An object literal whose properties configure something at compile time. */
export interface OptionContext {
  readonly analysis: Analysis;
  readonly options: ObjectLiteralExpression | undefined;
}

export interface DeviceContext extends OptionContext {
  readonly name: string;
  readonly node: NewExpression;
}

export interface IntRule {
  readonly key: string;
  readonly fallback?: number;
  readonly min: number;
  readonly max: number;
}

export interface FloatRule {
  readonly key: string;
  readonly fallback: number;
  /** Completes the message "`key` must be …". */
  readonly range: string;
  readonly isValid: (value: number) => boolean;
}

export interface NumberChoice {
  readonly key: string;
  readonly values: readonly number[];
  readonly fallback: number;
}

export const MAX_HZ = 0x7f_ff_ff_ff;

/** The object literal that `node` refers to. Spreads would hide properties from `option`. */
export function literalAt(
  analysis: Analysis,
  node: Node,
  name: string,
): ObjectLiteralExpression | undefined {
  const ref = resolveRef(analysis, node);
  const literal = ref?.kind === "record" ? ref.node : undefined;
  const unnamed = literal?.properties.find((property) => entryOf(property) === undefined);
  if (literal === undefined || unnamed !== undefined) {
    const message = `${name} must be an object literal that lists every property`;
    analysis.reporter.error(unnamed ?? node, "NOT_CONSTANT", message);
  }
  return literal;
}

export function argument({ node }: DeviceContext, index: number): Node | undefined {
  return node.arguments?.[index];
}

export function option({ analysis, options }: OptionContext, key: string): Node | undefined {
  return options && recordProperty(options, key, analysis);
}

export function constant(
  { analysis }: OptionContext,
  node: Node | undefined,
): Constant | undefined {
  const value = node && evaluate(analysis, node);
  if (node !== undefined && value === undefined) {
    analysis.reporter.error(node, "NOT_CONSTANT", "device options must be compile-time constants");
  }
  return value;
}

function isWhole(value: Constant | undefined, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function checkedInt(context: OptionContext, node: Node | undefined, rule: IntRule): number {
  const { key, min, max, fallback = min } = rule;
  const value = node === undefined ? fallback : constant(context, node);
  if (isWhole(value, min, max)) {
    return value;
  }
  if (node !== undefined) {
    const message = `\`${key}\` must be an integer in ${min}..${max}`;
    context.analysis.reporter.error(node, "DEVICE_OPTION", message);
  }
  return fallback;
}

export function intOption(context: OptionContext, rule: IntRule): number {
  return checkedInt(context, option(context, rule.key), rule);
}

/** The value is checked and returned with the precision that it has on the device. */
export function floatOption(
  context: OptionContext,
  { key, fallback, range, isValid }: FloatRule,
): number {
  const node = option(context, key);
  const value = constant(context, node);
  if (node === undefined || value === undefined) {
    return Math.fround(fallback);
  }
  if (typeof value === "number" && isValid(Math.fround(value))) {
    return Math.fround(value);
  }
  context.analysis.reporter.error(node, "DEVICE_OPTION", `\`${key}\` must be ${range}`);
  return Math.fround(fallback);
}

export function numberChoice(
  context: OptionContext,
  { key, values, fallback }: NumberChoice,
): number {
  const node = option(context, key);
  const value = constant(context, node);
  const chosen = values.find((candidate) => candidate === value);
  if (node !== undefined && value !== undefined && chosen === undefined) {
    const message = `\`${key}\` must be one of ${values.join(", ")}`;
    context.analysis.reporter.error(node, "DEVICE_OPTION", message);
  }
  return chosen ?? fallback;
}

export function boolOption(context: OptionContext, key: string, fallback: boolean): boolean {
  const value = constant(context, option(context, key));
  return typeof value === "boolean" ? value : fallback;
}

export function choice<T extends string>(
  context: OptionContext,
  key: string,
  values: readonly T[],
): T | undefined {
  const value = constant(context, option(context, key));
  return values.find((candidate) => candidate === value);
}

export function hzOption(context: OptionContext, key: string, fallback: number): number {
  const node = option(context, key);
  const value = constant(context, node);
  if (typeof value !== "object" || value.kind !== "frequency") {
    return fallback;
  }
  if (isWhole(value.hz, 1, MAX_HZ)) {
    return value.hz;
  }
  if (node !== undefined) {
    const message = `\`${key}\` must be a whole number of Hz in 1..${MAX_HZ}`;
    context.analysis.reporter.error(node, "DEVICE_OPTION", message);
  }
  return fallback;
}

export function deviceBase(
  { name, node }: DeviceContext,
  claims: readonly (PinClaim | undefined)[],
): DeviceBase {
  const pins = claims.filter((entry) => entry !== undefined);
  return { name, node, cName: `dev_${cIdentifier(name)}`, pins };
}
