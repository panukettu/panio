import { type CallExpression, type Node, isCallExpression } from "tsrs/ast";

import type { Analysis, InstanceRef, MemberRef } from "../types.ts";
import { evaluate, isValidCodePoint } from "./constants.ts";
import { checkDivisions } from "./divisions.ts";
import { isTested } from "./guards.ts";
import { resolveRef } from "./refs.ts";
import { projectNodes } from "./resizes.ts";

interface ArgumentRange {
  readonly index: number;
  readonly name: string;
  readonly min: number;
  readonly max: number;
}

/** Arguments that the drivers clamp without a word. */
const RATIOS: Readonly<Record<string, readonly ArgumentRange[]>> = {
  "Led.setBrightness": [{ index: 0, name: "duty", min: 0, max: 1 }],
  "NeoPixel.setHsv": [
    { index: 2, name: "s", min: 0, max: 1 },
    { index: 3, name: "v", min: 0, max: 1 },
  ],
  "Motor.drive": [{ index: 0, name: "speed", min: -1, max: 1 }],
  "PCA9685.setDuty": [{ index: 1, name: "duty", min: 0, max: 1 }],
};

const PIXEL_METHODS = new Set(["setPixel", "setHsv"]);
/** How far `1 - 0.8 - 0.2` and the like can miss the end of a range. */
const ROUNDING = 1e-6;

function numberAt(analysis: Analysis, node: Node | undefined): number | undefined {
  const value = node && evaluate(analysis, node);
  return typeof value === "number" ? value : undefined;
}

/** Fractions are left to the check that every integer argument gets. */
function isOutside(index: number, count: number): boolean {
  return Number.isInteger(index) && (index < 0 || index >= count);
}

function pixelCount(analysis: Analysis, { className, node }: InstanceRef): number | undefined {
  return className === "NeoPixel" ? numberAt(analysis, node.arguments?.[1]) : undefined;
}

/** `strip.count` is a constant too, but one of the device. */
function countAt(analysis: Analysis, node: Node): number | undefined {
  const ref = resolveRef(analysis, node);
  const isCount = ref?.kind === "member" && ref.name === "count" && ref.owner.kind === "instance";
  return isCount ? pixelCount(analysis, ref.owner) : undefined;
}

/** The index that `node` stands for, if it is outside and no condition can rule it out. */
function wrongPixel(analysis: Analysis, node: Node, count: number): number | undefined {
  const end = countAt(analysis, node);
  const index = end ?? numberAt(analysis, node);
  const isWrong =
    index !== undefined &&
    isOutside(index, count) &&
    (end !== undefined || !isTested(analysis, node));
  return isWrong ? index : undefined;
}

function checkPixel(analysis: Analysis, call: CallExpression, strip: InstanceRef): void {
  const [argument] = call.arguments;
  const count = pixelCount(analysis, strip) ?? 0;
  const index = argument && wrongPixel(analysis, argument, count);
  if (argument && index !== undefined && count > 0) {
    const pixels = count === 1 ? "only pixel is 0" : `pixels are 0..${count - 1}`;
    const message = `this strip has no pixel ${index}; its ${pixels}`;
    analysis.reporter.error(argument, "NUMBER_RANGE", message);
  }
}

function checkRatio(
  analysis: Analysis,
  call: CallExpression,
  { index, name, min, max }: ArgumentRange,
): void {
  const node = call.arguments[index];
  const value = numberAt(analysis, node);
  if (node === undefined || value === undefined) {
    return;
  }
  if (value < min - ROUNDING || value > max + ROUNDING) {
    const message = `\`${name}\` must be in ${min}..${max}; ${value} acts like ${value < min ? min : max}`;
    analysis.reporter.error(node, "NUMBER_RANGE", message);
  }
}

function checkCodePoints(analysis: Analysis, call: CallExpression): void {
  for (const arg of call.arguments) {
    const value = numberAt(analysis, arg);
    if (value !== undefined && !isValidCodePoint(value)) {
      analysis.reporter.error(
        arg,
        "NUMBER_RANGE",
        "`String.fromCodePoint` code point must be an integer in 0..0x10FFFF",
      );
    }
  }
}

function checkMethod(analysis: Analysis, call: CallExpression, { owner, name }: MemberRef): void {
  if (owner.kind !== "instance") {
    return;
  }
  if (owner.className === "NeoPixel" && PIXEL_METHODS.has(name)) {
    checkPixel(analysis, call, owner);
  }
  for (const range of RATIOS[`${owner.className}.${name}`] ?? []) {
    checkRatio(analysis, call, range);
  }
}

function checkGlobalMethod(
  analysis: Analysis,
  call: CallExpression,
  { owner, name }: MemberRef,
): void {
  if (owner.kind === "global" && owner.name === "String" && name === "fromCodePoint") {
    checkCodePoints(analysis, call);
  }
}

function checkCall(analysis: Analysis, call: CallExpression): void {
  const callee = resolveRef(analysis, call.expression);
  if (callee?.kind === "member") {
    checkGlobalMethod(analysis, call, callee);
    checkMethod(analysis, call, callee);
  }
}

/** Reports constants that a driver would ignore or clamp, and divisors that are 0. */
export function checkConstants(analysis: Analysis): void {
  const nodes = projectNodes(analysis);
  checkDivisions(analysis, nodes);
  for (const call of nodes.filter(isCallExpression)) {
    checkCall(analysis, call);
  }
}
