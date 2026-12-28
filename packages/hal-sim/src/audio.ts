import {
  type AudioConfig,
  type AudioHal,
  type HalError,
  type Result,
  err,
  ok,
} from "@0xp/panio/hal";

export type PcmSource = (frame: number, channel: number, config: AudioConfig) => number;

interface Stream {
  readonly config: AudioConfig;
  frame: number;
}

function validPins({ clkPin, wsPin, dataPin, mode }: AudioConfig): boolean {
  if (clkPin.id === dataPin.id) {
    return false;
  }
  if (mode === "pdm_rx") {
    return true;
  }
  return wsPin !== undefined && wsPin.id !== dataPin.id && wsPin.id !== clkPin.id;
}

function validFormat({ sampleRateHz, channels, mode }: AudioConfig): boolean {
  return (
    Number.isInteger(sampleRateHz) &&
    sampleRateHz > 0 &&
    (channels === 1 || (channels === 2 && mode !== "pdm_rx"))
  );
}

function validBuffer(samples: Int16Array, channels: number): boolean {
  return samples.length > 0 && samples.length <= 65_535 && samples.length % channels === 0;
}

export class VirtualAudio {
  readonly #streams = new Map<number, Stream>();
  readonly #inputs = new Map<number, PcmSource>();
  readonly #recordings = new Map<number, number[]>();

  readonly hal: AudioHal = {
    open: (slot, config) => this.#open(slot, config),
    close: (slot) => {
      this.#streams.delete(slot);
    },
    read: async (slot, samples) => this.#read(slot, samples),
    write: async (slot, samples) => this.#write(slot, samples),
  };

  setInput(slot: number, source: PcmSource): void {
    this.#inputs.set(slot, source);
  }

  output(slot: number): Int16Array {
    return Int16Array.from(this.#recordings.get(slot) ?? []);
  }

  #open(slot: number, config: AudioConfig): Result<void, HalError> {
    if ((slot !== 0 && slot !== 1) || !validFormat(config) || !validPins(config)) {
      return err("invalid");
    }
    if (this.#streams.has(slot)) {
      return err("busy");
    }
    this.#streams.set(slot, { config, frame: 0 });
    if (config.mode === "i2s_tx") {
      this.#recordings.set(slot, []);
    }
    return ok(undefined);
  }

  #read(slot: number, samples: Int16Array): Result<void, HalError> {
    const stream = this.#streams.get(slot);
    if (
      !stream ||
      stream.config.mode === "i2s_tx" ||
      !validBuffer(samples, stream.config.channels)
    ) {
      return err("invalid");
    }
    const { config } = stream;
    const source = this.#inputs.get(slot);
    for (let i = 0; i < samples.length; i += 1) {
      const frame = stream.frame + Math.floor(i / config.channels);
      samples[i] = source?.(frame, i % config.channels, config) ?? 0;
    }
    stream.frame += samples.length / config.channels;
    return ok(undefined);
  }

  #write(slot: number, samples: Int16Array): Result<void, HalError> {
    const stream = this.#streams.get(slot);
    if (stream?.config.mode !== "i2s_tx" || !validBuffer(samples, stream.config.channels)) {
      return err("invalid");
    }
    const recording = this.#recordings.get(slot);
    for (const sample of samples) {
      recording?.push(sample);
    }
    return ok(undefined);
  }
}
