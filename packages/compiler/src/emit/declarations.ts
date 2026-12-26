import { U16, U8, declare, defineStruct, spell } from "../ctypes.ts";
import { receivedType } from "../lower/channels.ts";
import type { CType, ChannelInstance, Codegen, Field, StaticObject, StructType } from "../types.ts";
import { indent } from "./format.ts";

const WAITER: StructType = {
  kind: "struct",
  role: "record",
  name: "panio_waiter_t",
  fields: [
    { name: "rt", type: { kind: "pointer", declaration: "panio_rt_t *$" } },
    { name: "parked", type: U8 },
  ],
};

const CHANNEL_CORE: StructType = {
  kind: "struct",
  role: "record",
  name: "panio_channel_t",
  fields: [
    { name: "head", type: U16 },
    { name: "tail", type: U16 },
    { name: "sender", type: WAITER },
    { name: "receiver", type: WAITER },
  ],
};

/* ---- Channels ---- */

/** Mirrors the struct that `PANIO_CHANNEL_DECL` declares. */
export function channelObject({ cName, element, capacity }: ChannelInstance): StaticObject {
  const fields: Field[] = [
    { name: "core", type: CHANNEL_CORE },
    { name: "slots", type: { kind: "array", element, length: capacity } },
  ];
  return {
    name: cName,
    category: "channels",
    type: { kind: "struct", role: "record", name: `${cName}_t`, fields },
    label: `${cName.replace(/^ch_/u, "")} (Channel of ${capacity})`,
  };
}

function declareTake(codegen: Codegen, channel: ChannelInstance): readonly string[] {
  const { cName } = channel;
  const type = spell(receivedType(codegen, channel));
  return indent([
    `static inline ${type} ${cName}_take(${cName}_t *ch) {`,
    `${type} received = {0};`,
    `received.some = ${cName}_try_recv(ch, NULL, &received.value);`,
    "return received;",
    "}",
  ]);
}

export function declareChannels(codegen: Codegen, used: ReadonlySet<string>): readonly string[] {
  return [...codegen.channels.values()].flatMap((channel) => {
    const { cName, element, capacity } = channel;
    const take = used.has(`${cName}_take`) ? declareTake(codegen, channel) : [];
    return [`PANIO_CHANNEL_DECL(${cName}, ${spell(element)}, ${capacity});`, ...take, ""];
  });
}

/* ---- Structs ---- */

function collect(type: CType, found: Map<string, StructType>): void {
  if (type.kind === "array") {
    collect(type.element, found);
  }
  if (type.kind === "pointer" && type.target !== undefined) {
    collect(type.target, found);
  }
  if (type.kind !== "struct" && type.kind !== "union") {
    return;
  }
  for (const field of type.fields) {
    collect(field.type, found);
  }
  if (type.kind === "struct") {
    found.set(type.name, type);
  }
}

/** Definitions of the given types and everything they contain, innermost first. */
export function structsIn(types: readonly CType[]): ReadonlyMap<string, StructType> {
  const found = new Map<string, StructType>();
  for (const type of types) {
    collect(type, found);
  }
  return found;
}

export function defineStructs(structs: Iterable<StructType>): readonly string[] {
  return [...structs]
    .filter(({ isExternal }) => isExternal !== true)
    .flatMap((type) => [...indent(defineStruct(type))]);
}

/** `const` comes last for pointers, which are what the table itself holds. */
function declareTable(type: CType, name: string): string {
  const declared = declare(type, name);
  return declared.includes("*")
    ? `static ${declared.replace("*", "*const ")} PANIO_PROGMEM`
    : `static const ${declared} PANIO_PROGMEM`;
}

export function defineObject(object: StaticObject): string {
  const { type, name, initializer, isInFlash, isAligned } = object;
  const aligned = isAligned === true ? "_Alignas(max_align_t) " : "";
  const declared =
    isInFlash === true ? declareTable(type, name) : `${aligned}static ${declare(type, name)}`;
  return `${declared}${initializer === undefined ? "" : ` = ${initializer}`};`;
}
