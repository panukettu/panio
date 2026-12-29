import { STRING_SECTION, stringSections } from "./elf.ts";
import type { MapInput } from "./map.ts";
import type { Bytes, LoadedSection } from "./types.ts";

const decoder = new TextDecoder();

/** GNU ar stores long member names in the // table, referenced as /offset. */
function memberName(key: string, names: string) {
  const offset = Number(key.slice(1));
  return key.startsWith("/")
    ? names.slice(offset, names.indexOf("/\n", offset))
    : key.replace(/\/$/u, "");
}

function archiveObjects(archive: Bytes) {
  const objects: [string, Bytes][] = [];
  let names = "";
  for (let at = 8; at + 60 <= archive.length;) {
    const header = decoder.decode(archive.subarray(at, at + 60));
    const key = header.slice(0, 16).trim();
    const length = Number(header.slice(48, 58));
    const bytes = archive.subarray(at + 60, at + 60 + length);
    if (key === "//") {
      names = decoder.decode(bytes);
    } else {
      objects.push([memberName(key, names), bytes]);
    }
    at += 60 + length + (length % 2);
  }
  return objects;
}

function literals(data: Bytes): string[] {
  return Buffer.from(data.buffer, data.byteOffset, data.length).toString("latin1").split("\0");
}

function collect(owners: Map<string, MapInput>, inputs: MapInput[], file: Bytes) {
  if (!inputs.length) {
    return;
  }
  const sections = new Map(stringSections(file).map(({ name, data }) => [name, data]));
  for (const input of inputs) {
    const data = sections.get(input.name);
    const stored = data ? literals(data).filter((text) => text && !owners.has(text)) : [];
    for (const text of stored) {
      owners.set(text, input);
    }
  }
}

async function objectsIn(file: string): Promise<[string, Bytes][]> {
  const bytes = await Bun.file(file).bytes();
  return file.endsWith(".a") ? archiveObjects(bytes) : [["", bytes]];
}

async function stringOwners(inputs: MapInput[]) {
  const owners = new Map<string, MapInput>();
  for (const [file, entries] of Map.groupBy(inputs, (entry) => entry.file)) {
    const byMember = Map.groupBy(entries, (entry) => entry.member);
    for (const [member, object] of await objectsIn(file)) {
      collect(owners, byMember.get(member) ?? [], object);
    }
  }
  return owners;
}

function splitPool(input: MapInput, owners: Map<string, MapInput>, section: LoadedSection) {
  const start = input.address - section.address;
  const data = section.data.subarray(start, start + input.bytes);
  const pool = Buffer.from(data).toString("latin1");
  return [...pool.matchAll(/(?<text>[^\0]+)\0+/gu)].flatMap((match) => {
    const owner = owners.get(match[1] ?? "");
    const address = input.address + match.index;
    const text = Buffer.from(match[1] ?? "", "latin1").toString();
    return owner ? [{ ...owner, address, text, bytes: match[0].length }] : [];
  });
}

/** ld puts a merged string pool on the first input. Duplicates and folded suffixes occupy no extra bytes. */
export async function splitStrings(
  inputs: MapInput[],
  section: LoadedSection,
): Promise<MapInput[]> {
  const strings = inputs.filter(({ name }) => STRING_SECTION.test(name));
  const owners = await stringOwners(strings);
  return inputs.flatMap((input) => {
    if (STRING_SECTION.test(input.name)) {
      return splitPool(input, owners, section);
    }
    if (input.name.startsWith(".progmem.data.__c.")) {
      const start = input.address - section.address;
      return [
        { ...input, text: decoder.decode(section.data.subarray(start, start + input.bytes - 1)) },
      ];
    }
    return [input];
  });
}
