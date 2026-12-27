import type { DeviceHost } from "../types.ts";

const FRAME_INTERVAL_US = 100_000;
const HEADER = [0xf4, 0xf3, 0xf2, 0xf1];
const FOOTER = [0xf8, 0xf7, 0xf6, 0xf5];
const HEAD_MARK = 0xaa;
const TAIL = [0x55, 0x00];
const BASIC = 0x02;
const ENGINEERING = 0x01;
/** The farthest gate and the energy of gates 0 to 8, for moving and stationary targets. */
const LAST_GATE = 8;
const GATES = LAST_GATE + 1;

export interface RadarTarget {
  /** 0: none, 1: moving, 2: stationary, 3: both. */
  readonly targetState: 0 | 1 | 2 | 3;
  readonly movingDistanceCm: number;
  readonly movingEnergy: number;
  readonly stationaryDistanceCm: number;
  readonly stationaryEnergy: number;
  readonly detectionDistanceCm: number;
}

const NO_TARGET: RadarTarget = {
  targetState: 0,
  movingDistanceCm: 0,
  movingEnergy: 0,
  stationaryDistanceCm: 0,
  stationaryEnergy: 0,
  detectionDistanceCm: 0,
};

export interface VirtualLD2410COptions {
  /** Sends the longer frames with the energy of every distance gate. */
  readonly engineering?: boolean;
}

/** The chip is on no bus: its TX goes to the RX of a UART. */
export interface LD2410CHost extends Pick<DeviceHost, "schedule"> {
  readonly send: (bytes: Uint8Array) => void;
}

function u16(value: number): readonly number[] {
  return [value & 0xff, value >> 8];
}

export class VirtualLD2410C {
  readonly kind = "ld2410c";
  readonly #engineering: boolean;
  #target = NO_TARGET;

  constructor({ engineering = false }: VirtualLD2410COptions = {}) {
    this.#engineering = engineering;
  }

  /** Sends a frame every 100 ms from now on. */
  connect(host: LD2410CHost): void {
    host.schedule(FRAME_INTERVAL_US, () => {
      host.send(this.frame());
      this.connect(host);
    });
  }

  /** Values left out stay as they are. */
  setTarget(change: Partial<RadarTarget>): void {
    this.#target = { ...this.#target, ...change };
  }

  snapshot() {
    return { kind: this.kind, ...this.#target } as const;
  }

  frame(): Uint8Array {
    const payload = [
      this.#engineering ? ENGINEERING : BASIC,
      HEAD_MARK,
      ...this.#report(),
      ...(this.#engineering ? this.#gates() : []),
      ...TAIL,
    ];
    return Uint8Array.from([...HEADER, ...u16(payload.length), ...payload, ...FOOTER]);
  }

  #report(): readonly number[] {
    const { targetState, movingEnergy, stationaryEnergy } = this.#target;
    return [
      targetState,
      ...u16(this.#target.movingDistanceCm),
      movingEnergy,
      ...u16(this.#target.stationaryDistanceCm),
      stationaryEnergy,
      ...u16(this.#target.detectionDistanceCm),
    ];
  }

  /** Every gate shows the energy of the target. Light level and OUT pin follow. */
  #gates(): readonly number[] {
    const { targetState, movingEnergy, stationaryEnergy } = this.#target;
    const energies = [movingEnergy, stationaryEnergy].flatMap((energy) =>
      Array.from({ length: GATES }, () => energy),
    );
    return [LAST_GATE, LAST_GATE, ...energies, 0, Number(targetState !== 0)];
  }
}
