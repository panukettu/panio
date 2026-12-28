import {
  type CameraConfig,
  type CameraControl,
  type CameraFormat,
  type CameraFrame,
  type CameraHal,
  type HalError,
  type Result,
  type i32,
  type u16,
  err,
  ok,
} from "@0xp/panio/hal";

const FRAME_SIZES: ReadonlySet<string> = new Set([
  "160x120",
  "320x240",
  "400x296",
  "480x320",
  "640x480",
  "800x600",
  "1024x768",
  "1280x720",
  "1280x1024",
  "1600x1200",
]);

type Controls = Readonly<Record<CameraControl, number>>;
type Range = readonly [min: number, max: number];

const LEVEL: Range = [-2, 2];
const RANGES: Readonly<Record<CameraControl, Range>> = {
  hmirror: [0, 1],
  vflip: [0, 1],
  quality: [0, 63],
  brightness: LEVEL,
  contrast: LEVEL,
  saturation: LEVEL,
};
const NEUTRAL: Controls = {
  hmirror: 0,
  vflip: 0,
  quality: 12,
  brightness: 0,
  contrast: 0,
  saturation: 0,
};

function accepts(control: CameraControl, value: number): boolean {
  const [min, max] = RANGES[control];
  return Number.isInteger(value) && value >= min && value <= max;
}

/* ---- Test picture: red grows to the right, green downwards ---- */

type Rgb = readonly [r: number, g: number, b: number];

const BLUE = 64;

class Scene {
  readonly width: u16;
  readonly height: u16;
  readonly #controls: Controls;

  constructor({ width, height }: CameraConfig, controls: Controls) {
    this.width = width;
    this.height = height;
    this.#controls = controls;
  }

  /** Coordinates may lie between pixels. */
  at(x: number, y: number): Rgb {
    const right = x / (this.width - 1);
    const down = y / (this.height - 1);
    const { hmirror, vflip } = this.#controls;
    return [255 * (hmirror ? 1 - right : right), 255 * (vflip ? 1 - down : down), BLUE];
  }

  get quality(): number {
    return this.#controls.quality;
  }
}

function toYcc([r, g, b]: Rgb): Rgb {
  return [
    0.299 * r + 0.587 * g + 0.114 * b,
    128 - 0.169 * r - 0.331 * g + 0.5 * b,
    128 + 0.5 * r - 0.419 * g - 0.081 * b,
  ];
}

function encodeRgb565(scene: Scene): Uint8Array {
  const { width, height } = scene;
  const view = new DataView(new ArrayBuffer(width * height * 2));
  for (let index = 0; index < width * height; index += 1) {
    const [r, g, b] = scene.at(index % width, Math.floor(index / width));
    view.setUint16(index * 2, ((r & 0xf8) << 8) | ((g & 0xfc) << 3) | (b >> 3));
  }
  return new Uint8Array(view.buffer);
}

function encodeGray8(scene: Scene): Uint8Array {
  const { width, height } = scene;
  return Uint8Array.from({ length: width * height }, (_, index) =>
    Math.round(toYcc(scene.at(index % width, Math.floor(index / width)))[0]),
  );
}

/* ---- Baseline JPEG in which every 8×8 block has one colour ---- */

const BLOCK = 8;
const COMPONENTS = [1, 2, 3];
const DC_CODE_BITS = 4;
/** The 12 size categories of a DC difference, each with a code of 4 bits. */
const DC_TABLE = [0x00, 0, 0, 0, 12, ...Array<number>(12).fill(0), ...Array(12).keys()];
/** `end of block` is the only code: a single 0 bit. */
const AC_TABLE = [0x10, 1, ...Array<number>(15).fill(0), 0];

function segment(marker: number, payload: readonly number[]): readonly number[] {
  const length = payload.length + 2;
  return [0xff, marker, length >> 8, length & 0xff, ...payload];
}

function jpegHeader({ width, height, quality }: Scene): readonly number[] {
  const step = quality + 1;
  const frame = [8, height >> 8, height & 0xff, width >> 8, width & 0xff, COMPONENTS.length];
  return [
    0xff,
    0xd8,
    ...segment(0xdb, [0, ...Array<number>(64).fill(step)]),
    ...segment(0xc0, [...frame, ...COMPONENTS.flatMap((id) => [id, 0x11, 0])]),
    ...segment(0xc4, [...DC_TABLE, ...AC_TABLE]),
    ...segment(0xda, [COMPONENTS.length, ...COMPONENTS.flatMap((id) => [id, 0]), 0, 63, 0]),
  ];
}

/** Entropy-coded data, in which a zero byte follows every 0xff. */
class BitWriter {
  readonly bytes: number[] = [];
  #pending = 0;
  #count = 0;

  write(value: number, bits: number): void {
    this.#pending = (this.#pending << bits) | value;
    this.#count += bits;
    while (this.#count >= 8) {
      this.#count -= 8;
      this.#push((this.#pending >> this.#count) & 0xff);
    }
    this.#pending &= (1 << this.#count) - 1;
  }

  /** Fills the last byte with ones. */
  finish(): void {
    const missing = (8 - this.#count) % 8;
    this.write((1 << missing) - 1, missing);
  }

  #push(byte: number): void {
    this.bytes.push(byte, ...(byte === 0xff ? [0] : []));
  }
}

function writeBlock(writer: BitWriter, difference: number): void {
  const size = Math.abs(difference).toString(2).length * Number(difference !== 0);
  writer.write(size, DC_CODE_BITS);
  writer.write(difference < 0 ? difference + (1 << size) - 1 : difference, size);
  writer.write(0, 1);
}

/** Quantized DC coefficients of the block at a column and row of blocks. */
function blockLevels(scene: Scene, column: number, row: number): readonly number[] {
  const center = scene.at((column + 0.5) * BLOCK - 0.5, (row + 0.5) * BLOCK - 0.5);
  return toYcc(center).map((value) => Math.round((BLOCK * (value - 128)) / (scene.quality + 1)));
}

function encodeJpeg(scene: Scene): Uint8Array {
  const columns = scene.width / BLOCK;
  const blocks = columns * (scene.height / BLOCK);
  const writer = new BitWriter();
  let previous: readonly number[] = [];
  for (let block = 0; block < blocks; block += 1) {
    const levels = blockLevels(scene, block % columns, Math.floor(block / columns));
    for (const [index, level] of levels.entries()) {
      writeBlock(writer, level - (previous[index] ?? 0));
    }
    previous = levels;
  }
  writer.finish();
  return Uint8Array.from([...jpegHeader(scene), ...writer.bytes, 0xff, 0xd9]);
}

const ENCODERS: Readonly<Record<CameraFormat, (scene: Scene) => Uint8Array>> = {
  jpeg: encodeJpeg,
  rgb565: encodeRgb565,
  gray8: encodeGray8,
};

/* ---- Camera ---- */

interface Shot {
  readonly bytes: Uint8Array;
  readonly width: u16;
  readonly height: u16;
}

export interface VirtualCameraOptions {
  readonly hasPsram?: boolean;
}

/** A DVP camera that sees a colour gradient, or what `setNextFrame` puts in front of it. */
export class VirtualCamera implements CameraHal {
  readonly #hasPsram: boolean;
  #config: CameraConfig | undefined;
  #controls = NEUTRAL;
  #next: Shot | undefined;

  constructor({ hasPsram = true }: VirtualCameraOptions = {}) {
    this.#hasPsram = hasPsram;
  }

  get isOpen(): boolean {
    return this.#config !== undefined;
  }

  get controls(): Controls {
    return this.#controls;
  }

  /** The next capture returns these bytes, whatever the format. Later ones see the gradient. */
  setNextFrame(bytes: Uint8Array, width: u16, height: u16): void {
    this.#next = { bytes: Uint8Array.from(bytes), width, height };
  }

  init(config: CameraConfig): Result<void, HalError> {
    const { width, height, jpegQuality, usePsram } = config;
    if (this.isOpen) {
      return err("busy");
    }
    if (usePsram && !this.#hasPsram) {
      return err("invalid");
    }
    if (!FRAME_SIZES.has(`${width}x${height}`) || !accepts("quality", jpegQuality)) {
      return err("invalid");
    }
    this.#config = config;
    this.#controls = { ...NEUTRAL, quality: jpegQuality };
    return ok(undefined);
  }

  deinit(): void {
    this.#config = undefined;
  }

  async capture(into: Uint8Array): Promise<Result<CameraFrame, HalError>> {
    if (this.#config === undefined) {
      return err("invalid");
    }
    const { bytes, width, height } = this.#next ?? this.#shoot(this.#config);
    this.#next = undefined;
    if (bytes.length > into.length) {
      return err("overrun");
    }
    into.set(bytes);
    return ok({ length: bytes.length, width, height });
  }

  setControl(control: CameraControl, value: i32): Result<void, HalError> {
    if (!this.isOpen || !accepts(control, value)) {
      return err("invalid");
    }
    this.#controls = { ...this.#controls, [control]: value };
    return ok(undefined);
  }

  #shoot(config: CameraConfig): Shot {
    const { width, height, format } = config;
    return { bytes: ENCODERS[format](new Scene(config, this.#controls)), width, height };
  }
}
