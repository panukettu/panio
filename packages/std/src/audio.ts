import {
  type AudioConfig,
  type AudioHal,
  type Hal,
  type HalError,
  type Result,
  type u8,
  err,
} from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";

export interface AudioInputConfig extends AudioConfig {
  readonly mode: "i2s_rx" | "pdm_rx";
}

export type AudioOutputConfig = Omit<AudioConfig, "mode">;

class AudioDevice<Config extends AudioConfig> implements HalDevice {
  protected readonly slot: u8;
  readonly #config: AudioConfig;
  #hal: AudioHal | undefined;
  protected session: AudioHal | undefined;

  constructor(slot: u8, config: Config) {
    this.slot = slot;
    this.#config = config;
  }

  attachHal({ audio }: Hal): void {
    this.close();
    this.#hal = audio;
  }

  detachHal(): void {
    this.close();
    this.#hal = undefined;
  }

  open(): Result<void, HalError> {
    if (!this.#hal) {
      return err("invalid");
    }
    if (this.session) {
      return err("busy");
    }
    const result = this.#hal.open(this.slot, this.#config);
    if (result.ok) {
      this.session = this.#hal;
    }
    return result;
  }

  close(): void {
    this.session?.close(this.slot);
    this.session = undefined;
  }
}

export class AudioInput extends AudioDevice<AudioInputConfig> {
  async read(samples: Int16Array): Promise<Result<void, HalError>> {
    return this.session ? this.session.read(this.slot, samples) : err("invalid");
  }
}

export class AudioOutput extends AudioDevice<AudioConfig> {
  constructor(slot: u8, config: AudioOutputConfig) {
    super(slot, { ...config, mode: "i2s_tx" });
  }

  async write(samples: Int16Array): Promise<Result<void, HalError>> {
    return this.session ? this.session.write(this.slot, samples) : err("invalid");
  }
}
