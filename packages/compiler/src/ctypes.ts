import type { HalFamily } from "@0xp/panio/hal";

import type {
  Abi,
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
} from "./types.ts";

export const VOID: VoidType = { kind: "void" };

function scalar(name: ScalarName): ScalarType {
  return { kind: "scalar", name };
}

export const BOOL = scalar("bool");
export const U8 = scalar("u8");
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
export const SIZE = scalar("size");
export const CHAR = scalar("char");
export const ERROR = scalar("error");
export const WIFI_ERROR = scalar("wifi_error");
export const BLE_ERROR = scalar("ble_error");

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
  size: "size_t",
  char: "char",
  error: "panio_err_t",
  wifi_error: "panio_wifi_err_t",
  ble_error: "panio_ble_err_t",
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

export function isOptional(type: TypeFact | undefined): type is StructType {
  return type?.kind === "struct" && type.role === "optional";
}

/** Whether TypeScript says that a value can be `undefined`. */
export function isMaybe(fact: TypeFact | undefined): boolean {
  return fact?.kind === "maybeNumber" || isOptional(fact);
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
  return C_KEYWORDS.has(safe) || MACRO_NAME.test(safe) ? `${safe}_` : safe;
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
      return `${declare(type.element, name)}[${type.length}]`;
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

function alignUp(offset: number, align: number): number {
  return Math.ceil(offset / align) * align;
}

function scalarBytes(name: ScalarName, abi: Abi): number {
  const sizes: Readonly<Record<ScalarName, number>> = {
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

export function layoutOf(type: CType, abi: Abi): Layout {
  switch (type.kind) {
    case "scalar": {
      return plainLayout(scalarBytes(type.name, abi), abi);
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

export function internStruct(
  registry: StructRegistry,
  role: StructType["role"],
  name: string,
  fields: readonly Field[],
): StructType {
  const sorted = fields
    .map((field): Field => ({ ...field, type: bare(field.type) }))
    .toSorted((a, b) => a.name.localeCompare(b.name));
  const key = `${role}:${sorted.map((field) => `${field.name}=${typeName(field.type)}`).join(";")}`;
  const known = registry.get(key);
  if (known !== undefined) {
    return known;
  }
  const type: StructType = {
    kind: "struct",
    role,
    name: uniqueName(registry, name),
    fields: sorted,
  };
  registry.set(key, type);
  return type;
}

function suffixOf(type: CType): string {
  return shapeOf(type)
    .replaceAll(/\W+/gu, "_")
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
    role: "record",
    name: `panio_array_${describeType(element)}_t`,
    fields: [
      { name: "data", type: pointerTo(bare(element)) },
      { name: "length", type: U16 },
      { name: "capacity", type: U16 },
      { name: "flags", type: U8 },
      { name: "watch", type: U8 },
    ],
  };
}

/** The element type of a pointer to an array header. */
export function headerElement(type: CType): CType | undefined {
  const header = type.kind === "pointer" ? type.target : undefined;
  const data = header?.kind === "struct" ? header.fields[0]?.type : undefined;
  return data?.kind === "pointer" ? data.target : undefined;
}

/** The C type of a fact; a plain `number` defaults to `i32`. */
export function sizedType(fact: TypeFact): CType | undefined {
  switch (fact.kind) {
    case "number": {
      return I32;
    }
    case "maybeNumber": {
      return fact.type;
    }
    case "unsupported":
    case "channel":
    case "sequence": {
      return undefined;
    }
    default: {
      return fact;
    }
  }
}
