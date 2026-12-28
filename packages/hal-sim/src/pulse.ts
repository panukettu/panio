import {
  type ClockHal,
  type HalError,
  type Pin,
  type PulseHal,
  type PulseRxConfig,
  type Result,
  err,
  ms,
  ok,
} from "@0xp/panio/hal";

type Gpio = Pin<number, "gpio">;

export interface PulseTransmission {
  readonly pin: Gpio;
  readonly tickHz: number;
  readonly carrierHz: number;
  readonly idleLevel: boolean;
  readonly pulses: Uint16Array;
}

type Responder = (frame: PulseTransmission) => Uint16Array | undefined;
type Capture = Result<number, HalError>;
interface Reader {
  readonly into: Uint16Array;
  readonly resolve: (capture: Capture) => void;
}

function copy(pulses: Uint16Array, into: Uint16Array): Capture {
  if (pulses.length > into.length) {
    return err("overrun");
  }
  into.set(pulses);
  return ok(pulses.length);
}

function validCapture(
  tickHz: number,
  { idleTicks, timeoutMs }: PulseRxConfig,
  into: Uint16Array,
): boolean {
  return (
    tickHz > 0 &&
    idleTicks > 0 &&
    idleTicks <= 0x7f_ff &&
    timeoutMs > 0 &&
    into.length > 0 &&
    into.length <= 65_535
  );
}

function validTransmission({ tickHz, pulses }: PulseTransmission): boolean {
  return (
    tickHz > 0 &&
    pulses.length > 0 &&
    pulses.length <= 65_535 &&
    pulses.every((p) => (p & 0x7f_ff) !== 0)
  );
}
export class VirtualPulse {
  readonly #clock: ClockHal;
  readonly #queues = new Map<number, Uint16Array[]>();
  readonly #readers = new Map<number, Reader>();
  readonly #loops = new Map<number, Gpio>();
  readonly #responders = new Map<number, Responder>();
  readonly sent: PulseTransmission[] = [];

  constructor(clock: ClockHal) {
    this.#clock = clock;
  }

  readonly hal: PulseHal = {
    tx: async (pin, tickHz, carrierHz, idleLevel, pulses) =>
      this.#transmit({ pin, tickHz, carrierHz, idleLevel, pulses: new Uint16Array(pulses) }, false),
    rx: async (pin, tickHz, _idle, config, into) => this.#receive(pin, tickHz, config, into),
    txRx: async (pin, tickHz, idleLevel, pulses, config, into) => {
      if (!validCapture(tickHz, config, into)) {
        return err("invalid");
      }
      const result = this.#transmit(
        { pin, tickHz, carrierHz: 0, idleLevel, pulses: new Uint16Array(pulses) },
        true,
      );
      return result.ok ? this.#receive(pin, tickHz, config, into) : result;
    },
  };

  loopback(from: Gpio, to: Gpio = from): void {
    this.#loops.set(from.id, to);
  }

  respond(pin: Gpio, responder: Responder): void {
    this.#responders.set(pin.id, responder);
  }

  inject(pin: Gpio, pulses: Uint16Array): void {
    const reader = this.#readers.get(pin.id);
    if (reader) {
      this.#readers.delete(pin.id);
      reader.resolve(copy(pulses, reader.into));
      return;
    }
    const queue = this.#queues.get(pin.id) ?? [];
    queue.push(new Uint16Array(pulses));
    this.#queues.set(pin.id, queue);
  }

  #transmit(frame: PulseTransmission, reply: boolean): Result<void, HalError> {
    const { pin, pulses } = frame;
    if (!validTransmission(frame)) {
      return err("invalid");
    }
    if (this.#readers.has(pin.id)) {
      return err("busy");
    }
    this.sent.push(frame);
    const target = this.#loops.get(pin.id);
    const response = reply ? this.#responders.get(pin.id)?.(frame) : undefined;
    if (response) {
      this.inject(pin, response);
    } else if (target) {
      this.inject(target, pulses);
    }
    return ok(undefined);
  }

  async #receive(
    pin: Gpio,
    tickHz: number,
    config: PulseRxConfig,
    into: Uint16Array,
  ): Promise<Capture> {
    if (!validCapture(tickHz, config, into)) {
      return err("invalid");
    }
    if (this.#readers.has(pin.id)) {
      return err("busy");
    }
    const next = this.#queues.get(pin.id)?.shift();
    if (next) {
      return copy(next, into);
    }
    return new Promise<Capture>((resolve) => {
      const reader = { into, resolve };
      this.#readers.set(pin.id, reader);
      void this.#expire(pin.id, reader, config.timeoutMs);
    });
  }

  async #expire(id: number, reader: Reader, timeoutMs: number): Promise<void> {
    await this.#clock.sleep(ms(timeoutMs));
    if (this.#readers.get(id) === reader) {
      this.#readers.delete(id);
      reader.resolve(err("timeout"));
    }
  }
}
