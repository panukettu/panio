import { type Result, err, ok } from "@0xp/panio/hal";

const REPLACEMENT = 0xff_fd;
const REPLACEMENT_BYTES = 3;

export function isScalar(code: number): boolean {
  return code <= 0x10_ff_ff && (code < 0xd8_00 || code > 0xdf_ff);
}

export function utf8Width(code: number): number {
  return 1 + Number(code > 0x7f) + Number(code > 0x7_ff) + Number(code > 0xff_ff);
}

function sequenceLength(first: number): number {
  if (first < 0x80) {
    return 1;
  }
  if (first < 0xc2 || first > 0xf4) {
    return -1;
  }
  return 2 + Number(first >= 0xe0) + Number(first >= 0xf0);
}

function decodeMultibyte(bytes: Uint8Array, offset: number, count: number): number {
  let code = (bytes[offset] ?? 0) & (0x7f >> count);
  for (let i = offset + 1; i < offset + count; i += 1) {
    const part = bytes[i] ?? 0;
    if ((part & 0xc0) !== 0x80) {
      return -1;
    }
    code = (code << 6) | (part & 0x3f);
  }
  return isScalar(code) && utf8Width(code) === count ? code : -1;
}

function decodePoint(bytes: Uint8Array, offset: number, end: number): number {
  const first = bytes[offset] ?? 0;
  const count = sequenceLength(first);
  if (count === 1) {
    return first;
  }
  if (count === -1 || offset + count > end) {
    return -1;
  }
  return decodeMultibyte(bytes, offset, count);
}

/** Matches `panio_utf8_repair`: replaces each malformed byte with U+FFFD and bounds the UTF-8 size. */
export function decodeUtf8Bounded(
  bytes: Uint8Array,
  length: number,
  maxBytes: number,
): Result<string, "buffer_overflow"> {
  let text = "";
  let repairedBytes = 0;
  for (let offset = 0; offset < length;) {
    const code = decodePoint(bytes, offset, length);
    const step = code === -1 ? 1 : utf8Width(code);
    repairedBytes += code === -1 ? REPLACEMENT_BYTES : step;
    if (repairedBytes > maxBytes) {
      return err("buffer_overflow");
    }
    text += String.fromCodePoint(code === -1 ? REPLACEMENT : code);
    offset += step;
  }
  return ok(text);
}
