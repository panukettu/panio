import type { Node } from "typescript/ast";
import { type Symbol as TsSymbol, type Type, TypeFlags } from "typescript/async";

import {
  TAG,
  cIdentifier,
  headerElement,
  isNumeric,
  isOptional,
  isScalar,
  isString,
  optionalPlace,
  sizedType,
} from "./ctypes.ts";
import { type Conversion, convert, literalProperties, okType } from "./facts.ts";
import type {
  CType,
  Field,
  JsonField,
  JsonMember,
  JsonRecord,
  JsonSchema,
  JsonUnion,
  ScalarType,
  StructType,
  Tag,
} from "./types.ts";

type Literals = ReadonlyMap<string, readonly Tag[]>;

async function membersOf(type: Type): Promise<readonly Type[]> {
  const members = type.isUnionType() ? await type.getTypes() : [type];
  return members.filter(({ flags }) => (flags & TypeFlags.Undefined) === 0);
}

/** The values of a type that only has a few. */
function valuesOf(members: readonly Type[]): readonly Tag[] | undefined {
  const values = members
    .flatMap((member) => (member.isLiteralType() ? [member.value] : []))
    .filter((value) => typeof value !== "bigint");
  const isEveryBoolean = values.includes(true) && values.includes(false);
  return values.length < members.length || isEveryBoolean ? undefined : values;
}

function scalarSchema(type: ScalarType, members: readonly Type[]): JsonSchema | undefined {
  const values = valuesOf(members);
  const isPlain = isNumeric(type) || isScalar(type, "bool") || isString(type);
  return isPlain || values !== undefined
    ? { kind: "scalar", type, ...(values && { values }) }
    : undefined;
}

async function arraySchema(
  conversion: Conversion,
  array: Type | undefined,
  type: CType,
): Promise<JsonSchema | undefined> {
  const place = headerElement(type);
  const isList = array?.isTypeReference() === true && !array.isTupleType();
  const [item] = isList ? await conversion.checker.getTypeArguments(array) : [];
  const element = item && place && (await schemaOf(conversion, item, place));
  return element && { kind: "array", type, element };
}

async function fieldSchema(
  conversion: Conversion,
  property: TsSymbol,
  { fields }: StructType,
): Promise<JsonField | undefined> {
  const field = fields.find(({ name }) => name === cIdentifier(property.name));
  const type = await conversion.checker.getTypeOfSymbol(property);
  const value = field && (await schemaOf(conversion, type, field.type));
  return value && { field, value };
}

async function recordSchema(
  conversion: Conversion,
  object: Type,
  type: StructType,
): Promise<JsonRecord | undefined> {
  const properties = await object.getProperties();
  const fields = await Promise.all(
    properties.map(async (property) => fieldSchema(conversion, property, type)),
  );
  const known = fields.filter((field) => field !== undefined);
  return known.length < fields.length ? undefined : { kind: "record", type, fields: known };
}

/** A property that has other values in every one of the objects. */
function discriminant([first, ...others]: readonly Literals[]): string | undefined {
  return [...(first ?? [])].find(([tag, tags]) => {
    const all = [...tags, ...others.flatMap((literals) => literals.get(tag) ?? [])];
    return others.every((literals) => literals.has(tag)) && new Set(all).size === all.length;
  })?.[0];
}

async function memberSchema(
  conversion: Conversion,
  member: Type,
  tags: readonly Tag[],
): Promise<JsonMember | undefined> {
  const type = sizedType(await convert(conversion, member));
  const record = type?.kind === "struct" ? await recordSchema(conversion, member, type) : undefined;
  return record && { tags, record };
}

/** A union keeps the tag in a field of its own, which has room for the tags of all members. */
function tagType({ union, fields }: StructType, own: Field): CType {
  const common = union && fields.find(({ name }) => name === TAG);
  return (common ?? own).type;
}

/** The property that tells the members apart, which has the values of all of them. */
function tagField(
  name: string,
  members: readonly JsonMember[],
  struct: StructType,
): JsonField | undefined {
  const known = members.flatMap(({ record }) => record.fields);
  const own = known.find(({ field }) => field.name === name)?.field;
  const type = own && tagType(struct, own);
  return own && type?.kind === "scalar"
    ? {
        field: { ...own, type },
        value: { kind: "scalar", type, values: members.flatMap(({ tags }) => tags) },
      }
    : undefined;
}

async function unionSchema(
  conversion: Conversion,
  objects: readonly Type[],
  type: StructType,
): Promise<JsonUnion | undefined> {
  const literals = await Promise.all(
    objects.map(async (object) => literalProperties(conversion, object)),
  );
  const name = type.union === undefined ? discriminant(literals) : type.union.tag;
  if (name === undefined) {
    return undefined;
  }
  const members = await Promise.all(
    objects.map(async (object, index) =>
      memberSchema(conversion, object, literals[index]?.get(name) ?? []),
    ),
  );
  const known = members.filter((member) => member !== undefined);
  const tag = tagField(name, known, type);
  return tag && known.length === members.length
    ? { kind: "union", type, tag, members: known }
    : undefined;
}

async function objectSchema(
  conversion: Conversion,
  members: readonly Type[],
  type: StructType,
): Promise<JsonSchema | undefined> {
  const [object, ...others] = members;
  if (object === undefined || (type.role !== "record" && type.role !== "union")) {
    return undefined;
  }
  return others.length === 0
    ? recordSchema(conversion, object, type)
    : unionSchema(conversion, members, type);
}

/** What JSON has to look like for a place of the given C type. */
async function schemaOf(
  conversion: Conversion,
  type: Type,
  place: CType,
): Promise<JsonSchema | undefined> {
  const target = isOptional(place) ? optionalPlace(place) : place;
  const members = await membersOf(type);
  switch (target.kind) {
    case "scalar": {
      return scalarSchema(target, members);
    }
    case "pointer": {
      return arraySchema(conversion, members[0], target);
    }
    case "struct": {
      return objectSchema(conversion, members, target);
    }
    default: {
      return undefined;
    }
  }
}

async function resultSchema(conversion: Conversion, result: Type): Promise<JsonSchema | undefined> {
  const type = await okType(conversion, await membersOf(result));
  if (type === undefined) {
    return undefined;
  }
  const place = sizedType(await convert(conversion, type));
  return place === undefined || isOptional(place) ? undefined : schemaOf(conversion, type, place);
}

/** What the calls of `req.json` expect. */
export async function jsonSchemas(
  conversion: Conversion,
  calls: readonly Node[],
): Promise<ReadonlyMap<Node, JsonSchema | undefined>> {
  const types = await conversion.checker.getTypeAtLocation(calls);
  const schemas = await Promise.all(types.map(async (type) => resultSchema(conversion, type)));
  return new Map(calls.map((call, index) => [call, schemas[index]]));
}
