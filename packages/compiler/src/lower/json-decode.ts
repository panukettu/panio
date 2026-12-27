import type { Node } from "typescript/ast";

import {
  declare,
  describeType,
  headerElement,
  intOf,
  intRange,
  isManaged,
  isNumeric,
  isOptional,
  isScalar,
  isSlice,
  spell,
} from "../ctypes.ts";
import type {
  CType,
  Codegen,
  Expr,
  Field,
  FunctionScope,
  JsonArray,
  JsonField,
  JsonMember,
  JsonRecord,
  JsonScalar,
  JsonSchema,
  JsonUnion,
  ScalarType,
  StructType,
} from "../types.ts";
import { heapPlace } from "./items.ts";
import { dropValue, heapCall, moveValue, ownValue } from "./managed.ts";
import { type FieldCodes, fieldCodes, tagCode } from "./unions.ts";
import {
  INVALID,
  stringLiteral,
  symbolName,
  uniqueName,
  use,
  zeroOf,
  zeroVariant,
} from "./values.ts";

/** A schema that a function of its own reads. */
type JsonStructure = Exclude<JsonSchema, JsonScalar>;

const MISMATCH = "s->err = PANIO_JSON_TYPE_MISMATCH;";
const SKIP = "panio_json_skip_value(s);";
const INPUT = "panio_http_conn_t *conn, panio_json_scanner_t *s";

/* ---- Scalars ---- */

/** What the scanner has just unescaped into `chars` is exactly this text. */
function isText(chars: string, text: string): string {
  const { length } = new TextEncoder().encode(text);
  return `s->string_len == ${length} && memcmp(${chars}, ${stringLiteral(text)}, ${length}) == 0`;
}

/** Room for the longest of the texts and its NUL; a longer one is none of them. */
function roomFor(texts: readonly string[]): number {
  return Math.max(0, ...texts.map((text) => new TextEncoder().encode(text).length)) + 1;
}

function readLiteral(codegen: Codegen, texts: readonly string[], place: string): readonly string[] {
  const choices = texts.flatMap((text, index) => [
    `${index === 0 ? "" : "} else "}if (${isText("text", text)}) {`,
    `${place} = ${symbolName(codegen, text)};`,
  ]);
  return [
    "{",
    `char text[${roomFor(texts)}];`,
    `if (${use(codegen, "panio_http_json_literal")}(s, text, sizeof text)) {`,
    ...choices,
    "} else {",
    MISMATCH,
    "}",
    "}",
    "}",
  ];
}

/** Characters of a request last as long as it does; a heap keeps a copy. */
function readText(codegen: Codegen, type: ScalarType, place: string): readonly string[] {
  if (isSlice(type)) {
    return [`${place} = ${use(codegen, "panio_http_json_string")}(conn, s);`];
  }
  const copy = `${use(codegen, "panio_string_copy")}(chars, file, line)`;
  return [
    "{",
    `const char *chars = ${use(codegen, "panio_http_json_chars")}(conn, s);`,
    `if (chars != NULL) ${moveValue(codegen, place, type, copy)};`,
    "}",
  ];
}

const SMALL = new Set(["u8", "i8", "u16", "i16"]);

function readNumber(codegen: Codegen, type: ScalarType, place: string): string {
  const name = intOf(type);
  if (name === undefined || !SMALL.has(name)) {
    return `panio_json_${type.name}(s, &${place})`;
  }
  const [min, max] = intRange(name);
  const read = `${use(codegen, "panio_http_json_int")}(s, ${min}, ${max})`;
  return `${place} = (${spell(type)})${read}`;
}

function readScalar(
  codegen: Codegen,
  { type, values = [] }: JsonScalar,
  place: string,
): readonly string[] {
  if (isScalar(type, "symbol")) {
    return readLiteral(codegen, values.map(String), place);
  }
  if (!isNumeric(type) && !isScalar(type, "bool")) {
    return readText(codegen, type, place);
  }
  const read = readNumber(codegen, type, place);
  const others = values.map((value) => `${place} != ${tagCode(codegen, value)}`);
  return values.length === 0
    ? [`${read};`]
    : [`if (${[read, ...others].join(" && ")}) ${MISMATCH}`];
}

/* ---- Structures ---- */

function placeArguments(type: CType): string {
  return isManaged(type) ? ", file, line" : "";
}

function placeParameters(type: CType): string {
  return isManaged(type) ? ", const char *file, uint16_t line" : "";
}

/** A function that reads one kind of value. */
interface Reader {
  readonly key?: string;
  /** The type of the value, which can be a variant of what is at `out`. */
  readonly type: CType;
  readonly out?: CType;
  readonly body: readonly string[];
}

/** Adds a function that returns whether the value had all its fields. */
function addReader(codegen: Codegen, { type, out = type, body, ...reader }: Reader): string {
  const name = uniqueName(codegen, "panio_json_decode", describeType(type));
  const signature = `static bool ${name}(${INPUT}, ${declare(out, "*out")}${placeParameters(type)})`;
  codegen.json.set(reader.key ?? name, { name, signature, body: ["(void)conn;", ...body] });
  return name;
}

function structureBody(codegen: Codegen, schema: JsonStructure): readonly string[] {
  switch (schema.kind) {
    case "array": {
      return arrayBody(codegen, schema);
    }
    case "record": {
      return recordBody(codegen, schema);
    }
    default: {
      return unionBody(codegen, schema);
    }
  }
}

/** The function that reads values of a schema, which comes after those that it calls. */
function readerOf(codegen: Codegen, schema: JsonStructure): string {
  const key = `decode ${JSON.stringify(schema)}`;
  const known = codegen.json.get(key);
  return (
    known?.name ??
    addReader(codegen, { key, type: schema.type, body: structureBody(codegen, schema) })
  );
}

function readStructure(codegen: Codegen, schema: JsonStructure, place: string): string {
  return `${readerOf(codegen, schema)}(conn, s, &${place}${placeArguments(schema.type)})`;
}

/** Reads a value into a place that holds a value already, if only zeros. */
function readValue(codegen: Codegen, schema: JsonSchema, place: string): readonly string[] {
  return schema.kind === "scalar"
    ? readScalar(codegen, schema, place)
    : [
        `if (!${readStructure(codegen, schema, place)}) ${use(codegen, "panio_http_json_missing")}(s);`,
      ];
}

function arrayBody(codegen: Codegen, { type, element }: JsonArray): readonly string[] {
  const held = headerElement(type) ?? type;
  const slot = "(*out)->data[index]";
  return [
    `${heapCall(codegen, "renew", held, ["out", "file", "line"])};`,
    "if (!panio_json_array_begin(s)) return false;",
    "while (panio_json_array_next(s)) {",
    `const uint16_t index = ${heapCall(codegen, "extend", held, ["*out", "1", "file", "line"])};`,
    `memset(&${slot}, 0, sizeof ${slot});`,
    ...readValue(codegen, element, slot),
    "}",
    "return panio_json_array_end(s);",
  ];
}

/* ---- Objects ---- */

function keyOf({ name, sourceName = name }: Field): string {
  return sourceName;
}

/** Runs `choices` for each key that fits, and skips the values of all others. */
function objectLoop(fields: readonly JsonField[], choices: readonly string[]): readonly string[] {
  return [
    "if (!panio_json_object_begin(s)) return false;",
    "while (panio_json_object_next(s)) {",
    `char key[${roomFor(fields.map(({ field }) => keyOf(field)))}];`,
    "bool truncated = false;",
    "if (!panio_json_key_fit(s, key, sizeof key, &truncated)) return false;",
    "if (truncated) {",
    SKIP,
    ...choices,
    "} else {",
    SKIP,
    "}",
    "}",
  ];
}

function isRequired({ field }: JsonField): boolean {
  return !isOptional(field.type);
}

function readField(
  codegen: Codegen,
  { field, value }: JsonField,
  place: string,
): readonly string[] {
  if (!isOptional(field.type)) {
    return readValue(codegen, value, place);
  }
  return [`${place}.some = true;`, ...readValue(codegen, value, `${place}.value`)];
}

/** Reads the fields of an object, and returns whether all of those that it needs were there. */
function fieldLines(
  codegen: Codegen,
  fields: readonly JsonField[],
  places: FieldCodes,
): readonly string[] {
  const required = fields.filter(isRequired);
  const bits = required.length > 32 ? 64 : 32;
  const choices = fields.flatMap((entry) => {
    const bit = required.indexOf(entry);
    return [
      `} else if (${isText("key", keyOf(entry.field))}) {`,
      ...(bit === -1 ? [] : [`seen |= UINT${bits}_C(1) << ${bit};`]),
      ...readField(codegen, entry, places.get(entry.field.name) ?? ""),
    ];
  });
  const all = (1n << BigInt(required.length)) - 1n;
  return [
    `uint${bits}_t seen = 0;`,
    ...objectLoop(fields, choices),
    `return panio_json_object_end(s) && seen == UINT${bits}_C(${all});`,
  ];
}

function recordBody(codegen: Codegen, { type, fields }: JsonRecord): readonly string[] {
  return [
    `${moveValue(codegen, "*out", type, zeroOf(codegen, type))};`,
    ...fieldLines(codegen, fields, fieldCodes(type, type, "(*out)")),
  ];
}

/* ---- Unions ---- */

/** An empty value of the variant that the member is, with the tag that was read. */
function beginMember(
  codegen: Codegen,
  { type, tag }: JsonUnion,
  record: StructType,
): readonly string[] {
  const variant = type.union?.variants.find((entry) => entry.record.name === record.name);
  const zero = variant ? zeroVariant(codegen, type, variant) : zeroOf(codegen, type);
  return [
    `*out = ${zero};`,
    `${fieldCodes(type, record, "(*out)").get(tag.field.name) ?? ""} = tag;`,
  ];
}

/** Reads the object again, from its start, now that its tag is known. */
function readMember(codegen: Codegen, union: JsonUnion, { record }: JsonMember): readonly string[] {
  const { type, tag } = union;
  const begin = beginMember(codegen, union, record.type);
  const fields = record.fields.filter(({ field }) => field.name !== tag.field.name);
  if (fields.length === 0) {
    return [...begin, "return true;"];
  }
  const places = fieldCodes(type, record.type, "(*out)");
  const body = fieldLines(codegen, fields, places);
  const name = addReader(codegen, { type: record.type, out: type, body });
  return [...begin, "*s = start;", `return ${name}(conn, s, out${placeArguments(record.type)});`];
}

/** The tag can come after the fields that need it, so the first pass only looks for that. */
function unionBody(codegen: Codegen, union: JsonUnion): readonly string[] {
  const { type, tag, members } = union;
  const [last, ...others] = members.toReversed();
  const choices = [
    `} else if (${isText("key", keyOf(tag.field))}) {`,
    "found = true;",
    ...readValue(codegen, tag.value, "tag"),
  ];
  const branches = others.toReversed().flatMap((member) => {
    const tests = member.tags.map((value) => `tag == ${tagCode(codegen, value)}`);
    return [`if (${tests.join(" || ")}) {`, ...readMember(codegen, union, member), "}"];
  });
  return [
    `${moveValue(codegen, "*out", type, zeroOf(codegen, type))};`,
    "const panio_json_scanner_t start = *s;",
    `${declare(tag.field.type, "tag")} = 0;`,
    "bool found = false;",
    ...objectLoop([tag], choices),
    "if (!panio_json_object_end(s) || !found) return false;",
    ...branches,
    ...(last === undefined ? [] : readMember(codegen, union, last)),
  ];
}

/* ---- Requests ---- */

/** Reads the whole body; what it holds is given back if any part of it is wrong. */
function resultBody(codegen: Codegen, schema: JsonSchema, type: StructType): readonly string[] {
  const value = "result.value";
  const read =
    schema.kind === "scalar"
      ? readScalar(codegen, schema, value)
      : [`complete = ${readStructure(codegen, schema, value)};`];
  return [
    `${type.name} result = {0};`,
    "panio_json_scanner_t scanner = {.src = conn->req.body.ptr, .len = conn->req.body.len};",
    "panio_json_scanner_t *s = &scanner;",
    "bool complete = true;",
    ...read,
    "const panio_json_err_t err = panio_json_finish(s, complete);",
    "result.ok = err == PANIO_JSON_OK;",
    "if (result.ok) return result;",
    ...(isManaged(schema.type) ? [`${dropValue(codegen, value, schema.type)};`] : []),
    `result.error = ${use(codegen, "panio_http_json_error")}(err);`,
    "return result;",
  ];
}

function requestReader(codegen: Codegen, schema: JsonSchema, type: StructType): string {
  const key = `request ${JSON.stringify(schema)}`;
  const known = codegen.json.get(key);
  if (known !== undefined) {
    return known.name;
  }
  const body = resultBody(codegen, schema, type);
  const name = uniqueName(codegen, "panio_json_read", describeType(schema.type));
  const signature = `static ${type.name} ${name}(panio_http_conn_t *conn${placeParameters(type)})`;
  codegen.json.set(key, { name, signature, body });
  return name;
}

/** `req.json<T>()` */
export function decodeJson(scope: FunctionScope, node: Node): Expr {
  const { codegen } = scope;
  const { json, ofNode } = codegen.analysis.project.facts;
  const schema = json.get(node);
  const type = ofNode.get(node);
  if (schema === undefined || type?.kind !== "struct" || isOptional(type)) {
    return INVALID;
  }
  const place = isManaged(type) ? `, ${heapPlace(codegen, node)}` : "";
  return ownValue(scope, { code: `${requestReader(codegen, schema, type)}(conn${place})`, type });
}
