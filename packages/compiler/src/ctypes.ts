import type { HalFamily } from "@0xp/panio/hal";

import type {
  Abi,
  Analysis,
  CType,
  Field,
  IntName,
  Layout,
  PointerType,
  ScalarName,
  ScalarType,
  SizedIntName,
  StructRegistry,
  StructType,
  TypeFact,
  VoidType,
  UnionShape,
  Variant,
} from "./types.ts";

export const VOID: VoidType = { kind: "void" };

function scalar(name: ScalarName): ScalarType {
  return { kind: "scalar", name };
}

export const BOOL = scalar("bool");
export const U8 = scalar("u8");
export const I8 = scalar("i8");
export const U16 = scalar("u16");
export const U32 = scalar("u32");
export const WRAPPED_U32: ScalarType = { ...U32, mayWrap: true };
export const I16 = scalar("i16");
export const I32 = scalar("i32");
export const POSITIVE_I32: ScalarType = { ...I32, isPositive: true };
export const I33 = scalar("i33");
export const I64 = scalar("i64");
export const F32 = scalar("f32");
export const DURATION = scalar("duration");
export const SYMBOL = scalar("symbol");
export const STRING = scalar("string");
export const TEXT = scalar("text");
export const VIEW = scalar("view");
export const SLICE = scalar("slice");
export const SIZE = scalar("size");
export const CHAR = scalar("char");
export const ERROR = scalar("error");
export const WIFI_ERROR = scalar("wifi_error");
export const BLE_ERROR = scalar("ble_error");
export const TCP_ERROR = scalar("tcp_error");
export const UDP_ERROR = scalar("udp_error");
export const SD_ERROR = scalar("sd_error");

const SCALAR_NAMES: Readonly<Record<ScalarName, string>> = {
  bool: "bool",
  u8: "uint8_t",
  i8: "int8_t",
  u16: "uint16_t",
  i16: "int16_t",
  u32: "uint32_t",
  i32: "int32_t",
  i33: "int64_t",
  i64: "int64_t",
  f32: "float",
  duration: "uint32_t",
  symbol: "uint8_t",
  string: "const char *",
  text: "panio_string_t",
  view: "panio_string_t",
  slice: "panio_http_slice_t",
  size: "size_t",
  char: "char",
  error: "panio_err_t",
  wifi_error: "panio_wifi_err_t",
  ble_error: "panio_ble_err_t",
  tcp_error: "panio_tcp_err_t",
  udp_error: "panio_udp_err_t",
  sd_error: "panio_sd_fs_err_t",
};

const INT_RANGES: Readonly<Record<IntName, readonly [min: number, max: number]>> = {
  u8: [0, 0xff],
  i8: [-0x80, 0x7f],
  u16: [0, 0xff_ff],
  i16: [-0x80_00, 0x7f_ff],
  u32: [0, 0xff_ff_ff_ff],
  i32: [-0x80_00_00_00, 0x7f_ff_ff_ff],
  i33: [-0xff_ff_ff_ff, 0xff_ff_ff_ff],
  i64: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
};

/** GCC defaults per target. AVR has no alignment; bare-metal ARM uses the shortest enum. */
const ABIS: Readonly<Record<HalFamily, Abi>> = {
  avr: { pointerBytes: 2, sizeBytes: 2, errorBytes: 2, maxAlign: 1 },
  rp2: { pointerBytes: 4, sizeBytes: 4, errorBytes: 1, maxAlign: 8 },
  esp32: { pointerBytes: 4, sizeBytes: 4, errorBytes: 4, maxAlign: 8 },
};

const C_KEYWORDS = new Set(
  `auto bool break case char const continue default do double else enum extern false float for goto
  if inline int long register restrict return short signed sizeof static struct switch true typedef
  union unsigned void volatile while`.split(/\s+/),
);

/** Headers define macros such as `NULL` and, on AVR, one for every register. */
const MACRO_NAME = /^[A-Z][A-Z\d_]*$/u;

function isInt(name: string): name is IntName {
  return Object.hasOwn(INT_RANGES, name);
}

/** Whether the source can name this integer type. */
export function isIntName(name: string): name is SizedIntName {
  return isInt(name) && name !== "i33" && name !== "i64";
}

/** The type without anything that belongs to one place. */
export function bare(type: CType): CType {
  const element = headerElement(type);
  if (element !== undefined) {
    return arrayPointer(bare(element));
  }
  return type.kind === "scalar" ? scalar(type.name) : type;
}

/** The type of what is read from a place of the given type. */
export function valueType(type: CType): CType {
  if (type.kind !== "scalar" || type.log === undefined) {
    return type;
  }
  const { log: _, ...value } = type;
  return value;
}

export function intRange(name: IntName): readonly [min: number, max: number] {
  return INT_RANGES[name];
}

export function intOf(type: CType): IntName | undefined {
  return type.kind === "scalar" && isInt(type.name) ? type.name : undefined;
}

export function isScalar(type: TypeFact, name: ScalarName): boolean {
  return type.kind === "scalar" && type.name === name;
}

/** Whether a string is a `panio_string_t`, which knows where its characters are. */
export function isFlagged(type: TypeFact): boolean {
  return isScalar(type, "text") || isScalar(type, "view");
}

/** Whether a value is any string, and not one of a few that the program knows. */
export function isString(type: TypeFact): boolean {
  return isScalar(type, "string") || isSlice(type) || isFlagged(type);
}

export function isSlice(type: TypeFact): boolean {
  return isScalar(type, "slice");
}

export function isOptional(type: TypeFact | undefined): type is StructType {
  return type?.kind === "struct" && type.role === "optional";
}

/** Whether TypeScript says that a value can be `undefined`. */
export function isMaybe(fact: TypeFact | undefined): boolean {
  return fact?.kind === "maybeNumber" || fact?.kind === "maybeArray" || isOptional(fact);
}

/** The place inside an optional that holds the value. */
export function optionalPlace({ fields }: StructType): CType {
  return fields.find(({ name }) => name === "value")?.type ?? VOID;
}

export function isNumeric(type: CType): boolean {
  return intOf(type) !== undefined || isScalar(type, "f32");
}

export function abiOf(hal: HalFamily): Abi {
  return ABIS[hal];
}

/** A valid C identifier for a TypeScript name. */
export function cIdentifier(name: string): string {
  const safe = name.replaceAll(/\W/gu, (char) => `_${(char.codePointAt(0) ?? 0).toString(16)}`);
  const valid = safe === "" || /^\d/u.test(safe) ? `_${safe}` : safe;
  return C_KEYWORDS.has(valid) || MACRO_NAME.test(valid) ? `${valid}_` : valid;
}

/** The field of a struct for a property of the source. */
export function fieldFor(property: string, type: CType): Field {
  const name = cIdentifier(property);
  return { name, ...(name !== property && { sourceName: property }), type };
}

/** The key of a field in the source and in JSON. */
export function keyOf({ name, sourceName = name }: Field): string {
  return sourceName;
}

export function claimName(taken: Set<string>, base: string): string {
  let candidate = base;
  for (let index = 2; taken.has(candidate); index += 1) {
    candidate = `${base}_${index}`;
  }
  taken.add(candidate);
  return candidate;
}

/** Declares `name` with `type`, e.g. `uint8_t rows[8]`. */
export function declare(type: CType, name: string): string {
  switch (type.kind) {
    case "scalar": {
      const cName = SCALAR_NAMES[type.name];
      return cName.endsWith("*") ? `${cName}${name}` : `${cName} ${name}`;
    }
    case "pointer": {
      return type.declaration.replace("$", name);
    }
    case "array": {
      return declare(type.element, `${name}[${type.length}]`);
    }
    case "struct": {
      return `${type.name} ${name}`;
    }
    case "union": {
      return `union { ${type.fields.map(declareField).join(" ")} } ${name}`;
    }
    default: {
      return `void ${name}`;
    }
  }
}

export function declareField({ type, name, shared }: Field): string {
  if (shared === true && isScalar(type, "string")) {
    return `${declare(type, `PANIO_SHARED ${name}`)};`;
  }
  return `${shared === true ? "PANIO_SHARED " : ""}${declare(type, name)};`;
}

/** The type without a declared name, for casts and return types. */
export function spell(type: CType): string {
  return declare(type, "").trim();
}

export function defineStruct(type: StructType): readonly string[] {
  return ["typedef struct {", ...type.fields.map(declareField), `} ${type.name};`, ""];
}

/* ---- sizeof ---- */

/** Strings that are structs in C. */
type TextStruct = "text" | "view" | "slice";

function alignUp(offset: number, align: number): number {
  return Math.ceil(offset / align) * align;
}

function scalarBytes(name: Exclude<ScalarName, TextStruct>, abi: Abi): number {
  const sizes: Readonly<Record<typeof name, number>> = {
    bool: 1,
    char: 1,
    u8: 1,
    i8: 1,
    symbol: 1,
    u16: 2,
    i16: 2,
    u32: 4,
    i32: 4,
    i33: 8,
    i64: 8,
    f32: 4,
    duration: 4,
    string: abi.pointerBytes,
    size: abi.sizeBytes,
    error: abi.errorBytes,
    wifi_error: abi.errorBytes,
    ble_error: abi.errorBytes,
    tcp_error: abi.errorBytes,
    udp_error: abi.errorBytes,
    sd_error: abi.errorBytes,
  };
  return sizes[name];
}

function plainLayout(size: number, abi: Abi): Layout {
  return { size, align: Math.min(size, abi.maxAlign) };
}

function structLayout(fields: readonly Field[], abi: Abi): Layout {
  let offset = 0;
  let align = 1;
  for (const { type } of fields) {
    const field = layoutOf(type, abi);
    offset = alignUp(offset, field.align) + field.size;
    align = Math.max(align, field.align);
  }
  return { size: alignUp(offset, align), align };
}

function unionLayout(fields: readonly Field[], abi: Abi): Layout {
  const members = fields.map(({ type }) => layoutOf(type, abi));
  const align = Math.max(1, ...members.map((member) => member.align));
  return { size: alignUp(Math.max(0, ...members.map(({ size }) => size)), align), align };
}

/** `panio_string_t` */
export const TEXT_FIELDS: readonly Field[] = [
  { name: "chars", type: STRING },
  { name: "length", type: U16 },
  { name: "flags", type: U8 },
];

/** `panio_http_slice_t` */
const SLICE_FIELDS: readonly Field[] = [
  { name: "ptr", type: STRING },
  { name: "len", type: U16 },
];

function fixedLayout(name: ScalarName, abi: Abi): Layout {
  switch (name) {
    case "text":
    case "view": {
      return structLayout(TEXT_FIELDS, abi);
    }
    case "slice": {
      return structLayout(SLICE_FIELDS, abi);
    }
    default: {
      return plainLayout(scalarBytes(name, abi), abi);
    }
  }
}

export function layoutOf(type: CType, abi: Abi): Layout {
  switch (type.kind) {
    case "scalar": {
      return fixedLayout(type.name, abi);
    }
    case "pointer": {
      return plainLayout(abi.pointerBytes, abi);
    }
    case "array": {
      const element = layoutOf(type.element, abi);
      return { size: element.size * type.length, align: element.align };
    }
    case "struct": {
      return structLayout(type.fields, abi);
    }
    case "union": {
      return unionLayout(type.fields, abi);
    }
    default: {
      return { size: 0, align: 1 };
    }
  }
}

/** Orders fields so that a struct has no padding between them. */
export function byAlignment(hal: HalFamily, fields: readonly Field[]): readonly Field[] {
  const abi = abiOf(hal);
  return fields.toSorted((a, b) => layoutOf(b.type, abi).align - layoutOf(a.type, abi).align);
}

/* ---- Struct interning ---- */

function shapeOf(type: CType): string {
  return type.kind === "struct" ? type.name : spell(type);
}

/** Distinct types can share a C spelling, e.g. `u8` and `symbol`. */
export function typeName(type: CType): string {
  return type.kind === "scalar" ? type.name : shapeOf(type);
}

function uniqueName(registry: StructRegistry, name: string): string {
  const taken = new Set([...registry.values()].map((struct) => struct.name));
  let candidate = `panio_${name}_t`;
  for (let index = 2; taken.has(candidate); index += 1) {
    candidate = `panio_${name}${index}_t`;
  }
  return candidate;
}

function describeField({ name, sourceName, type }: Field): string {
  const key = sourceName === undefined ? "" : `(${JSON.stringify(sourceName)})`;
  return `${name}${key}=${typeName(type)}`;
}

function describeShape({ tag, variants }: UnionShape): string {
  const texts = variants.map(({ tags, record }) => `${JSON.stringify(tags)}=${record.name}`);
  return `${tag ?? ""}:${texts.toSorted().join(";")}`;
}

function intern(registry: StructRegistry, name: string, type: Omit<StructType, "kind" | "name">) {
  const { role, fields, union } = type;
  const sorted = fields
    .map((field): Field => ({ ...field, type: bare(field.type) }))
    .toSorted((a, b) => a.name.localeCompare(b.name));
  const shape = union ? describeShape(union) : sorted.map(describeField).join(";");
  const key = `${role}:${shape}`;
  const known = registry.get(key);
  if (known !== undefined) {
    return known;
  }
  const struct: StructType = {
    ...type,
    kind: "struct",
    name: uniqueName(registry, name),
    fields: sorted,
  };
  registry.set(key, struct);
  return struct;
}

export function internStruct(
  registry: StructRegistry,
  role: StructType["role"],
  name: string,
  fields: readonly Field[],
): StructType {
  return intern(registry, name, { role, fields });
}

/** The field of a union that tells which variant it holds. */
export const TAG = "tag";

/** Union struct fields reserved for its layout rather than user properties. */
export const UNION_RESERVED: ReadonlySet<string> = new Set([TAG, "as"]);

function hasSameField({ name, type, sourceName }: Field, { fields }: StructType): boolean {
  return fields.some(
    (field) =>
      field.name === name &&
      field.sourceName === sourceName &&
      typeName(field.type) === typeName(type),
  );
}

/** Fields that all variants have can be read without knowing which one it is. */
function commonFields(tag: string | undefined, records: readonly StructType[]): readonly Field[] {
  const [first, ...others] = records;
  const reserved = new Set([...UNION_RESERVED, ...(tag === undefined ? [] : [tag])]);
  return (
    first?.fields.filter(
      (field) => !reserved.has(field.name) && others.every((record) => hasSameField(field, record)),
    ) ?? []
  );
}

function withPayload(
  registry: StructRegistry,
  { tags, record }: Variant,
  shared: ReadonlySet<string>,
  names: Set<string>,
): Variant {
  const fields = record.fields.filter(({ name }) => !shared.has(name));
  if (fields.length === 0) {
    return { tags, record };
  }
  const type = internStruct(registry, "record", `${suffixOf(record)}_part`, fields);
  const name = claimName(names, cIdentifier(`is_${tags[0] ?? ""}`));
  return { tags, record, payload: { name, type } };
}

function tagFieldType({ tag, variants }: UnionShape, records: readonly StructType[]): CType {
  if (tag === undefined) {
    return variants.length > 256 ? U16 : U8;
  }
  const tags = records.map((record) => record.fields.find((field) => field.name === tag)?.type);
  return tags.find((field) => field && isScalar(field, "f32")) ?? tags[0] ?? SYMBOL;
}

/** A tagged union; C has no empty structs, so a variant without fields of its own has no member. */
export function unionOf(registry: StructRegistry, name: string, shape: UnionShape): StructType {
  const { tag } = shape;
  const records = shape.variants.map(({ record }) => record);
  const common = commonFields(tag, records);
  const shared = new Set([
    ...(tag === undefined ? [] : [tag]),
    ...common.map((field) => field.name),
  ]);
  const names = new Set<string>();
  const variants = shape.variants.map((variant) => withPayload(registry, variant, shared, names));
  const payloads = variants.flatMap(({ payload }) => payload ?? []);
  const type = tagFieldType(shape, records);
  const union: UnionShape = tag === undefined ? { variants } : { tag, variants };
  return intern(registry, name, {
    role: "union",
    union,
    fields: [
      { name: TAG, type },
      ...common,
      ...(payloads.length === 0
        ? []
        : [{ name: "as", type: { kind: "union", fields: payloads } } as const]),
    ],
  });
}

function suffixOf(type: CType): string {
  return shapeOf(type)
    .replaceAll(/\W+/gu, "_")
    .replace(/_+$/u, "")
    .replaceAll(/^panio_|_t$/gu, "");
}

export function resultOf(registry: StructRegistry, value: CType): StructType {
  const fields: Field[] = [
    { name: "ok", type: BOOL },
    { name: "error", type: SYMBOL },
  ];
  if (value.kind !== "void") {
    fields.push({ name: "value", type: value });
  }
  return internStruct(registry, "result", `result_${suffixOf(value)}`, fields);
}

export function optionalOf(registry: StructRegistry, value: CType): StructType {
  return internStruct(registry, "optional", `optional_${suffixOf(value)}`, [
    { name: "some", type: BOOL },
    { name: "value", type: value },
  ]);
}

/** The same optional type for a value of another type, which can belong to one place. */
export function optionalWith(registry: StructRegistry, value: CType): StructType {
  const type = optionalOf(registry, value);
  const fields = type.fields.map((field) =>
    field.name === "value" ? { ...field, type: value } : field,
  );
  return { ...type, fields };
}

/** The name of a type in the source, as far as it is known. */
export function describeType(type: CType): string {
  return type.kind === "scalar" ? type.name : suffixOf(type);
}

/* ---- Array headers ---- */

export function pointerTo(target: CType): PointerType {
  return { kind: "pointer", declaration: declare(target, "*$"), target };
}

/** What functions get instead of an array, always as a pointer. */
export function headerOf(element: CType): StructType {
  return {
    kind: "struct",
    role: "header",
    name: `panio_array_${describeType(element)}_t`,
    fields: [
      { name: "data", type: pointerTo(element) },
      { name: "length", type: U16 },
      { name: "capacity", type: U16 },
      { name: "flags", type: U8 },
      { name: "watch", type: U8 },
    ],
  };
}

/** An array as a value: what elements and fields that hold one keep. */
export function arrayPointer(element: CType): PointerType {
  return pointerTo(headerOf(element));
}

/** The header without elements that stands for a missing array. */
export function emptyArray(element: CType): string {
  return `panio_empty_arr_${describeType(element)}`;
}

/** The element type of a pointer to an array header. */
export function headerElement(type: CType): CType | undefined {
  const header = type.kind === "pointer" ? type.target : undefined;
  const data = header?.kind === "struct" && header.role === "header" ? header.fields[0] : undefined;
  return data?.type.kind === "pointer" ? data.type.target : undefined;
}

/** The type for another place, which records what is stored in it. */
export function withLog(type: CType): CType {
  const element = headerElement(type);
  if (element !== undefined) {
    return arrayPointer(withLog(element));
  }
  return type.kind === "scalar" ? { ...type, log: { values: [] } } : type;
}

/** Whether a value of the type can keep something on the heap, which counts its users. */
export function isManaged(type: CType): boolean {
  switch (type.kind) {
    case "pointer": {
      return headerElement(type) !== undefined;
    }
    case "struct":
    case "union": {
      return type.fields.some((field) => isManaged(field.type));
    }
    default: {
      return type.kind === "scalar" && type.name === "text";
    }
  }
}

/** Whether the program counts the users of what a value holds; without a heap, it borrows that. */
export function countsUsers({ heap }: Pick<Analysis, "heap">, type: CType): boolean {
  return heap !== undefined && isManaged(type);
}

const TYPED_ELEMENT_BYTES: Readonly<Partial<Record<ScalarName, number>>> = {
  i8: 1,
  u8: 1,
  i16: 2,
  u16: 2,
  i32: 4,
  u32: 4,
  f32: 4,
};

/** Element byte size for a typed array (or optional typed array); undefined for plain arrays. */
export function typedElementBytes(fact: TypeFact | undefined): number | undefined {
  const sequence = fact?.kind === "maybeArray" ? fact.array : fact;
  if (sequence?.kind !== "sequence" || sequence.isTyped !== true) {
    return undefined;
  }
  return sequence.element.kind === "scalar"
    ? TYPED_ELEMENT_BYTES[sequence.element.name]
    : undefined;
}

/** The C type of a fact; a plain `number` defaults to `i32`. */
export function sizedType(fact: TypeFact): CType | undefined {
  switch (fact.kind) {
    case "number": {
      return I32;
    }
    case "maybeNumber":
    case "maybeArray": {
      return fact.type;
    }
    case "sequence": {
      const element = sizedType(fact.element);
      return element && arrayPointer(element);
    }
    case "unsupported":
    case "channel": {
      return undefined;
    }
    default: {
      return fact;
    }
  }
}
