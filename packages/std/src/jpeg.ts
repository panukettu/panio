import { type Result, type i16, type u16, type u8, err, ok } from "@0xp/panio/hal";

import { type Canvas, type PixelFormat, rgb565 } from "./gfx.ts";

export interface JpegDecodeOptions {
  readonly x?: i16;
  readonly y?: i16;
  readonly scaleShift?: 0 | 1 | 2 | 3;
  readonly monoThreshold?: u8;
  readonly dither?: "threshold" | "bayer4";
}

export type JpegError = "invalid";
export interface JpegSize {
  readonly width: u16;
  readonly height: u16;
}

type Input = readonly u8[] | Uint8Array;
type Target = Canvas<number, number, PixelFormat>;

interface Component {
  readonly id: number;
  readonly q: number;
  readonly index: number;
  predictor: number;
  dc: number;
  ac: number;
}

const INVALID = new Error("Invalid JPEG");

function check(valid: boolean): asserts valid {
  if (!valid) {
    throw INVALID;
  }
}

function at<T>(data: ArrayLike<T>, index: number): T {
  const value = data[index];
  check(value !== undefined);
  return value;
}

class Reader {
  readonly data: Input;
  position = 0;
  #byte = 0;
  #bits = 0;

  constructor(data: Input) {
    this.data = data;
  }

  byte(): number {
    const value = at(this.data, this.position);
    this.position += 1;
    check(Number.isInteger(value) && value >= 0 && value <= 255);
    return value;
  }

  word(): number {
    return this.byte() * 256 + this.byte();
  }

  marker(): number {
    check(this.byte() === 255);
    let code = this.byte();
    while (code === 255) {
      code = this.byte();
    }
    return code;
  }

  endInterval(code: number): void {
    const mask = (1 << this.#bits) - 1;
    check((this.#byte & mask) === mask && this.marker() === code);
    this.#bits = 0;
  }

  bit(): number {
    if (this.#bits === 0) {
      this.#byte = this.byte();
      check(this.#byte !== 255 || this.byte() === 0);
      this.#bits = 8;
    }
    this.#bits -= 1;
    return (this.#byte >> this.#bits) & 1;
  }

  symbol(table: number): number {
    let code = 0;
    let offset = table + 16;
    for (let i = 0; i < 16; i += 1) {
      code = code * 2 + this.bit();
      const count = at(this.data, table + i);
      if (code < count) {
        return at(this.data, offset + code);
      }
      code -= count;
      offset += count;
    }
    throw INVALID;
  }

  amplitude(bits: number): number {
    let value = 0;
    for (let i = 0; i < bits; i += 1) {
      value = value * 2 + this.bit();
    }
    const range = 1 << bits;
    return value < range / 2 ? value + 1 - range : value;
  }
}

function validSymbol(dc: boolean, symbol: number): boolean {
  if (dc) {
    return symbol <= 11;
  }
  const bits = symbol & 15;
  return symbol === 0 || symbol === 0xf0 || (bits >= 1 && bits <= 10);
}

function huffmanTable(input: Reader, dc: boolean): number {
  const offset = input.position;
  let space = 1;
  let count = 0;
  for (let i = 0; i < 16; i += 1) {
    const length = input.byte();
    space = space * 2 - length;
    check(space > 0);
    count += length;
  }
  check(count > 0 && count <= 256);
  for (let i = 0; i < count; i += 1) {
    check(validSymbol(dc, input.byte()));
  }
  return offset;
}

class Frame {
  readonly input: Reader;
  readonly quant: number[] = [];
  readonly components: Component[] = [];
  readonly scan: Component[] = [];
  readonly #huff: number[] = [];
  width = 0;
  height = 0;
  h = 1;
  v = 1;
  restart = 0;

  constructor(input: Reader) {
    this.input = input;
  }

  parse(): void {
    const { input } = this;
    check(input.marker() === 0xd8);
    let code = 0;
    while (code !== 0xda) {
      code = input.marker();
      const length = input.word();
      const end = input.position + length - 2;
      check(length >= 2 && end <= input.data.length);
      this.#segment(code, end);
      check(input.position === end);
    }
  }

  #segment(code: number, end: number): void {
    switch (code) {
      case 0xc0: {
        this.#frame();
        break;
      }
      case 0xdb:
      case 0xc4: {
        this.#tables(code === 0xc4, end);
        break;
      }
      case 0xdd: {
        this.restart = this.input.word();
        break;
      }
      case 0xda: {
        this.#scan();
        break;
      }
      default: {
        check(code === 0xfe || (code >= 0xe0 && code <= 0xef));
        this.input.position = end;
      }
    }
  }

  #tables(huffman: boolean, end: number): void {
    const { input } = this;
    do {
      const selector = input.byte();
      if (huffman) {
        check((selector & 0xee) === 0);
        this.#huff[selector] = huffmanTable(input, selector < 16);
      } else {
        check(selector <= 3);
        this.quant[selector] = input.position;
        checkQuant(input);
      }
    } while (input.position < end);
  }

  #frame(): void {
    const { input, components } = this;
    check(components.length === 0 && input.byte() === 8);
    this.height = input.word();
    this.width = input.word();
    const count = input.byte();
    check(this.width > 0 && this.height > 0 && (count === 1 || count === 3));
    for (let index = 0; index < count; index += 1) {
      this.#component(index, count);
    }
  }

  #component(index: number, count: number): void {
    const { input, components } = this;
    const id = input.byte();
    const sampling = input.byte();
    const q = input.byte();
    check(q < 4 && !components.some((c) => c.id === id));
    checkSampling(sampling, index, count);
    if (index === 0 && count === 3) {
      this.h = sampling >> 4;
      this.v = sampling & 15;
    }
    components.push({ index, id, q, dc: 0, ac: 0, predictor: 0 });
  }

  #scan(): void {
    const { input, components, scan } = this;
    check(components.length > 0 && input.byte() === components.length);
    while (scan.length < components.length) {
      const id = input.byte();
      const selector = input.byte();
      const c = components.find((entry) => entry.id === id);
      check(c !== undefined && !scan.includes(c) && (selector & 0xee) === 0);
      check(this.quant[c.q] !== undefined);
      c.dc = at(this.#huff, selector >> 4);
      c.ac = at(this.#huff, 16 + (selector & 1));
      scan.push(c);
    }
    check(input.word() === 63 && input.byte() === 0);
  }
}

function checkSampling(sampling: number, index: number, count: number): void {
  const h = sampling >> 4;
  const v = sampling & 15;
  const limit = count === 1 ? 4 : 2;
  check(h >= 1 && h <= limit && v >= 1 && v <= limit);
  check(index === 0 || sampling === 0x11);
}

function checkQuant(input: Reader): void {
  for (let i = 0; i < 64; i += 1) {
    check(input.byte() !== 0);
  }
}

const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20,
  13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52,
  45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];
const BASIS = [
  [5793, 8035, 7568, 6811, 5793, 4551, 3135, 1598],
  [5793, 6811, 3135, -1598, -5793, -8035, -7568, -4551],
  [5793, 4551, -3135, -8035, -5793, 1598, 7568, 6811],
  [5793, 1598, -7568, -4551, 5793, 6811, -3135, -8035],
  [5793, -1598, -7568, 4551, 5793, -6811, -3135, 8035],
  [5793, -4551, -3135, 8035, -5793, -1598, 7568, -6811],
  [5793, -6811, 3135, 1598, -5793, 8035, -7568, 4551],
  [5793, -8035, 7568, -6811, 5793, -4551, 3135, -1598],
];
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

function coefficients(frame: Frame, c: Component, block: Int32Array): void {
  const { input } = frame;
  const q = at(frame.quant, c.q);
  c.predictor += input.amplitude(input.symbol(c.dc));
  check(c.predictor >= -1024 && c.predictor <= 1023);
  block.fill(0)[0] = c.predictor * at(input.data, q);
  for (let k = 1; k < 64; k += 1) {
    const run = input.symbol(c.ac);
    if (run === 0) {
      break;
    }
    k += run >> 4;
    check(k < 64);
    block[at(ZIGZAG, k)] = input.amplitude(run & 15) * at(input.data, q + k);
  }
}

function transform(
  block: Int32Array,
  start: number,
  stride: number,
  x: number,
  divisor: number,
): number {
  const basis = at(BASIS, x);
  let sum = 0;
  for (let k = 0; k < 8; k += 1) {
    sum += at(block, start + k * stride) * at(basis, k);
  }
  return Math.sign(sum) * Math.round(Math.abs(sum) / divisor);
}

function clamp(value: number): number {
  return Math.max(0, Math.min(255, value));
}

function idct(block: Int32Array, row: Int32Array, samples: Uint8Array, offset: number): void {
  for (let i = 0; i < 64; i += 8) {
    for (let x = 0; x < 8; x += 1) {
      row[x] = transform(block, i, 1, x, 256);
    }
    block.set(row, i);
  }
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      samples[offset + y * 8 + x] = clamp(128 + transform(block, x, 8, y, 2 ** 20));
    }
  }
}

function color(luma: number, cb: number, cr: number): number {
  const r = clamp(luma + Math.round((91_881 * cr) / 65_536));
  const g = clamp(luma + Math.round((-22_554 * cb - 46_802 * cr) / 65_536));
  const b = clamp(luma + Math.round((116_130 * cb) / 65_536));
  return rgb565(r, g, b);
}

class Sink {
  readonly #canvas: Target;
  readonly #options: JpegDecodeOptions;
  readonly #frame: Frame;
  readonly #step: number;
  readonly #samples = new Uint8Array(384);
  readonly #block = new Int32Array(64);
  readonly #row = new Int32Array(8);

  constructor(canvas: Target, options: JpegDecodeOptions, frame: Frame) {
    this.#canvas = canvas;
    this.#options = options;
    this.#frame = frame;
    this.#step = 2 ** (options.scaleShift ?? 0);
  }

  decode(): JpegSize {
    const { width, height, h, v, restart, input, components } = this.#frame;
    let count = 0;
    for (let y = 0; y < height; y += 8 * v) {
      for (let x = 0; x < width; x += 8 * h) {
        restartIfNeeded(input, components, count, restart);
        this.#mcu(x, y);
        count += 1;
      }
    }
    input.endInterval(0xd9);
    return { width: Math.ceil(width / this.#step), height: Math.ceil(height / this.#step) };
  }

  #mcu(left: number, top: number): void {
    const { h, v, width, height, scan } = this.#frame;
    const x = (this.#options.x ?? 0) + left / this.#step;
    const y = (this.#options.y ?? 0) + top / this.#step;
    const w = Math.min(8 * h, width - left);
    const rows = Math.min(8 * v, height - top);
    const visible =
      x < this.#canvas.width &&
      y < this.#canvas.height &&
      x + w / this.#step > 0 &&
      y + rows / this.#step > 0;
    for (const c of scan) {
      this.#component(c, visible);
    }
    if (visible) {
      this.#draw(x, y, w, rows);
    }
  }

  #component(c: Component, visible: boolean): void {
    const { h, v } = this.#frame;
    const count = c.index === 0 ? h * v : 1;
    const needed = visible && (c.index === 0 || this.#canvas.format === "rgb565");
    for (let k = 0; k < count; k += 1) {
      coefficients(this.#frame, c, this.#block);
      if (needed) {
        const index = c.index === 0 ? k : 3 + c.index;
        idct(this.#block, this.#row, this.#samples, index * 64);
      }
    }
  }

  #draw(left: number, top: number, width: number, rows: number): void {
    for (let v = 0; v < rows; v += this.#step) {
      for (let u = 0; u < width; u += this.#step) {
        const x = left + u / this.#step;
        const y = top + v / this.#step;
        this.#canvas.pixel(x, y, this.#pixel(x, y, u, v));
      }
    }
  }

  #pixel(x: number, y: number, u: number, v: number): number {
    const { h, v: vertical, components } = this.#frame;
    const block = (v >> 3) * h + (u >> 3);
    const luma = at(this.#samples, block * 64 + (v & 7) * 8 + (u & 7));
    if (this.#canvas.format === "mono1") {
      const threshold =
        this.#options.dither === "bayer4"
          ? 16 * at(BAYER, (y & 3) * 4 + (x & 3)) + 8
          : (this.#options.monoThreshold ?? 128);
      return Number(luma >= threshold);
    }
    if (components.length === 1) {
      return rgb565(luma, luma, luma);
    }
    const offset = Math.floor(v / vertical) * 8 + Math.floor(u / h);
    return color(
      luma,
      at(this.#samples, 256 + offset) - 128,
      at(this.#samples, 320 + offset) - 128,
    );
  }
}

function restartIfNeeded(
  input: Reader,
  components: Component[],
  count: number,
  interval: number,
): void {
  if (interval > 0 && count > 0 && count % interval === 0) {
    input.endInterval(0xd0 + ((count / interval - 1) & 7));
    for (const c of components) {
      c.predictor = 0;
    }
  }
}

function validInteger(value: number, low: number, high: number): boolean {
  return Number.isInteger(value) && value >= low && value <= high;
}

function validate(canvas: Target, options: JpegDecodeOptions): void {
  check(validInteger(canvas.width, 1, 32_767));
  check(validInteger(canvas.height, 1, 32_767));
  check(
    validInteger(options.x ?? 0, -32_768, 32_767) && validInteger(options.y ?? 0, -32_768, 32_767),
  );
  check(
    validInteger(options.scaleShift ?? 0, 0, 3) &&
      validInteger(options.monoThreshold ?? 128, 0, 255),
  );
  check(["threshold", "bayer4"].includes(options.dither ?? "threshold"));
}

/** Returns scaled dimensions before clipping. Late errors may leave earlier MCUs drawn. */
export function decodeJpegToCanvas(
  jpeg: Input,
  canvas: Target,
  options: JpegDecodeOptions = {},
): Result<JpegSize, JpegError> {
  try {
    validate(canvas, options);
    const frame = new Frame(new Reader(jpeg));
    frame.parse();
    return ok(new Sink(canvas, options, frame).decode());
  } catch (error) {
    if (error !== INVALID) {
      throw error;
    }
    return err("invalid");
  }
}
