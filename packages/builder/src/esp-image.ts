import { createHash } from "node:crypto";

import { getBoard } from "#boards";

import type {
  Bytes,
  Elf32,
  Esp32BoardId,
  EspImageOptions,
  LoadedSection,
  MemoryChunk,
  MergedImageInput,
} from "./types.ts";

const IMAGE_MAGIC = 0xe9;
const HEADER_BYTES = 24;
const SEGMENT_HEADER_BYTES = 8;
const CHECKSUM_SEED = 0xef;
const FLASH_MODE_DIO = 2;
const WP_PIN_DISABLED = 0xee;
const MAX_REVISION = 0xff_ff;
/** The flash cache maps 64 KB pages, so a segment's file offset must match its address modulo it. */
const MMU_PAGE = 0x1_00_00;
/** A mapped segment must not end within the first bytes of a cache page. */
const MIN_PAGE_TAIL = 0x24;
const ERASED = 0xff;
const PARTITION_TABLE_OFFSET = 0x80_00;
const PARTITION_TABLE_BYTES = 0xc_00;
export const APPLICATION_OFFSET = 0x1_00_00;

/** Addresses from `first` up to, but not including, `end`. */
type AddressWindow = readonly [first: number, end: number];

interface EspChip {
  readonly id: number;
  /** Header code for an 80 MHz flash clock. */
  readonly freq80m: number;
  readonly bootloaderOffset: number;
  /** Where the cache maps flash for constants and code. */
  readonly flashWindows: readonly AddressWindow[];
}

/** They overlap the internal RAM of later chips. */
const LX6_FLASH: readonly AddressWindow[] = [
  [0x3f_40_00_00, 0x3f_80_00_00],
  [0x40_0d_00_00, 0x40_40_00_00],
];
const FLASH: readonly AddressWindow[] = [
  [0x3c_00_00_00, 0x3e_00_00_00],
  [0x42_00_00_00, 0x44_00_00_00],
];

const CHIPS = {
  esp32: { id: 0, freq80m: 0xf, bootloaderOffset: 0x10_00, flashWindows: LX6_FLASH },
  esp32c3: { id: 5, freq80m: 0xf, bootloaderOffset: 0, flashWindows: FLASH },
  esp32s3: { id: 9, freq80m: 0xf, bootloaderOffset: 0, flashWindows: FLASH },
  esp32c6: { id: 13, freq80m: 0, bootloaderOffset: 0, flashWindows: FLASH },
  esp32c5: { id: 23, freq80m: 0xf, bootloaderOffset: 0x20_00, flashWindows: FLASH },
} as const satisfies Record<string, EspChip>;

function isEsp32Mcu(mcu: string): mcu is keyof typeof CHIPS {
  return Object.hasOwn(CHIPS, mcu);
}

function chipFor(board: Esp32BoardId): EspChip {
  const { mcu } = getBoard(board);
  if (!isEsp32Mcu(mcu)) {
    throw new Error(`Unsupported ESP32 MCU ${mcu}`);
  }
  return CHIPS[mcu];
}

function isFlashMapped({ flashWindows }: EspChip, address: number): boolean {
  return flashWindows.some(([first, end]) => address >= first && address < end);
}

function concat(parts: readonly Uint8Array[]): Bytes {
  return new Uint8Array(Buffer.concat(parts));
}

function padded(data: Uint8Array, length: number): Bytes {
  const result = new Uint8Array(length);
  result.set(data);
  return result;
}

function nextMultiple(value: number, step: number): number {
  return Math.ceil(value / step) * step;
}

/** Sections that follow each other, word-aligned, share one segment header. */
function mergeAdjacent(sections: readonly LoadedSection[]): LoadedSection[] {
  const merged: LoadedSection[] = [];
  for (const { name, address, data } of sections) {
    const aligned = padded(data, nextMultiple(data.byteLength, 4));
    const last = merged.at(-1);
    if (last !== undefined && last.address + last.data.byteLength === address) {
      const joined = concat([last.data, aligned]);
      merged.splice(-1, 1, { name: last.name, address: last.address, data: joined });
    } else {
      merged.push({ name, address, data: aligned });
    }
  }
  return merged;
}

/** The bootloader reads the image description at a fixed offset, right after the first header. */
function descriptorRank({ name }: LoadedSection): number {
  return name === ".flash.appdesc" || name === ".dram0.bootdesc" ? 0 : 1;
}

/** Lays out segments so that the bootloader can map flash segments in place and copy the rest. */
class ImageWriter {
  readonly #parts: Uint8Array[] = [];
  #offset = HEADER_BYTES;
  #checksum = CHECKSUM_SEED;
  segmentCount = 0;

  writeSegment({ address, data: body }: MemoryChunk): void {
    const header = new DataView(new ArrayBuffer(SEGMENT_HEADER_BYTES));
    header.setUint32(0, address, true);
    header.setUint32(4, body.byteLength, true);
    this.#parts.push(new Uint8Array(header.buffer), body);
    this.#offset += SEGMENT_HEADER_BYTES + body.byteLength;
    this.segmentCount += 1;
    for (const byte of body) {
      this.#checksum ^= byte;
    }
  }

  /** Bytes a filler segment needs so that the segment after it is aligned for mapping. */
  fillerFor(address: number): number {
    const dataOffset = this.#offset + SEGMENT_HEADER_BYTES;
    const gap = (((address - dataOffset) % MMU_PAGE) + MMU_PAGE) % MMU_PAGE;
    if (gap === 0) {
      return 0;
    }
    const payload = gap - SEGMENT_HEADER_BYTES;
    return payload > 0 ? payload : payload + MMU_PAGE;
  }

  writeMapped({ address, data }: MemoryChunk): void {
    const end = (this.#offset + SEGMENT_HEADER_BYTES + data.byteLength) % MMU_PAGE;
    const extra = end < MIN_PAGE_TAIL ? MIN_PAGE_TAIL - end : 0;
    this.writeSegment({ address, data: padded(data, data.byteLength + extra) });
  }

  /** The checksum is the last byte of a 16-byte row, followed by a SHA-256 of everything. */
  finish(header: Uint8Array): Bytes {
    const tail = padded(new Uint8Array(), 16 - (this.#offset % 16));
    tail[tail.byteLength - 1] = this.#checksum;
    const image = concat([header, ...this.#parts, tail]);
    return concat([image, createHash("sha256").update(image).digest()]);
  }
}

function imageHeader(elf: Elf32, segmentCount: number, options: EspImageOptions): Bytes {
  const { id, freq80m } = chipFor(options.board);
  const view = new DataView(new ArrayBuffer(HEADER_BYTES));
  view.setUint8(0, IMAGE_MAGIC);
  view.setUint8(1, segmentCount);
  view.setUint8(2, FLASH_MODE_DIO);
  view.setUint8(3, (Math.log2(options.flashBytes) - 20) * 16 + freq80m);
  view.setUint32(4, elf.entry, true);
  view.setUint8(8, WP_PIN_DISABLED);
  view.setUint16(12, id, true);
  view.setUint16(17, MAX_REVISION, true);
  view.setUint8(23, 1);
  return new Uint8Array(view.buffer);
}

/** Fills the gap in front of a mapped segment with RAM segments, then with zeros. */
function writeFiller(writer: ImageWriter, address: number, waiting: MemoryChunk[]): void {
  let gap = writer.fillerFor(address);
  while (gap > 0) {
    const filler = waiting.shift() ?? { address: 0, data: new Uint8Array(gap) };
    writer.writeSegment({ address: filler.address, data: filler.data.subarray(0, gap) });
    if (filler.data.byteLength > gap) {
      waiting.unshift({ address: filler.address + gap, data: filler.data.subarray(gap) });
    }
    gap = writer.fillerFor(address);
  }
}

/** Converts a bootloader or application ELF to the image format of the ESP32 ROM bootloader. */
export function elfToEspImage(elf: Elf32, options: EspImageOptions): Bytes {
  const segments = mergeAdjacent(elf.loaded).toSorted(
    (a, b) => descriptorRank(a) - descriptorRank(b) || a.address - b.address,
  );
  const chip = chipFor(options.board);
  const writer = new ImageWriter();
  const waiting: MemoryChunk[] = segments.filter(({ address }) => !isFlashMapped(chip, address));
  for (const segment of segments.filter(({ address }) => isFlashMapped(chip, address))) {
    writeFiller(writer, segment.address, waiting);
    writer.writeMapped(segment);
  }
  for (const segment of waiting) {
    writer.writeSegment(segment);
  }
  return writer.finish(imageHeader(elf, writer.segmentCount, options));
}

/* ---- Partition table ---- */

interface Partition {
  readonly label: string;
  readonly type: number;
  readonly subtype: number;
  readonly offset: number;
  readonly bytes: number;
}

function partitionEntry({ label, type, subtype, offset, bytes }: Partition): Bytes {
  const entry = new Uint8Array(32);
  const view = new DataView(entry.buffer);
  view.setUint16(0, 0x50_aa, true);
  view.setUint8(2, type);
  view.setUint8(3, subtype);
  view.setUint32(4, offset, true);
  view.setUint32(8, bytes, true);
  entry.set(new TextEncoder().encode(label), 12);
  return entry;
}

/** The merged image overwrites default NVS. Settings live beyond the application. */
export function buildPartitionTable(flashBytes: number, reserved = 0): Bytes {
  const offset = flashBytes - reserved;
  const entries = concat([
    partitionEntry({ label: "nvs", type: 1, subtype: 2, offset: 0x90_00, bytes: 0x60_00 }),
    partitionEntry({ label: "phy_init", type: 1, subtype: 1, offset: 0xf0_00, bytes: 0x10_00 }),
    partitionEntry({
      label: "factory",
      type: 0,
      subtype: 0,
      offset: APPLICATION_OFFSET,
      bytes: offset - APPLICATION_OFFSET,
    }),
    ...(reserved
      ? [partitionEntry({ label: "panio", type: 1, subtype: 2, offset, bytes: reserved })]
      : []),
  ]);
  const digestEntry = new Uint8Array(32).fill(ERASED);
  digestEntry.set([0xeb, 0xeb]);
  digestEntry.set(createHash("md5").update(entries).digest(), 16);
  const table = new Uint8Array(PARTITION_TABLE_BYTES).fill(ERASED);
  table.set(entries);
  table.set(digestEntry, entries.byteLength);
  return table;
}

/** One image for flash offset 0, as `native/flasher` writes it. */
export function packEsp32MergedImage(input: MergedImageInput): Bytes {
  const { bootloader, partitionTable, application } = input;
  const { bootloaderOffset } = chipFor(input.board);
  if (bootloaderOffset + bootloader.byteLength > PARTITION_TABLE_OFFSET) {
    throw new Error(`the ${input.board} bootloader overlaps the partition table`);
  }
  if (partitionTable.byteLength > PARTITION_TABLE_BYTES) {
    throw new Error("the partition table is larger than its 3 KB region");
  }
  const merged = new Uint8Array(APPLICATION_OFFSET + application.byteLength).fill(ERASED);
  merged.set(bootloader, bootloaderOffset);
  merged.set(partitionTable, PARTITION_TABLE_OFFSET);
  merged.set(application, APPLICATION_OFFSET);
  return merged;
}
