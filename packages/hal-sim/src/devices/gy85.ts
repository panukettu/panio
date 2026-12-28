import type { DeviceHost, VirtualI2cOptions } from "../types.ts";
import { type Axes, RegisterChip, finiteAxes } from "./mpu9xxx.ts";
import { requireFinite } from "./registers.ts";

const ADXL345_POWER = 0x2d;
const ADXL345_MEASURE = 0x08;
const ADXL345_FORMAT = 0x31;
const ADXL345_FULL_RESOLUTION = 0x08;

/** Measures while POWER_CTL tells it to. */
export class VirtualADXL345 extends RegisterChip {
  readonly kind = "adxl345";
  #accel: Axes = { x: 0, y: 0, z: 1 };

  constructor({ address = 0x53 }: VirtualI2cOptions = {}) {
    super(address);
    this.registers[0x00] = 0xe5;
  }

  /** In g. */
  setAccel(x: number, y: number, z: number): void {
    this.#accel = finiteAxes(x, y, z);
  }

  snapshot() {
    return { kind: this.kind, ...this.#accel } as const;
  }

  protected measure(): void {
    if ((this.view.getUint8(ADXL345_POWER) & ADXL345_MEASURE) === 0) {
      return;
    }
    const format = this.view.getUint8(ADXL345_FORMAT);
    const range = 2 ** (format & 3);
    const isFull = (format & ADXL345_FULL_RESOLUTION) !== 0;
    const lsb = isFull ? 0.0039 : 0.0039 * range;
    const limit = isFull ? 512 * range : 512;
    const { x, y, z } = this.#accel;
    const counts = [x, y, z].map((g) => Math.min(limit - 1, Math.max(-limit, g / lsb)));
    this.storeWords(0x32, counts, true);
  }
}

const QMC5883L_CONTROL = 0x09;
const QMC5883L_CONTINUOUS = 0x01;
const QMC5883L_8_GAUSS = 0x10;
const QMC5883L_STATUS = 0x06;
const QMC5883L_DRDY = 0x01;
const QMC5883L_OVL = 0x02;

/** Words beyond the range are cut to it, with OVL in the status. */
export class VirtualQMC5883L extends RegisterChip {
  readonly kind = "qmc5883l";
  #field: Axes = { x: 0, y: 0, z: 0 };

  constructor() {
    super(0x0d);
    this.registers[0x0d] = 0xff;
  }

  /** In µT. */
  setField(x: number, y: number, z: number): void {
    this.#field = finiteAxes(x, y, z);
  }

  snapshot() {
    return { kind: this.kind, ...this.#field } as const;
  }

  protected measure(): void {
    const control = this.view.getUint8(QMC5883L_CONTROL);
    if ((control & 0x03) !== QMC5883L_CONTINUOUS) {
      return;
    }
    const scale = (control & 0x30) === QMC5883L_8_GAUSS ? 30 : 120;
    const { x, y, z } = this.#field;
    const counts = [x * scale, y * scale, z * scale];
    const overflows = counts.some((count) => count < -0x80_00 || count > 0x7f_ff);
    this.storeWords(0x00, counts, true);
    this.registers[QMC5883L_STATUS] = QMC5883L_DRDY | (overflows ? QMC5883L_OVL : 0);
  }
}

const ITG3205_POWER = 0x3e;
const ITG3205_SLEEP = 0x40;
const ITG3205_SCALE = 0x16;
const ITG3205_FULL_SCALE = 0x18;

/** Its rates are valid with FS_SEL 3 only; any other setting reads as no rotation. */
export class VirtualITG3205 extends RegisterChip {
  readonly kind = "itg3205";
  #gyro: Axes = { x: 0, y: 0, z: 0 };
  #temperatureC = 25;

  constructor({ address = 0x68 }: VirtualI2cOptions = {}) {
    super(address);
    this.registers[0x00] = 0x68;
  }

  /** In degrees per second. */
  setGyro(x: number, y: number, z: number): void {
    this.#gyro = finiteAxes(x, y, z);
  }

  setTemperature(temperatureC: number): void {
    this.#temperatureC = requireFinite("temperatureC", temperatureC);
  }

  snapshot() {
    return { kind: this.kind, ...this.#gyro, temperatureC: this.#temperatureC } as const;
  }

  protected measure(): void {
    if ((this.view.getUint8(ITG3205_POWER) & ITG3205_SLEEP) !== 0) {
      return;
    }
    const isScaled = (this.view.getUint8(ITG3205_SCALE) & 0x18) === ITG3205_FULL_SCALE;
    const scale = isScaled ? 14.375 : 0;
    const { x, y, z } = this.#gyro;
    const temperature = (this.#temperatureC - 35) * 280 - 13_200;
    this.storeWords(0x1b, [temperature, x * scale, y * scale, z * scale]);
  }
}

const CALIBRATION = 0xaa;
/** The example of the datasheet: AC1 to AC6, B1, B2, MB, MC and MD. */
const TRIMMING = [408, -72, -14_383, 32_741, 32_757, 23_153, 6190, 4, -32_768, -8711, 2868];
const [AC1 = 0, AC2 = 0, AC3 = 0, AC4 = 0, AC5 = 0, AC6 = 0, B1 = 0, B2 = 0, , MC = 0, MD = 0] =
  TRIMMING;

const CONTROL = 0xf4;
const RESULT = 0xf6;
const CONVERT_TEMPERATURE = 0x2e;
const CONVERT_PRESSURE = 0x34;
const CONVERSION_US = 4500;

/** The datasheet's compensation, with 160 per degree in `heat`. */
function heatOf(raw: number): number {
  const x1 = Math.floor(((raw - AC6) * AC5) / 2 ** 15);
  return x1 + Math.trunc((MC * 2 ** 11) / (x1 + MD));
}

function pressureOf(raw: number, heat: number): number {
  const b6 = heat - 4000;
  const square = Math.floor((b6 * b6) / 2 ** 12);
  const x3 = Math.floor((B2 * square) / 2 ** 11) + Math.floor((AC2 * b6) / 2 ** 11);
  const b3 = Math.floor((AC1 * 4 + x3 + 2) / 4);
  const slope = Math.floor((AC3 * b6) / 2 ** 13) + Math.floor((B1 * square) / 2 ** 16);
  const b4 = Math.floor((AC4 * (Math.floor((slope + 2) / 4) + 32_768)) / 2 ** 15);
  const p = Math.floor(((raw - b3) * 100_000) / b4);
  const x1 = Math.floor((Math.floor(p / 2 ** 8) ** 2 * 3038) / 2 ** 16);
  return p + Math.floor((x1 + Math.floor((-7357 * p) / 2 ** 16) + 3791) / 2 ** 4);
}

/** The smallest raw value whose reading reaches `target`. */
function rawFor(target: number, read: (raw: number) => number): number {
  let low = 0;
  let high = 0xff_ff;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (read(middle) < target) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

interface Climate {
  readonly temperatureC: number;
  readonly pressurePa: number;
}

/** Shows the result of a conversion 4.5 ms after its start. */
export class VirtualBMP085 extends RegisterChip {
  readonly kind = "bmp085";
  #host: DeviceHost | undefined;
  #climate: Climate = { temperatureC: 25, pressurePa: 101_325 };
  /** Of the last conversion. */
  #result = 0;

  constructor() {
    super(0x77);
    this.registers[0xd0] = 0x55;
    this.storeWords(CALIBRATION, TRIMMING);
  }

  connect(host: DeviceHost): void {
    this.#host = host;
  }

  /** From -40 to 85 degrees and from 30,000 to 110,000 Pa. */
  setReading({ temperatureC, pressurePa }: Climate): void {
    this.#climate = {
      temperatureC: Math.min(85, Math.max(-40, requireFinite("temperatureC", temperatureC))),
      pressurePa: Math.min(110_000, Math.max(30_000, requireFinite("pressurePa", pressurePa))),
    };
  }

  snapshot() {
    return { kind: this.kind, ...this.#climate } as const;
  }

  override write(data: Uint8Array): void {
    super.write(data);
    const [register, value] = data;
    if (register === CONTROL && value !== undefined) {
      this.#host?.schedule(CONVERSION_US, () => this.#convert(value));
    }
  }

  protected measure(): void {
    this.view.setUint16(RESULT, this.#result);
  }

  #convert(command: number): void {
    const { temperatureC, pressurePa } = this.#climate;
    const raw = rawFor(temperatureC * 160, heatOf);
    if (command === CONVERT_TEMPERATURE) {
      this.#result = raw;
    } else if (command === CONVERT_PRESSURE) {
      const heat = heatOf(raw);
      this.#result = rawFor(pressurePa, (middle) => pressureOf(middle, heat));
    }
  }
}
