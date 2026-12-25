import { EM_AVR } from "./elf.ts";
import type { Elf32, MemoryChunk } from "./types.ts";

const RECORD_BYTES = 16;
const BANK_BYTES = 0x1_00_00;
const AVR_DATA_SPACE = 0x80_00_00;

enum RecordType {
  Data = 0,
  EndOfFile = 1,
  ExtendedLinearAddress = 4,
}

function record(type: RecordType, address: number, data: Uint8Array): string {
  const bytes = [data.byteLength, address >> 8, address & 0xff, type, ...data];
  let sum = 0;
  for (const byte of bytes) {
    sum += byte;
  }
  const hex = Buffer.from([...bytes, -sum & 0xff]).toString("hex");
  return `:${hex.toUpperCase()}`;
}

function bankRecord(bank: number): string {
  return record(RecordType.ExtendedLinearAddress, 0, Uint8Array.of(bank >> 8, bank & 0xff));
}

/** EEPROM, fuse and signature segments use data space addresses and are not flash content. */
function flashSegments({ machine, segments }: Elf32): readonly MemoryChunk[] {
  return segments
    .filter(({ address }) => machine !== EM_AVR || address < AVR_DATA_SPACE)
    .toSorted((a, b) => a.address - b.address);
}

/** Rows of up to 16 bytes that stay within one 64 KB bank. */
function toRows({ address: start, data }: MemoryChunk): MemoryChunk[] {
  const rows: MemoryChunk[] = [];
  let offset = 0;
  while (offset < data.byteLength) {
    const address = start + offset;
    const length = Math.min(RECORD_BYTES, BANK_BYTES - (address % BANK_BYTES));
    rows.push({ address, data: data.subarray(offset, offset + length) });
    offset += length;
  }
  return rows;
}

export function elfToIntelHex(elf: Elf32): string {
  const lines: string[] = [];
  let currentBank = 0;
  for (const { address, data } of flashSegments(elf).flatMap(toRows)) {
    const bank = Math.floor(address / BANK_BYTES);
    if (bank !== currentBank) {
      lines.push(bankRecord(bank));
      currentBank = bank;
    }
    lines.push(record(RecordType.Data, address % BANK_BYTES, data));
  }
  lines.push(record(RecordType.EndOfFile, 0, new Uint8Array()));
  return `${lines.join("\n")}\n`;
}
