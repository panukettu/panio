import type { BinaryExpression, Node } from "tsrs/ast";

import { isPure } from "../analysis/constants.ts";
import { unwrap } from "../ast.ts";
import {
  BOOL,
  TAG,
  UNION_RESERVED,
  cIdentifier,
  isMaybe,
  isOptional,
  keyOf,
  optionalOf,
  optionalPlace,
  sizedType,
  typeName,
  U16,
  isFlagged,
  isScalar,
  isSlice,
  isString,
  valueType,
} from "../ctypes.ts";
import type {
  CType,
  Codegen,
  Expr,
  Field,
  FunctionScope,
  OptionalExpr,
  StructType,
  Tag,
  TypeFact,
  UnionShape,
  Variant,
} from "../types.ts";
import {
  INVALID,
  borrowedText,
  coerce,
  emptyOptional,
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

function tagTypeOf(type: StructType): CType | undefined {
  return type.fields.find(({ name }) => name === TAG)?.type;
}

export function tagCode(codegen: Codegen, tag: Tag, type?: CType): string {
  switch (typeof tag) {
    case "string": {
      return symbolName(codegen, tag);
    }
    case "boolean": {
      return String(tag);
    }
    default: {
      if (type !== undefined && isScalar(type, "u8")) {
        return `UINT8_C(${tag})`;
      }
      if (type !== undefined && isScalar(type, "u16")) {
        return `UINT16_C(${tag})`;
      }
      return Number.isInteger(tag) ? intLiteral(tag, "i32") : floatLiteral(tag);
    }
  }
}

/** Whether the union at `place` is the given variant now. */
export function variantTest(
  codegen: Codegen,
  type: StructType,
  place: string,
  { tags }: Variant,
): string {
  const tagType = tagTypeOf(type);
  const tests = tags.map((tag) => `${place}.${TAG} == ${tagCode(codegen, tag, tagType)}`);
  return `(${tests.join(" || ")})`;
}

/** Whether `keys` matches all required fields of a record and includes no unknown keys. */
export function hasKeysOf({ fields }: StructType, keys: ReadonlySet<string>): boolean {
  const allowed = new Set(fields.map(keyOf));
  return (
    [...keys].every((key) => allowed.has(key)) &&
    fields.every((field) => keys.has(keyOf(field)) || isOptional(field.type))
  );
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
  const isTag = union.union?.tag !== undefined && name === union.union.tag;
  const own = payload?.type.fields.find((field) => field.name === name);
  if (payload !== undefined && own !== undefined && !isTag) {
    return { code: `${place}.as.${payload.name}.${name}`, type: own.type };
  }
  const shared = union.fields.filter((field) => UNION_RESERVED.has(field.name) === isTag);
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
    return { test: variantTest(codegen, type, place, variant), fields: new Map(fields) };
  });
}

/** Chooses between places by the tag; the result is a place too. */
function choosePlace(
  codegen: Codegen,
  type: StructType,
  union: Repeatable,
  [first, ...others]: readonly (readonly [Variant, string])[],
): string {
  const [variant, code] = first ?? [];
  if (variant === undefined || code === undefined) {
    return "NULL";
  }
  const test = variantTest(codegen, type, union.place, variant);
  return others.length === 0
    ? `&${code}`
    : `(${test} ? &${code} : ${choosePlace(codegen, type, union, others)})`;
}

function narrowAdvice({ union }: StructType, node: Node): string {
  const tag = union?.tag;
  return tag === undefined
    ? `Narrow \`${node.getText()}\` with \`in\` first`
    : `Narrow \`${node.getText()}.${tag}\` first`;
}

interface FieldAccess {
  readonly name: string;
  readonly ownerNode: Node;
  readonly accessNode: Node;
}

interface VariantField {
  readonly variant: Variant;
  readonly field: Expr;
}

function innerType(type: CType): CType {
  return isOptional(type) ? optionalPlace(type) : type;
}

function variantEntries(
  union: StructType,
  variants: readonly Variant[],
  place: string,
  name: string,
): readonly VariantField[] {
  return variants.flatMap((variant) => {
    const field = variantField(union, variant, place, name);
    return field === undefined ? [] : [{ variant, field }];
  });
}

function needsOptionalUnionField(
  variants: readonly Variant[],
  entries: readonly VariantField[],
): boolean {
  if (entries.length === 0) {
    return false;
  }
  if (entries.length < variants.length) {
    return true;
  }
  const places = new Set(entries.map(({ field }) => field.code));
  return places.size > 1 && entries.some(({ field }) => isOptional(field.type));
}

export function isPartialOptionalField(
  owner: StructType,
  property: string,
  accessFact: TypeFact | undefined,
): boolean {
  if (owner.union === undefined) {
    return false;
  }
  const name = cIdentifier(property);
  const { variants } = owner.union;
  const present = variantEntries(owner, variants, "", name);
  if (!needsOptionalUnionField(variants, present)) {
    return false;
  }
  return isMaybe(accessFact) || present.some(({ field }) => isOptional(field.type));
}

function optionalFieldTest(
  codegen: Codegen,
  union: StructType,
  place: string,
  entries: readonly VariantField[],
): string {
  const tests = entries.map(({ variant, field }) => {
    const test = variantTest(codegen, union, place, variant);
    return isOptional(field.type) ? `(${test} && ${field.code}.some)` : test;
  });
  return tests.length === 1 ? (tests[0] ?? "false") : `(${tests.join(" || ")})`;
}

function optionalFieldValue(
  codegen: Codegen,
  union: StructType,
  source: Repeatable,
  entries: readonly VariantField[],
): string {
  const places = entries.map(
    ({ variant, field }) =>
      [variant, isOptional(field.type) ? `${field.code}.value` : field.code] as const,
  );
  return places.length === 1
    ? (places[0]?.[1] ?? "0")
    : `(*${choosePlace(codegen, union, source, places)})`;
}

function commonInnerType(entries: readonly VariantField[]): CType | undefined {
  const [first] = entries;
  const inner = first && innerType(first.field.type);
  const matches = entries.every(
    ({ field }) => inner !== undefined && typeName(innerType(field.type)) === typeName(inner),
  );
  return matches ? inner : undefined;
}

function lowerOptionalUnionField(
  scope: FunctionScope,
  owner: Expr,
  union: StructType,
  variants: readonly Variant[],
  name: string,
  inner: CType,
): OptionalExpr {
  const source = repeatable(scope, owner);
  const entries = variantEntries(union, variants, source.place, name);
  const match = optionalFieldTest(scope.codegen, union, source.place, entries);
  const code = optionalFieldValue(scope.codegen, union, source, entries);
  return { isPresent: afterSetup(source, match), value: { code, type: valueType(inner) } };
}

function absentUnionField(
  codegen: Codegen,
  union: StructType,
  variants: readonly Variant[],
  name: string,
): OptionalExpr | undefined {
  const all = variantEntries(union, variants, "", name);
  const inner = all.length > 0 ? commonInnerType(all) : undefined;
  return (
    inner && { isPresent: "false", value: { code: zeroOf(codegen, inner), type: valueType(inner) } }
  );
}

export function optionalUnionField(
  scope: FunctionScope,
  owner: Expr,
  property: string,
  ownerNode: Node,
  accessNode: Node,
): OptionalExpr | undefined {
  const { type } = owner;
  if (owner === INVALID || type.kind !== "struct" || type.union === undefined) {
    return undefined;
  }
  const name = cIdentifier(property);
  const variants = possibleVariants(
    type.union,
    scope.codegen.analysis.project.facts.ofNode.get(unwrap(ownerNode)),
  );
  const probed = variantEntries(type, variants, "", name);
  if (probed.length === 0) {
    return absentUnionField(scope.codegen, type, type.union.variants, name);
  }
  if (!needsOptionalUnionField(variants, probed)) {
    return undefined;
  }
  const inner = commonInnerType(probed);
  return inner === undefined
    ? {
        value: failUnionField(
          scope,
          type,
          { name, ownerNode, accessNode },
          "has different types across variants",
        ),
      }
    : lowerOptionalUnionField(scope, owner, type, variants, name, inner);
}

export function materializeOptional(codegen: Codegen, { isPresent, value }: OptionalExpr): Expr {
  if (value === INVALID) {
    return INVALID;
  }
  const type = optionalOf(codegen.analysis.project.structs, value.type);
  const some = `(${type.name}){.some = true, .value = ${value.code}}`;
  return {
    code:
      isPresent === undefined ? some : `(${isPresent} ? ${some} : ${emptyOptional(codegen, type)})`,
    type,
  };
}

function chooseVariantField(
  scope: FunctionScope,
  owner: Expr,
  union: StructType,
  variants: readonly Variant[],
  name: string,
  type: CType,
): Expr {
  const source = repeatable(scope, owner);
  const places = variantEntries(union, variants, source.place, name).map(
    ({ variant, field }) => [variant, field.code] as const,
  );
  return {
    code: afterSetup(source, `(*${choosePlace(scope.codegen, union, source, places)})`),
    type,
  };
}

function failUnionField(
  scope: FunctionScope,
  union: StructType,
  { name, ownerNode, accessNode }: FieldAccess,
  reason: string,
): Expr {
  return fail(scope, accessNode, `\`${name}\` ${reason}. ${narrowAdvice(union, ownerNode)}`);
}

function unionField(
  scope: FunctionScope,
  owner: Expr,
  union: StructType,
  shape: UnionShape,
  access: FieldAccess,
): Expr | undefined {
  const { name, ownerNode } = access;
  const ownerFact = scope.codegen.analysis.project.facts.ofNode.get(unwrap(ownerNode));
  const variants = possibleVariants(shape, ownerFact);
  const entries = variantEntries(union, variants, group(owner.code), name);
  const direct = new Map(entries.map(({ field }) => [field.code, field] as const));
  const [field] = direct.values();
  if (field === undefined || direct.size === 1) {
    return field;
  }
  return [...direct.values()].some((other) => typeName(other.type) !== typeName(field.type))
    ? failUnionField(scope, union, access, "has different types across variants")
    : chooseVariantField(scope, owner, union, variants, name, field.type);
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
  if (isScalar(type, "symbol")) {
    return {
      code: `${use(codegen, "panio_text_length")}(${use(codegen, "panio_symbol_name")}(${code}))`,
      type: U16,
    };
  }
  if (!isScalar(type, "string")) {
    return undefined;
  }
  const length = isFlagged(codegen.analysis.project.facts.text)
    ? `${borrowedText(codegen, code)}.length`
    : `${use(codegen, "panio_text_length")}(${code})`;
  return { code: length, type: U16 };
}

function missingField({ codegen }: FunctionScope, ownerNode: Node, name: string): Expr | undefined {
  const fact = codegen.analysis.project.facts.ofNode.get(unwrap(ownerNode));
  const missing = (fact?.kind === "struct" ? recordsOf(fact) : [])
    .flatMap(({ fields }) => fields)
    .find((entry) => entry.name === name);
  return missing && { code: zeroOf(codegen, missing.type), type: missing.type };
}

/** Reads a field, which code that never runs can expect in a value that does not have it. */
export function fieldOf(
  scope: FunctionScope,
  owner: Expr,
  property: string,
  ownerNode: Node,
  accessNode: Node = ownerNode,
): Expr | undefined {
  const { type } = owner;
  const name = cIdentifier(property);
  if (type.kind !== "struct") {
    return name === "length" ? textLength(scope.codegen, owner) : undefined;
  }
  if (type.union !== undefined) {
    return unionField(scope, owner, type, type.union, { name, ownerNode, accessNode });
  }
  const field = type.fields.find((entry) => entry.name === name);
  return field === undefined
    ? missingField(scope, ownerNode, name)
    : { code: `${owner.code}.${name}`, type: field.type };
}

/* ---- Values ---- */

function assignField(codes: FieldCodes, name: string, source = name): string {
  return `.${name} = ${codes.get(source) ?? "0"}`;
}

/** Everything between the braces of a struct literal. */
export function fieldList(
  codegen: Codegen,
  type: StructType,
  codes: FieldCodes,
  variant?: Variant,
): string {
  if (type.union === undefined || variant === undefined) {
    return type.fields.map(({ name }) => assignField(codes, name)).join(", ");
  }
  const { tag } = type.union;
  const tagAssign =
    tag === undefined
      ? `.${TAG} = ${tagCode(codegen, variant.tags[0] ?? 0, tagTypeOf(type))}`
      : assignField(codes, TAG, tag);
  const common = type.fields.filter(({ name }) => !UNION_RESERVED.has(name));
  const { payload } = variant;
  const own = payload?.type.fields.map(({ name }) => assignField(codes, name)) ?? [];
  return [
    tagAssign,
    ...common.map(({ name }) => assignField(codes, name)),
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
  codegen: Codegen,
  source: StructType,
  target: StructType,
  record: StructType,
  place: string,
): string {
  const variant = target.union?.variants.find((entry) => entry.record.name === record.name);
  return `(${target.name}){${fieldList(codegen, target, fieldCodes(source, record, place), variant)}}`;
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
  return `(${target.name}){${fieldList(scope.codegen, target, codes)}}`;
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
  let code = last === undefined ? "" : convertRecord(codegen, source, target, last, place);
  for (const record of others) {
    const variant = source.union?.variants.find((entry) => entry.record.name === record.name);
    const test = variant ? variantTest(codegen, source, place, variant) : "true";
    code = `(${test} ? ${convertRecord(codegen, source, target, record, place)} : ${code})`;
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

/* ---- `in` checks ---- */

export const IN_RHS_ERROR = "`in` only checks keys of plain structs, unions, and `Result`";

function fieldByKey({ fields }: StructType, key: string): Field | undefined {
  return fields.find((field) => keyOf(field) === key);
}

function optionalKeyError(scope: FunctionScope, node: Node, key: string): Expr {
  const message = `\`in\` cannot check optional property \`${key}\`; compare it to \`undefined\` instead`;
  return fail(scope, node, message);
}

function constantIn(scope: FunctionScope, rightNode: Node, right: Expr, value: boolean): Expr {
  if (PLACE.test(right.code) && isPure(scope.codegen.analysis, rightNode)) {
    return { code: String(value), type: BOOL, constant: value };
  }
  return { code: `((void)${group(right.code)}, ${value})`, type: BOOL };
}

function resultIn(scope: FunctionScope, rightNode: Node, right: Expr, key: string): Expr {
  if (key === "ok") {
    return constantIn(scope, rightNode, right, true);
  }
  if (key === "value") {
    return { code: `${group(right.code)}.ok`, type: BOOL };
  }
  if (key === "error") {
    return { code: `!${group(right.code)}.ok`, type: BOOL };
  }
  return constantIn(scope, rightNode, right, false);
}

function recordIn(
  scope: FunctionScope,
  node: BinaryExpression,
  right: Expr,
  type: StructType,
  key: string,
): Expr {
  const field = fieldByKey(type, key);
  if (field !== undefined && isOptional(field.type)) {
    return optionalKeyError(scope, node, key);
  }
  return constantIn(scope, node.right, right, field !== undefined);
}

function variantMatches(
  scope: FunctionScope,
  type: StructType,
  right: Expr,
  matching: readonly Variant[],
): Expr {
  const source = repeatable(scope, right);
  const tests = matching.map((variant) => variantTest(scope.codegen, type, source.place, variant));
  const test = tests.length === 1 ? (tests[0] ?? "false") : `(${tests.join(" || ")})`;
  return { code: afterSetup(source, test), type: BOOL };
}

function unionIn(
  scope: FunctionScope,
  node: BinaryExpression,
  right: Expr,
  type: StructType,
  key: string,
): Expr {
  if (type.union === undefined) {
    return INVALID;
  }
  const fact = scope.codegen.analysis.project.facts.ofNode.get(node.right);
  const possible = possibleVariants(type.union, fact);
  if (possible.some(({ record }) => isOptional(fieldByKey(record, key)?.type))) {
    return optionalKeyError(scope, node, key);
  }
  const matching = possible.filter(({ record }) => fieldByKey(record, key) !== undefined);
  if (matching.length === 0 || matching.length === possible.length) {
    return constantIn(scope, node.right, right, matching.length > 0);
  }
  return variantMatches(scope, type, right, matching);
}

export function lowerInStruct(
  scope: FunctionScope,
  node: BinaryExpression,
  key: string,
  right: Expr,
): Expr {
  if (right === INVALID) {
    return INVALID;
  }
  const { type } = right;
  if (type.kind !== "struct") {
    return fail(scope, node, IN_RHS_ERROR);
  }
  switch (type.role) {
    case "result": {
      return resultIn(scope, node.right, right, key);
    }
    case "union": {
      return unionIn(scope, node, right, type, key);
    }
    case "record": {
      return recordIn(scope, node, right, type, key);
    }
    default: {
      return fail(scope, node, IN_RHS_ERROR);
    }
  }
}
