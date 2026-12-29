import { type Result, err, ok } from "@0xp/panio/hal";

const PREFIX = [0, 0, 0xc0, 0xe0, 0xf0];
const REPLACEMENT = 0xff_fd;
const REPLACEMENT_BYTES = 3;

function isScalar(code: number): boolean {
  return code <= 0x10_ff_ff && (code < 0xd8_00 || code > 0xdf_ff);
}

function utf8Width(code: number): number {
  return 1 + Number(code > 0x7f) + Number(code > 0x7_ff) + Number(code > 0xff_ff);
}

function scalarCode(char: string): number {
  const raw = char.codePointAt(0) ?? REPLACEMENT;
  return isScalar(raw) ? raw : REPLACEMENT;
}

function writeCodePoint(into: Uint8Array, offset: number, code: number, count: number): void {
  into[offset] = (PREFIX[count] ?? 0) | (code >> (6 * (count - 1)));
  for (let i = 1; i < count; i += 1) {
    into[offset + i] = 0x80 | ((code >> (6 * (count - i - 1))) & 0x3f);
  }
}

export function encodeUtf8(text: string): Uint8Array {
  let length = 0;
  for (const char of text) {
    length += utf8Width(scalarCode(char));
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const char of text) {
    const code = scalarCode(char);
    const count = utf8Width(code);
    writeCodePoint(bytes, offset, code, count);
    offset += count;
  }
  return bytes;
}

export function encodeUtf8Into(
  text: string,
  into: Uint8Array,
): Result<Uint8Array, "buffer_overflow"> {
  let offset = 0;
  for (const char of text) {
    const code = scalarCode(char);
    const count = utf8Width(code);
    if (offset + count > into.length) {
      return err("buffer_overflow");
    }
    writeCodePoint(into, offset, code, count);
    offset += count;
  }
  return ok(into.subarray(0, offset));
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
