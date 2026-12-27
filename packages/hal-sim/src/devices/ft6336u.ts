import { RegisterChip } from "./mpu9xxx.ts";

export interface TouchPoint {
  readonly x: number;
  readonly y: number;
}

const TOUCH_COUNT = 0x02;
/** Where the coordinates of each touch start. */
const TOUCHES = [0x03, 0x09];
const EVENT_CONTACT = 0x80;
const EVENT_NONE = 0xff;

function requireCoordinate(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 0x0f_ff) {
    throw new RangeError(`a coordinate must be an integer from 0 to 4095, not ${value}`);
  }
  return value;
}

export class VirtualFT6336U extends RegisterChip {
  readonly kind = "ft6336u";
  #touches: readonly TouchPoint[] = [];

  constructor() {
    super(0x38);
    this.registers[0xa8] = 0x11;
    this.registers[0xa3] = 0x64;
  }

  setTouch(x: number, y: number): void {
    this.setTouches({ x, y });
  }

  /** Replaces all touches. The chip tracks two at most. */
  setTouches(...touches: readonly TouchPoint[]): void {
    if (touches.length > TOUCHES.length) {
      throw new RangeError(`the panel tracks ${TOUCHES.length} touches, not ${touches.length}`);
    }
    this.#touches = touches.map(({ x, y }) => ({
      x: requireCoordinate(x),
      y: requireCoordinate(y),
    }));
  }

  release(): void {
    this.setTouches();
  }

  snapshot() {
    return { kind: this.kind, touches: this.#touches } as const;
  }

  protected measure(): void {
    this.registers[TOUCH_COUNT] = this.#touches.length;
    for (const [id, first] of TOUCHES.entries()) {
      this.registers.set(this.#encode(id), first);
    }
  }

  #encode(id: number): readonly number[] {
    const touch = this.#touches[id];
    if (touch === undefined) {
      return [EVENT_NONE, EVENT_NONE, EVENT_NONE, EVENT_NONE];
    }
    const { x, y } = touch;
    return [EVENT_CONTACT | (x >> 8), x & 0xff, (id << 4) | (y >> 8), y & 0xff];
  }
}
