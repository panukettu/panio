import {
  type NewExpression,
  type Node,
  type ObjectLiteralExpression,
  isArrayLiteralExpression,
} from "tsrs/ast";

import { isString } from "../ctypes.ts";
import type { Analysis, PersistedField, ProgramModel, SaveDelay, StateField } from "../types.ts";
import { evaluate } from "./constants.ts";
import { reportDuration, wholeMs } from "./program.ts";
import { configValue, entryOf, recordProperty, resolveRef } from "./refs.ts";

/** The same as in `packages/std/src/persist.ts`. */
const DEFAULT_DEBOUNCE_MS = 2000;
const DEFAULT_LIMIT_MS = 600_000;

/** FNV-1a over UTF-8. Names and symbol numbers assigned during lowering can change each build. */
function idOf(text: string): number {
  let id = 0x81_1c_9d_c5;
  for (const byte of new TextEncoder().encode(text)) {
    id = Math.imul(id ^ byte, 0x01_00_01_93);
  }
  return id >>> 0;
}

/** Three header words, then one typed path and one value per field. */
export function recordBytes(count: number): number {
  return 12 + count * 8;
}

function checkSize(
  { project: { board }, reporter }: Analysis,
  node: Node | undefined,
  count: number,
): void {
  const capacity = board.mcu === "atmega4809" ? 128 : 512;
  const limit = board.hal === "avr" ? capacity : 4096;
  const bytes = recordBytes(count);
  if (node && bytes > limit) {
    const where = board.hal === "avr" ? "half the EEPROM" : "one flash sector";
    reporter.error(
      node,
      "LIMIT_EXCEEDED",
      `the persisted state needs ${bytes} B, but ${where} holds ${limit} B`,
    );
  }
}

/** The object in `persist: { keys, debounce, limit }`. */
function optionsOf(
  analysis: Analysis,
  program: NewExpression,
): ObjectLiteralExpression | undefined {
  const value = configValue(analysis, program, "persist");
  const ref = value && resolveRef(analysis, value);
  return ref?.kind === "record" ? ref.node : undefined;
}

function keyList(analysis: Analysis, program: NewExpression): readonly Node[] {
  const options = optionsOf(analysis, program);
  const spread = options?.properties.find((property) => entryOf(property) === undefined);
  if (spread) {
    analysis.reporter.error(spread, "PROGRAM_SHAPE", "write the options of `persist` one by one");
  }
  const value = options
    ? recordProperty(options, "keys", analysis)
    : configValue(analysis, program, "persist");
  if (!value) {
    return [];
  }
  const ref = resolveRef(analysis, value);
  if (ref?.kind !== "array" || !isArrayLiteralExpression(ref.node)) {
    analysis.reporter.error(
      value,
      "PROGRAM_SHAPE",
      "list the state keys in `persist` in an array literal",
    );
    return [];
  }
  return ref.node.elements;
}

function keysOf(analysis: Analysis, program: NewExpression): ReadonlyMap<string, Node> {
  const keys = new Map<string, Node>();
  for (const node of keyList(analysis, program)) {
    const key = evaluate(analysis, node);
    if (typeof key !== "string") {
      analysis.reporter.error(node, "NOT_CONSTANT", "a key in `persist` must be a constant string");
    } else if (keys.has(key)) {
      analysis.reporter.error(
        node,
        "STATE_TYPE",
        `\`${key}\` appears more than once in \`persist\``,
      );
    } else {
      keys.set(key, node);
    }
  }
  return keys;
}

function delayOf(
  analysis: Analysis,
  options: ObjectLiteralExpression | undefined,
  name: "debounce" | "limit",
): number | undefined {
  const node = options && recordProperty(options, name, analysis);
  if (node === undefined) {
    return undefined;
  }
  const value = evaluate(analysis, node);
  if (typeof value !== "object" || value.kind !== "duration") {
    const message = `the \`${name}\` of \`persist\` must be constant, such as \`sec(5)\``;
    analysis.reporter.error(node, "NOT_CONSTANT", message);
    return undefined;
  }
  return value.us <= 0 ? reportDuration(analysis, node) : wholeMs(analysis, node, value.us);
}

/** How long a save waits for the changes to stop, and how long they can put it off. */
export function saveDelay(analysis: Analysis, program: NewExpression): SaveDelay {
  const options = optionsOf(analysis, program);
  const debounceMs = delayOf(analysis, options, "debounce") ?? DEFAULT_DEBOUNCE_MS;
  const longestMs = Math.max(DEFAULT_LIMIT_MS, debounceMs);
  const limitMs = delayOf(analysis, options, "limit") ?? longestMs;
  if (limitMs < debounceMs) {
    const message = `the \`limit\` of \`persist\` is shorter than its \`debounce\` of ${debounceMs} ms`;
    analysis.reporter.error(
      (options && recordProperty(options, "limit", analysis)) ?? program,
      "DURATION_RANGE",
      message,
    );
  }
  return { debounceMs, limitMs };
}

function persistedField(
  { project, reporter }: Analysis,
  node: Node,
  field: StateField,
  ids: Set<number>,
): PersistedField | undefined {
  const texts = project.facts.stateStrings.get(field.name);
  if (field.kind === "array" || isString(field.type) || (field.type.name === "symbol" && !texts)) {
    const message = `\`state.${field.name}\` cannot be persisted. \`persist\` supports booleans, numbers and unions of string literals`;
    reporter.error(node, "STATE_TYPE", message);
    return undefined;
  }
  const id = idOf(`${field.type.name}:${field.name}`);
  const symbols = new Map(texts?.map((text) => [text, idOf(text)]));
  if (ids.has(id) || new Set(symbols.values()).size !== symbols.size) {
    reporter.error(
      node,
      "STATE_TYPE",
      `duplicate storage identifier for \`state.${field.name}\`, rename the field or a literal`,
    );
  }
  ids.add(id);
  return { field, id, symbols };
}

export function persistedFields(
  analysis: Analysis,
  program: NewExpression,
  state: ProgramModel["state"],
): ProgramModel["persist"] {
  const result = new Map<string, PersistedField>();
  const ids = new Set<number>();
  const keys = keysOf(analysis, program);
  for (const [key, node] of keys) {
    const fields = [...state.values()].filter((field) => field.root === key);
    if (!fields.length) {
      analysis.reporter.error(node, "STATE_TYPE", `no state field called \`${key}\``);
    }
    const entries = fields.flatMap((field) => persistedField(analysis, node, field, ids) ?? []);
    for (const entry of entries) {
      result.set(entry.field.name, entry);
    }
  }
  checkSize(analysis, [...keys.values()].at(-1), result.size);
  return result;
}
