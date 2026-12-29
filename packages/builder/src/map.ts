import path from "node:path";

import type { BoardManifest } from "#boards";

import { type ElfSymbol, parseElf32, readSymbols } from "./elf.ts";
import { splitInline } from "./inline.ts";
import { idfLibrary } from "./plan-esp32.ts";
import { picoLibrary } from "./plan-rp2.ts";
import { splitStrings } from "./strings.ts";
import type { BuildFeatures, Bytes, FirmwareSize, SectionSize } from "./types.ts";

export type LinkOrigin =
  | "app"
  | "runtime"
  | "persist"
  | "sdk"
  | "radio"
  | "wifi"
  | "ble"
  | "lwip"
  | "libc"
  | "other";

export interface LinkPart {
  readonly origin: LinkOrigin;
  readonly text?: string | undefined;
  readonly symbol: string | undefined;
  readonly owner: string | undefined;
  readonly flashBytes: number;
  readonly sramBytes: number;
}

export interface LinkedFirmware extends Pick<FirmwareSize, "flashBytes" | "sramBytes"> {
  readonly flashLimit: number;
  readonly parts: readonly LinkPart[];
}

export interface MapInput {
  readonly name: string;
  readonly address: number;
  readonly bytes: number;
  readonly file: string;
  readonly member: string;
  readonly text?: string;
}

// GNU ld wraps long input section names onto a line of their own.
const ENTRY =
  /^(?<output>\.\S+)|^ (?<name>\.\S+|COMMON|\*fill\*)\s+(?<address>0x[\da-f]+)\s+(?<bytes>0x[\da-f]+)(?: +(?<from>.*))?$/gmu;

function objectFile(from: string) {
  const start = from.endsWith(")") ? from.lastIndexOf("(") : -1;
  return start < 0
    ? { file: from, member: "" }
    : { file: from.slice(0, start), member: from.slice(start + 1, -1) };
}

function inputsBySection(map: string, sections: readonly SectionSize[]) {
  const inputs = new Map(sections.map(({ name }) => [name, [] as MapInput[]]));
  let current: MapInput[] | undefined;
  const linked = map.slice(map.indexOf("Linker script and memory map"));
  for (const { groups } of linked.matchAll(ENTRY)) {
    const { output, name, address, bytes, from = "" } = groups ?? {};
    if (output) {
      current = inputs.get(output);
    } else if (current && name) {
      current.push({ name, address: Number(address), bytes: Number(bytes), ...objectFile(from) });
    }
  }
  return inputs;
}

function halOrigin(member: string): LinkOrigin {
  const source = member.replace(/^\d+-/u, "").replace(/\.o$/u, "");
  if (source.endsWith("_persist.c")) {
    return "persist";
  }
  return /^(?:panio|hal)_/u.test(source) ? "runtime" : picoLibrary(source);
}

function originOf({ file, member, name }: MapInput): LinkOrigin {
  const object = path.basename(file);
  if (name === ".vectors") {
    return "runtime";
  }
  if (object === "app.o") {
    return "app";
  }
  if (object.startsWith("libpanio_hal_")) {
    return halOrigin(member);
  }
  if (/^(?:lib(?:c|m|gcc|g|atmega\w+)(?:_nano)?\.a|crt.*\.o)$/u.test(object)) {
    return "libc";
  }
  return /^lib.*\.a$/u.test(object) ? idfLibrary(object.slice(3, -2)) : "other";
}

function appOwner(input?: MapInput, symbol?: string) {
  const key = symbol ?? input?.name.replace(/^\.(?:s?rodata|literal|text)\.(?:startup\.)?/u, "");
  return key?.split(/[.$]/u)[0];
}

function count(section: SectionSize, bytes: number, input?: MapInput, symbol?: string): LinkPart {
  const origin = input ? originOf(input) : "other";
  const owner = origin === "app" ? appOwner(input, symbol) : undefined;
  return {
    origin,
    symbol: input?.name === ".vectors" ? "Interrupt vectors" : symbol,
    text: input?.text,
    owner,
    flashBytes: section.inFlash ? bytes : 0,
    sramBytes: section.inSram ? bytes : 0,
  };
}

/** Relaxed inputs may share an address, especially merged strings. Keep the originals for lookup. */
function clip(section: SectionSize, inputs: MapInput[]) {
  const limit = section.address + section.bytes;
  const ordered = inputs.toSorted((a, b) => a.address - b.address);
  return ordered.map((input, i) => {
    const address = Math.max(input.address, section.address);
    const end = Math.min(ordered[i + 1]?.address ?? limit, input.address + input.bytes, limit);
    return { ...input, address, bytes: Math.max(0, end - address) };
  });
}

/** Consume symbols in address order. Aliases cover the same bytes. */
function inputParts(section: SectionSize, input: MapInput, symbols: ElfSymbol[]) {
  const pieces: LinkPart[] = [];
  let cursor = input.address;
  let unnamed = input.bytes;
  const end = cursor + input.bytes;
  while ((symbols.at(-1)?.address ?? Infinity) < end) {
    const symbol = symbols.pop();
    if (symbol && symbol.address >= cursor) {
      const bytes = Math.min(symbol.bytes, end - symbol.address);
      unnamed -= bytes;
      pieces.push(count(section, bytes, input, symbol.name));
      cursor = symbol.address + bytes;
    }
  }
  return unnamed > 0 ? [...pieces, count(section, unnamed, input)] : pieces;
}

function partition(section: SectionSize, ranges: MapInput[], symbols: ElfSymbol[]) {
  const pieces = ranges.flatMap((input) => inputParts(section, input, symbols));
  const gaps = section.bytes - ranges.reduce((sum, input) => sum + input.bytes, 0);
  if (gaps > 0) {
    pieces.push(count(section, gaps));
  }
  return pieces;
}

async function measure(file: Bytes, board: BoardManifest, map: string) {
  const { machine, sections, loaded, flashBytes, sramBytes } = parseElf32(file, board.arch);
  const symbols = Map.groupBy(readSymbols(file, machine), (symbol) => symbol.section);
  const used = sections.filter(({ inSram, inFlash }) => inSram || inFlash);
  const inputs = inputsBySection(map, used);
  const parts: LinkPart[] = [];
  for (const section of used) {
    const entries = clip(section, inputs.get(section.name) ?? []);
    const data = loaded.find(({ name }) => name === section.name);
    const ranges = data ? await splitStrings(entries, data) : entries;
    parts.push(...partition(section, ranges, symbols.get(section.name) ?? []));
  }
  return { flashBytes, sramBytes, parts };
}

export async function inspectFirmware(
  elfPath: string,
  compiler: string,
  board: BoardManifest,
  features: BuildFeatures = {},
  flashLimit = board.flashBytes,
): Promise<LinkedFirmware> {
  const linked = await measure(
    await Bun.file(elfPath).bytes(),
    board,
    await Bun.file(`${elfPath}.map`).text(),
  );
  const storageOnly = features.persist && !features.wifi && !features.ble;
  const parts = await splitInline(linked.parts, `${elfPath}.debug`, compiler);
  return {
    ...linked,
    flashLimit,
    parts: parts.map((part) => {
      if (part.origin === "persist") {
        return { ...part, symbol: "Persistence runtime" };
      }
      if (part.origin === "radio" && storageOnly) {
        return { ...part, origin: "persist", symbol: "NVS" };
      }
      const shared =
        (part.origin === "ble" && !features.ble) || (part.origin === "wifi" && !features.wifi);
      return shared ? { ...part, origin: "radio" } : part;
    }),
  };
}
