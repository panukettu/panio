import type { Bytes, Elf32, MemoryChunk, Uf2Family } from "./types.ts";

const MAGIC_START_0 = 0x0a_32_46_55;
const MAGIC_START_1 = 0x9e_5d_51_57;
const MAGIC_END = 0x0a_b1_6f_30;
const FLAG_FAMILY_ID = 0x20_00;
const BLOCK_BYTES = 512;
const PAGE_BYTES = 256;
const DATA_OFFSET = 32;

const FAMILY_IDS: Readonly<Record<Uf2Family, number>> = {
  rp2040: 0xe4_8b_ff_56,
  "rp2350-arm-s": 0xe4_8b_ff_59,
};

/** Splits segments into zero-filled flash pages; segments may share a page. */
function toPages({ segments }: Elf32): MemoryChunk[] {
  const pages = new Map<number, Bytes>();
  for (const { address: start, data } of segments) {
    let offset = 0;
    while (offset < data.byteLength) {
      const address = start + offset;
      const inPage = address % PAGE_BYTES;
      const page = pages.get(address - inPage) ?? new Uint8Array(PAGE_BYTES);
      const slice = data.subarray(offset, offset + PAGE_BYTES - inPage);
      page.set(slice, inPage);
      pages.set(address - inPage, page);
      offset += slice.byteLength;
    }
  }
  return [...pages]
    .map(([address, data]) => ({ address, data }))
    .toSorted((a, b) => a.address - b.address);
}

export function elfToUf2(elf: Elf32, family: Uf2Family): Bytes {
  const pages = toPages(elf);
  const image = new Uint8Array(pages.length * BLOCK_BYTES);
  const view = new DataView(image.buffer);
  for (const [index, { address, data }] of pages.entries()) {
    const at = index * BLOCK_BYTES;
    const header = [
      MAGIC_START_0,
      MAGIC_START_1,
      FLAG_FAMILY_ID,
      address,
      PAGE_BYTES,
      index,
      pages.length,
      FAMILY_IDS[family],
    ];
    for (const [word, value] of header.entries()) {
      view.setUint32(at + word * 4, value, true);
    }
    image.set(data, at + DATA_OFFSET);
    view.setUint32(at + BLOCK_BYTES - 4, MAGIC_END, true);
  }
  return image;
}
