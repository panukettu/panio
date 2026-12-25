import { Bytes, type i16, type u16, type u8, asI16 } from "@0xp/panio/hal";

import { FONT_5X7, GLYPH_ADVANCE, GLYPH_HEIGHT, GLYPH_WIDTH, glyphOffset } from "./font-5x7.ts";
import type { LineAxis, PixelFormat } from "./types.ts";

export type { PixelFormat } from "./types.ts";

export function rgb565(r: u8, g: u8, b: u8): u16 {
  return ((r & 0xf8) << 8) | ((g & 0xfc) << 3) | (b >> 3);
}

function bufferSize(width: number, height: number, format: PixelFormat): number {
  return format === "mono1" ? width * ((height + 7) >> 3) : width * height * 2;
}

function createAxis(from: i16, to: i16, span: number): LineAxis {
  const delta = Math.abs(to - from);
  return { position: from, error: span >> 1, step: Math.sign(to - from), delta, span };
}

function advance(axis: LineAxis): void {
  axis.error -= axis.delta;
  if (axis.error < 0) {
    axis.error += axis.span;
    axis.position += axis.step;
  }
}

/** Coordinates are truncated to `i16`; anything outside the canvas is clipped. */
export class Canvas<W extends number, H extends number, F extends PixelFormat = "mono1"> {
  readonly width: W;
  readonly height: H;
  readonly format: F;
  readonly #ink: u16;
  readonly #data: Bytes<number>;

  constructor(width: W, height: H, format: F) {
    this.width = width;
    this.height = height;
    this.format = format;
    this.#ink = format === "mono1" ? 1 : 0xff_ff;
    this.#data = new Bytes(bufferSize(width, height, format));
  }

  /** `mono1`: page-major, LSB on top. `rgb565`: row-major, big-endian. */
  raw(): Uint8Array {
    return this.#data.raw();
  }

  clear(color: u16 = 0): void {
    if (this.format === "mono1") {
      this.#data.fill(color === 0 ? 0 : 0xff);
      return;
    }
    this.fillRect(0, 0, this.width, this.height, color);
  }

  pixel(x: i16, y: i16, color: u16 = this.#ink): void {
    const column = asI16(x);
    const row = asI16(y);
    if (this.#contains(column, row)) {
      this.#plot(column, row, color);
    }
  }

  getPixel(x: i16, y: i16): u16 {
    const column = asI16(x);
    const row = asI16(y);
    if (!this.#contains(column, row)) {
      return 0;
    }
    if (this.format === "mono1") {
      return (this.#data.get((row >> 3) * this.width + column) >> (row & 7)) & 1;
    }
    const index = (row * this.width + column) * 2;
    return (this.#data.get(index) << 8) | this.#data.get(index + 1);
  }

  line(x0: i16, y0: i16, x1: i16, y1: i16, color: u16 = this.#ink): void {
    const startX = asI16(x0);
    const startY = asI16(y0);
    const endX = asI16(x1);
    const endY = asI16(y1);
    const span = Math.max(Math.abs(endX - startX), Math.abs(endY - startY));
    const horizontal = createAxis(startX, endX, span);
    const vertical = createAxis(startY, endY, span);
    for (let step = 0; step <= span; step += 1) {
      this.pixel(horizontal.position, vertical.position, color);
      advance(horizontal);
      advance(vertical);
    }
  }

  rect(x: i16, y: i16, w: i16, h: i16, color: u16 = this.#ink): void {
    const left = asI16(x);
    const top = asI16(y);
    const right = left + asI16(w) - 1;
    const bottom = top + asI16(h) - 1;
    if (right < left || bottom < top) {
      return;
    }
    this.line(left, top, right, top, color);
    this.line(left, bottom, right, bottom, color);
    this.line(left, top, left, bottom, color);
    this.line(right, top, right, bottom, color);
  }

  fillRect(x: i16, y: i16, w: i16, h: i16, color: u16 = this.#ink): void {
    const left = asI16(x);
    const top = asI16(y);
    const right = Math.min(left + asI16(w), this.width);
    const bottom = Math.min(top + asI16(h), this.height);
    for (let row = Math.max(top, 0); row < bottom; row += 1) {
      for (let column = Math.max(left, 0); column < right; column += 1) {
        this.#plot(column, row, color);
      }
    }
  }

  circle(cx: i16, cy: i16, r: i16, color: u16 = this.#ink): void {
    const centerX = asI16(cx);
    const centerY = asI16(cy);
    let dx = asI16(r);
    let dy = 0;
    let error = 1 - dx;
    while (dx >= dy) {
      this.#plotOctants(centerX, centerY, dx, dy, color);
      dy += 1;
      if (error >= 0) {
        dx -= 1;
        error -= 2 * dx;
      }
      error += 2 * dy + 1;
    }
  }

  /** Characters outside printable ASCII render as `?`. */
  text(x: i16, y: i16, str: string, color: u16 = this.#ink): void {
    const top = asI16(y);
    let left = asI16(x);
    for (const char of str) {
      this.#glyph(left, top, glyphOffset(char), color);
      left += GLYPH_ADVANCE;
    }
  }

  blit(src: Canvas<number, number, F>, dx: i16, dy: i16): void {
    const left = asI16(dx);
    const top = asI16(dy);
    for (let row = 0; row < src.height; row += 1) {
      for (let column = 0; column < src.width; column += 1) {
        this.pixel(left + column, top + row, src.getPixel(column, row));
      }
    }
  }

  #contains(x: i16, y: i16): boolean {
    return x >= 0 && y >= 0 && x < this.width && y < this.height;
  }

  #plot(x: i16, y: i16, color: u16): void {
    if (this.format === "mono1") {
      this.#plotMono(x, y, color !== 0);
      return;
    }
    const index = (y * this.width + x) * 2;
    this.#data.set(index, color >> 8);
    this.#data.set(index + 1, color & 0xff);
  }

  #plotMono(x: i16, y: i16, lit: boolean): void {
    const index = (y >> 3) * this.width + x;
    const bit = 1 << (y & 7);
    const page = this.#data.get(index);
    this.#data.set(index, lit ? page | bit : page & ~bit);
  }

  #plotOctants(cx: i16, cy: i16, dx: i16, dy: i16, color: u16): void {
    this.pixel(cx + dx, cy + dy, color);
    this.pixel(cx - dx, cy + dy, color);
    this.pixel(cx + dx, cy - dy, color);
    this.pixel(cx - dx, cy - dy, color);
    this.pixel(cx + dy, cy + dx, color);
    this.pixel(cx - dy, cy + dx, color);
    this.pixel(cx + dy, cy - dx, color);
    this.pixel(cx - dy, cy - dx, color);
  }

  #glyph(x: i16, y: i16, offset: number, color: u16): void {
    for (let column = 0; column < GLYPH_WIDTH; column += 1) {
      this.#glyphColumn(x + column, y, FONT_5X7[offset + column] ?? 0, color);
    }
  }

  #glyphColumn(x: i16, y: i16, bits: u8, color: u16): void {
    for (let row = 0; row < GLYPH_HEIGHT; row += 1) {
      if ((bits & (1 << row)) !== 0) {
        this.pixel(x, y + row, color);
      }
    }
  }
}
