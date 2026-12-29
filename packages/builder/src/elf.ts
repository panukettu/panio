import type { McuArch } from "#boards";

import type { Bytes, Elf32, LoadedSection, MemoryChunk, SectionSize } from "./types.ts";

const ELF_MAGIC = 0x46_4c_45_7f;
const PT_LOAD = 1;
const SHT_SYMTAB = 2;
const SHT_NOBITS = 8;
const SHF_WRITE = 1;
const SHF_ALLOC = 2;
const decoder = new TextDecoder();
export const STRING_SECTION = /\.str1\.\d+$/u;

const EM_ARM = 40;
export const EM_AVR = 83;
export const EM_XTENSA = 94;
const EM_RISCV = 243;

type Range = readonly [first: number, end: number];

// ESP-IDF SOC_DRAM and SOC_IRAM bounds. The S3 IRAM window is inside classic ESP32 IROM.
const LX6_SRAM: readonly Range[] = [
  [0x3f_fa_e0_00, 0x40_00_00_00],
  [0x40_08_00_00, 0x40_0a_a0_00],
];
const LX7_SRAM: readonly Range[] = [
  [0x3f_c8_80_00, 0x3f_d0_00_00],
  [0x40_37_00_00, 0x40_3e_00_00],
];

const SRAM_RANGES: Readonly<Record<number, readonly Range[]>> = {
  // avr-gcc places the data space at 0x800000 and EEPROM at 0x810000
  [EM_AVR]: [[0x80_00_00, 0x81_00_00]],
  [EM_ARM]: [[0x20_00_00_00, 0x21_00_00_00]],
  [EM_RISCV]: [[0x3f_c0_00_00, 0x42_00_00_00]],
  [EM_XTENSA]: [...LX6_SRAM, ...LX7_SRAM],
};

/** Linker scripts use these to reserve address space that holds no data. */
const RESERVATION = /dummy|^\.heap$|_end$|heap_start|^\.stack/u;

interface SectionHeader {
  readonly name: string;
  readonly type: number;
  readonly flags: number;
  readonly address: number;
  readonly offset: number;
  readonly bytes: number;
  readonly link: number;
}

function viewOf(bytes: Bytes): DataView<ArrayBuffer> {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function readName(file: Bytes, start: number): string {
  return decoder.decode(file.subarray(start, file.indexOf(0, start)));
}

function readSections(file: Bytes, view: DataView): SectionHeader[] {
  const table = view.getUint32(32, true);
  const entrySize = view.getUint16(46, true);
  const names = view.getUint32(table + view.getUint16(50, true) * entrySize + 16, true);
  return Array.from(
    { length: view.getUint16(48, true) },
    (_, index) => table + index * entrySize,
  ).map((at) => ({
    name: readName(file, names + view.getUint32(at, true)),
    type: view.getUint32(at + 4, true),
    flags: view.getUint32(at + 8, true),
    address: view.getUint32(at + 12, true),
    offset: view.getUint32(at + 16, true),
    bytes: view.getUint32(at + 20, true),
    link: view.getUint32(at + 24, true),
  }));
}

export interface ElfSymbol {
  readonly isFunction: boolean;
  readonly name: string;
  readonly address: number;
  readonly bytes: number;
  readonly section: string;
}

export function stringSections(file: Bytes): LoadedSection[] {
  const headers = readSections(file, viewOf(file));
  return loadedSections(
    file,
    headers.filter(({ name }) => STRING_SECTION.test(name)),
  );
}

/** ARM function pointers have the Thumb bit set. */
function symbolAddress(view: DataView, at: number, machine: number): number {
  const value = view.getUint32(at + 4, true);
  const isFunction = (view.getUint8(at + 12) & 15) === 2;
  return machine === EM_ARM && isFunction ? value - (value % 2) : value;
}

function symbolTable(sections: readonly SectionHeader[]) {
  const table = sections.find(({ type }) => type === SHT_SYMTAB);
  const names = table && sections[table.link]?.offset;
  return table && names !== undefined ? { ...table, names } : undefined;
}

/** Pop the largest symbol at the lowest address first, including local symbols. */
export function readSymbols(file: Bytes, machine: number): ElfSymbol[] {
  const view = viewOf(file);
  const sections = readSections(file, view);
  const table = symbolTable(sections);
  if (!table) {
    return [];
  }
  const symbols: ElfSymbol[] = [];
  for (let at = table.offset; at < table.offset + table.bytes; at += 16) {
    const section = sections[view.getUint16(at + 14, true)];
    const bytes = view.getUint32(at + 8, true);
    if (bytes && section && section.flags & SHF_ALLOC) {
      symbols.push({
        name: readName(file, table.names + view.getUint32(at, true)),
        isFunction: (view.getUint8(at + 12) & 15) === 2,
        address: symbolAddress(view, at, machine),
        bytes,
        section: section.name,
      });
    }
  }
  return symbols.toSorted((a, b) => b.address - a.address || a.bytes - b.bytes);
}

function sramRanges(machine: number, arch?: McuArch): readonly Range[] | undefined {
  if (arch === "xtensa-lx6") {
    return LX6_SRAM;
  }
  if (arch === "xtensa-lx7") {
    return LX7_SRAM;
  }
  return SRAM_RANGES[machine];
}

function isSram(machine: number, arch: McuArch | undefined, header: SectionHeader): boolean {
  const { address, flags, type, name } = header;
  // When reading an ELF without a target, use ESP-IDF's mapped section names.
  if (machine === EM_XTENSA && arch === undefined && name.startsWith(".flash.")) {
    return false;
  }
  const ranges = sramRanges(machine, arch);
  if (ranges === undefined) {
    return type === SHT_NOBITS || (flags & SHF_WRITE) !== 0;
  }
  return ranges.some(([first, end]) => address >= first && address < end);
}

function measure(
  headers: readonly SectionHeader[],
  machine: number,
  arch?: McuArch,
): SectionSize[] {
  return headers
    .map((header) => ({
      name: header.name,
      address: header.address,
      bytes: header.bytes,
      inFlash: header.type !== SHT_NOBITS,
      inSram: isSram(machine, arch, header),
    }))
    .filter(({ name, inFlash }) => inFlash || !RESERVATION.test(name));
}

function loadedSections(file: Bytes, headers: readonly SectionHeader[]): LoadedSection[] {
  return headers
    .filter(({ type }) => type !== SHT_NOBITS)
    .map(({ name, address, offset, bytes }) => ({
      name,
      address,
      data: file.subarray(offset, offset + bytes),
    }));
}

/** `p_paddr` is the load address: where the bytes live in flash, not where the program sees them. */
function readSegments(file: Bytes, view: DataView): MemoryChunk[] {
  const table = view.getUint32(28, true);
  const entrySize = view.getUint16(42, true);
  const count = view.getUint16(44, true);
  return Array.from({ length: count }, (_, index) => table + index * entrySize)
    .filter((at) => view.getUint32(at, true) === PT_LOAD && view.getUint32(at + 16, true) > 0)
    .map((at) => {
      const offset = view.getUint32(at + 4, true);
      return {
        address: view.getUint32(at + 12, true),
        data: file.subarray(offset, offset + view.getUint32(at + 16, true)),
      };
    });
}

function totalBytes(sections: readonly SectionSize[]): number {
  let total = 0;
  for (const { bytes } of sections) {
    total += bytes;
  }
  return total;
}

export function parseElf32(file: Bytes, arch?: McuArch): Elf32 {
  const view = viewOf(file);
  const is32BitLittleEndian = file[4] === 1 && file[5] === 1;
  if (file.byteLength < 52 || view.getUint32(0, true) !== ELF_MAGIC || !is32BitLittleEndian) {
    throw new Error("not a 32-bit little-endian ELF file");
  }
  const machine = view.getUint16(18, true);
  const headers = readSections(file, view).filter(
    ({ flags, bytes }) => (flags & SHF_ALLOC) !== 0 && bytes > 0,
  );
  const sections = measure(headers, machine, arch);
  return {
    machine,
    entry: view.getUint32(24, true),
    segments: readSegments(file, view),
    loaded: loadedSections(file, headers),
    sections,
    flashBytes: totalBytes(sections.filter(({ inFlash }) => inFlash)),
    sramBytes: totalBytes(sections.filter(({ inSram }) => inSram)),
  };
}
