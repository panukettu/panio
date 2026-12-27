import type { Node } from "typescript/ast";

import { unwrap } from "../ast.ts";
import {
  TAG,
  cIdentifier,
  isOptional,
  optionalPlace,
  sizedType,
  typeName,
  U16,
  isFlagged,
  isScalar,
  isSlice,
  isString,
} from "../ctypes.ts";
import type {
  CType,
  Codegen,
  Expr,
  FunctionScope,
  StructType,
  Tag,
  TypeFact,
  UnionShape,
  Variant,
} from "../types.ts";
import {
  borrowedText,
  coerce,
  fail,
  floatLiteral,
  group,
  intLiteral,
  symbolName,
  temporary,
  use,
  zeroOf,
} from "./values.ts";

/** The code of every field, by its name in the source. */
export type FieldCodes = ReadonlyMap<string, string>;

/* ---- Variants ---- */

export function tagCode(codegen: Codegen, tag: Tag): string {
  switch (typeof tag) {
    case "string": {
      return symbolName(codegen, tag);
    }
    case "boolean": {
      return String(tag);
    }
    default: {
      return Number.isInteger(tag) ? intLiteral(tag, "i32") : floatLiteral(tag);
    }
  }
}

/** Whether the union at `place` is the given variant now. */
export function variantTest(codegen: Codegen, place: string, { tags }: Variant): string {
  const tests = tags.map((tag) => `${place}.${TAG} == ${tagCode(codegen, tag)}`);
  return `(${tests.join(" || ")})`;
}

/** The records that a value with the given type can be. */
export function recordsOf(type: StructType): readonly StructType[] {
  return type.union?.variants.map(({ record }) => record) ?? [type];
}

/** The variants that TypeScript considers possible where the value is used. */
function possibleVariants(
  { variants }: UnionShape,
  fact: TypeFact | undefined,
): readonly Variant[] {
  const type = isOptional(fact) ? optionalPlace(fact) : fact;
  const names = new Set(type?.kind === "struct" ? recordsOf(type).map(({ name }) => name) : []);
  const possible = variants.filter(({ record }) => names.has(record.name));
  return possible.length === 0 ? variants : possible;
}

/* ---- Fields ---- */

const PLACE = /^(?:f->)?[\w.]+$/u;

/** Something that can be read more than once, and the code that has to run before that. */
interface Repeatable {
  readonly place: string;
  readonly setup?: string;
}

function repeatable(scope: FunctionScope, { code, type }: Expr): Repeatable {
  if (PLACE.test(code)) {
    return { place: code };
  }
  const place = temporary(scope, "variant", type);
  return { place, setup: `${place} = ${code}` };
}

function afterSetup({ setup }: Repeatable, code: string): string {
  return setup === undefined ? code : `(${setup}, ${code})`;
}

/** Where a variant keeps a field, if it has that field. */
function variantField(
  union: StructType,
  { payload }: Variant,
  place: string,
  name: string,
): Expr | undefined {
  const isTag = name === union.union?.tag;
  const own = payload?.type.fields.find((field) => field.name === name);
  if (payload !== undefined && own !== undefined && !isTag) {
    return { code: `${place}.as.${payload.name}.${name}`, type: own.type };
  }
  const shared = union.fields.filter((field) => RESERVED.has(field.name) === isTag);
  const common = shared.find((field) => field.name === (isTag ? TAG : name));
  return common && { code: `${place}.${common.name}`, type: common.type };
}

/** A record that a value can be, by the names of its fields. */
export interface HeldRecord {
  /** C condition for being that one, if there are others. */
  readonly test?: string;
  readonly fields: ReadonlyMap<string, Expr>;
}

/** Every record that the value at `place` can be; only the fields of the one it is can be read. */
export function heldRecords(
  codegen: Codegen,
  type: StructType,
  place: string,
): readonly HeldRecord[] {
  if (type.union === undefined) {
    const fields = type.fields.map(
      ({ name, type: held }) => [name, { code: `${place}.${name}`, type: held }] as const,
    );
    return [{ fields: new Map(fields) }];
  }
  return type.union.variants.map((variant) => {
    const fields = variant.record.fields.flatMap(({ name }) => {
      const field = variantField(type, variant, place, name);
      return field === undefined ? [] : [[name, field] as const];
    });
    return { test: variantTest(codegen, place, variant), fields: new Map(fields) };
  });
}

/** The parts of a union that belong to its layout, and not to the source. */
const RESERVED: ReadonlySet<string> = new Set([TAG, "as"]);

/** Chooses between places by the tag; the result is a place too. */
function choosePlace(
  codegen: Codegen,
  union: Repeatable,
  [first, ...others]: readonly (readonly [Variant, string])[],
): string {
  const [variant, code] = first ?? [];
  if (variant === undefined || code === undefined) {
    return "NULL";
  }
  const test = variantTest(codegen, union.place, variant);
  return others.length === 0
    ? `&${code}`
    : `(${test} ? &${code} : ${choosePlace(codegen, union, others)})`;
}

function unionField(
  scope: FunctionScope,
  owner: Expr,
  union: StructType,
  name: string,
  fact: TypeFact | undefined,
  node: Node,
): Expr | undefined {
  const variants = union.union === undefined ? [] : possibleVariants(union.union, fact);
  const direct = new Map(
    variants.flatMap((variant) => {
      const field = variantField(union, variant, group(owner.code), name);
      return field === undefined ? [] : [[field.code, field] as const];
    }),
  );
  const [field] = direct.values();
  if (field === undefined || direct.size === 1) {
    return field;
  }
  if ([...direct.values()].some((other) => typeName(other.type) !== typeName(field.type))) {
    const tag = union.union?.tag ?? TAG;
    const message = `\`${name}\` has different types across variants. Narrow \`${node.getText()}.${tag}\` first`;
    return fail(scope, node, message);
  }
  const source = repeatable(scope, owner);
  const places = variants.flatMap((variant) => {
    const place = variantField(union, variant, source.place, name);
    return place === undefined ? [] : [[variant, place.code] as const];
  });
  return {
    code: afterSetup(source, `(*${choosePlace(scope.codegen, source, places)})`),
    type: field.type,
  };
}

function textLength(codegen: Codegen, { type, code, constant }: Expr): Expr | undefined {
  if (typeof constant === "string") {
    return { code: String(constant.length), type: U16, constant: constant.length };
  }
  if (isFlagged(type)) {
    return { code: `${code}.length`, type: U16 };
  }
  if (isSlice(type)) {
    return { code: `${use(codegen, "panio_slice_length")}(${code})`, type: U16 };
  }
  if (!isScalar(type, "string")) {
    return undefined;
  }
  const length = isFlagged(codegen.analysis.project.facts.text)
    ? `${borrowedText(codegen, code)}.length`
    : `${use(codegen, "panio_text_length")}(${code})`;
  return { code: length, type: U16 };
}

/** Reads a field, which code that never runs can expect in a value that does not have it. */
export function fieldOf(
  scope: FunctionScope,
  owner: Expr,
  property: string,
  node: Node,
): Expr | undefined {
  const { type } = owner;
  const name = cIdentifier(property);
  if (type.kind !== "struct") {
    return name === "length" ? textLength(scope.codegen, owner) : undefined;
  }
  const fact = scope.codegen.analysis.project.facts.ofNode.get(unwrap(node));
  if (type.union !== undefined) {
    return unionField(scope, owner, type, name, fact, node);
  }
  const field = type.fields.find((entry) => entry.name === name);
  if (field !== undefined) {
    return { code: `${owner.code}.${name}`, type: field.type };
  }
  const missing = (fact?.kind === "struct" ? recordsOf(fact) : [])
    .flatMap(({ fields }) => fields)
    .find((entry) => entry.name === name);
  return missing && { code: zeroOf(scope.codegen, missing.type), type: missing.type };
}

/* ---- Values ---- */

/** Everything between the braces of a struct literal. */
export function fieldList(type: StructType, codes: FieldCodes, variant?: Variant): string {
  const assign = (name: string, source: string): string => `.${name} = ${codes.get(source) ?? "0"}`;
  if (type.union === undefined || variant === undefined) {
    return type.fields.map(({ name }) => assign(name, name)).join(", ");
  }
  const { tag } = type.union;
  const common = type.fields.filter(({ name }) => !RESERVED.has(name));
  const { payload } = variant;
  const own = payload?.type.fields.map(({ name }) => assign(name, name)) ?? [];
  return [
    assign(TAG, tag),
    ...common.map(({ name }) => assign(name, name)),
    ...(payload === undefined ? [] : [`.as = {.${payload.name} = {${own.join(", ")}}}`]),
  ].join(", ");
}

/** The code of all fields of a value that is a certain record. */
export function fieldCodes(type: StructType, record: StructType, place: string): FieldCodes {
  const variant = type.union?.variants.find((entry) => entry.record.name === record.name);
  return new Map(
    record.fields.map(({ name }) => {
      const field = variant && variantField(type, variant, place, name);
      return [name, field?.code ?? `${place}.${name}`];
    }),
  );
}

function convertRecord(
  source: StructType,
  target: StructType,
  record: StructType,
  place: string,
): string {
  const variant = target.union?.variants.find((entry) => entry.record.name === record.name);
  return `(${target.name}){${fieldList(target, fieldCodes(source, record, place), variant)}}`;
}

/** Whether a driver returned the value, with strings of its own that it uses again later. */
function isDriverResult(type: CType, target: CType): boolean {
  if (type.kind !== "struct" || target.kind !== "struct") {
    return isString(type) && isString(target) && typeName(type) !== typeName(target);
  }
  return target.fields.some(({ name, type: kept }) => {
    const field = type.fields.find((entry) => entry.name === name);
    return field !== undefined && isDriverResult(field.type, kept);
  });
}

/** Copies what a driver returned, which stays in the frame, into a value that can be kept. */
function keepResult(
  scope: FunctionScope,
  node: Node,
  { code, type }: Expr & { readonly type: StructType },
  target: StructType,
): string {
  const codes = new Map(
    target.fields.map((field) => {
      const { name } = field;
      const own = type.fields.find((entry) => entry.name === name) ?? field;
      return [name, coerce(scope, node, { code: `${code}.${name}`, type: own.type }, field.type)];
    }),
  );
  return `(${target.name}){${fieldList(target, codes)}}`;
}

/** Whether TypeScript expects the target here, which only code that never runs does. */
function isUnreachable({ codegen }: FunctionScope, node: Node, target: StructType): boolean {
  const fact = codegen.analysis.project.facts.ofNode.get(unwrap(node));
  const type = fact && sizedType(fact);
  return type?.kind === "struct" && type.name === target.name;
}

/** Converts the value at `place` as the record that it is now. */
function convertVariants(
  { codegen }: FunctionScope,
  place: string,
  [source, target]: readonly [StructType, StructType],
  records: readonly StructType[],
): string {
  const [last, ...others] = records.toReversed();
  let code = last === undefined ? "" : convertRecord(source, target, last, place);
  for (const record of others) {
    const variant = source.union?.variants.find((entry) => entry.record.name === record.name);
    const test = variant ? variantTest(codegen, place, variant) : "true";
    code = `(${test} ? ${convertRecord(source, target, record, place)} : ${code})`;
  }
  return code;
}

/** Converts between a union and its variants, or between unions that share variants. */
export function convertStruct(
  scope: FunctionScope,
  node: Node,
  value: Expr,
  target: CType,
): string | undefined {
  const { type } = value;
  if (type.kind !== "struct" || target.kind !== "struct" || type.name === target.name) {
    return undefined;
  }
  if (isDriverResult(type, target)) {
    return keepResult(scope, node, { ...value, type }, target);
  }
  const accepted = new Set(recordsOf(target).map(({ name }) => name));
  const shared = recordsOf(type).filter(({ name }) => accepted.has(name));
  if (shared.length === 0) {
    return isUnreachable(scope, node, target) ? zeroOf(scope.codegen, target) : undefined;
  }
  const source = repeatable(scope, value);
  return afterSetup(source, convertVariants(scope, source.place, [type, target], shared));
}
