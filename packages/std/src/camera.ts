import {
  type CameraConfig,
  type CameraControl,
  type CameraFrame,
  type CameraHal,
  type Hal,
  type HalError,
  type Result,
  type i32,
  err,
} from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";

export type { CameraControl, CameraFormat, CameraFrame } from "@0xp/panio/hal";

type Tuning = "width" | "height" | "format" | "jpegQuality" | "xclkHz" | "usePsram";

/**
 * `data` holds the pins Y2 to Y9. Frames are 320×240 JPEGs by default, in internal RAM. Sizes are
 * 160×120, 320×240, 400×296, 480×320, 640×480, 800×600, 1024×768, 1280×720, 1280×1024 and
 * 1600×1200. A `jpegQuality` of 0 is the best and 63 the worst; 12 by default.
 */
export type CameraOptions = Omit<CameraConfig, Tuning> & Partial<Pick<CameraConfig, Tuning>>;

const DEFAULTS: Pick<CameraConfig, Tuning> = {
  width: 320,
  height: 240,
  format: "jpeg",
  jpegQuality: 12,
  xclkHz: 20_000_000,
  usePsram: false,
};

/** An OV2640, OV3660 or OV5640 on a parallel (DVP) port. The driver detects which one it is. */
export class Camera implements HalDevice {
  readonly #config: CameraConfig;
  #hal: CameraHal | undefined;

  constructor(options: CameraOptions) {
    this.#config = { ...DEFAULTS, ...options };
  }

  attachHal({ camera }: Hal): void {
    this.detachHal();
    this.#hal = camera;
  }

  detachHal(): void {
    this.deinit();
    this.#hal = undefined;
  }

  /** Fails with `nack` when no sensor answers and with `invalid` when the settings do not fit. */
  init(): Result<void, HalError> {
    return this.#hal?.init(this.#config) ?? err("invalid");
  }

  deinit(): void {
    this.#hal?.deinit();
  }

  /**
   * Copies the next frame. `rgb565` is big-endian like a `Canvas`. A frame larger than `into` fails
   * with `overrun`.
   */
  async capture(into: Uint8Array): Promise<Result<CameraFrame, HalError>> {
    return this.#hal?.capture(into) ?? err("invalid");
  }

  /**
   * `hmirror` and `vflip` take 0 or 1, `quality` 0 to 63, `brightness`, `contrast` and `saturation`
   * -2 to 2. `init` resets them.
   */
  setControl(control: CameraControl, value: i32): Result<void, HalError> {
    return this.#hal?.setControl(control, value) ?? err("invalid");
  }
}
