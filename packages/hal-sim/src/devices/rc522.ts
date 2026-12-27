import type { DeviceHost, VirtualSpiDevice } from "../types.ts";

const COMMAND = 0x01;
const IRQS = 0x04;
const ERRORS = 0x06;
const FIFO = 0x09;
const FIFO_LEVEL = 0x0a;
const BIT_FRAMING = 0x0d;
const ANTENNA = 0x14;
const MODULATION = 0x15;
const TIMER_MODE = 0x2a;
const VERSION = 0x37;

const SOFT_RESET = 0x0f;
const TRANSCEIVE = 0x0c;
const START = 0x80;
const FLUSH = 0x80;
const ANTENNA_ON = 0x03;
const FULL_ASK = 0x40;
const TIMER_AUTO = 0x80;
const RECEIVED = 0x20;
const TIMED_OUT = 0x01;

const REQUEST = [0x26];
const ANTICOLLISION = [0x93, 0x20];
const CASCADE_TAG = 0x88;
const UID_LENGTHS: readonly number[] = [4, 7, 10];

const ANSWER_US = 500;
const CARRIER_HZ = 13_560_000;

function isFrame(sent: readonly number[], frame: readonly number[]): boolean {
  return sent.length === frame.length && sent.every((byte, index) => byte === frame[index]);
}

/** REQA is a short frame of 7 bits. */
function isRequest(sent: readonly number[], bits: number): boolean {
  return bits === 7 && isFrame(sent, REQUEST);
}

function isAnticollision(sent: readonly number[], bits: number): boolean {
  return bits === 0 && isFrame(sent, ANTICOLLISION);
}

/** What a card sends in the first round of the anticollision, with its check byte. */
function firstCascade(uid: readonly number[]): readonly number[] {
  const [a = 0, b = 0, c = 0, d = 0] = uid.length === 4 ? uid : [CASCADE_TAG, ...uid];
  return [a, b, c, d, a ^ b ^ c ^ d];
}

/** MFRC522 with the ISO 14443 A states IDLE and READY of one card. */
export class VirtualRC522 implements VirtualSpiDevice {
  readonly kind = "rc522";
  readonly #registers = new Uint8Array(64);
  #host: DeviceHost | undefined;
  #fifo: number[] = [];
  #uid: readonly number[] | undefined;
  #isReady = false;
  /** Outdates answers to earlier exchanges. */
  #exchanges = 0;

  constructor() {
    this.#reset();
  }

  connect(host: DeviceHost): void {
    this.#host = host;
  }

  /** `uid` has 4, 7 or 10 bytes. Replaces the card at the reader. */
  presentCard(uid: readonly number[]): void {
    const areBytes = uid.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 0xff);
    if (!areBytes || !UID_LENGTHS.includes(uid.length)) {
      throw new RangeError(`a UID has 4, 7 or 10 bytes, not [${uid.join(", ")}]`);
    }
    this.#uid = [...uid];
    this.#isReady = false;
  }

  removeCard(): void {
    this.#uid = undefined;
    this.#isReady = false;
  }

  snapshot() {
    return { kind: this.kind, uid: this.#uid } as const;
  }

  /** The top bit of an address selects reading. Each address is answered in the next byte. */
  transfer(data: Uint8Array, into: Uint8Array): void {
    const [address = 0] = data;
    if ((address & 0x80) === 0) {
      for (const value of data.subarray(1)) {
        this.#write(address >> 1, value);
      }
      return;
    }
    for (let i = 1; i < into.length; i += 1) {
      into[i] = this.#read(((data[i - 1] ?? 0) >> 1) & 0x3f);
    }
  }

  #read(register: number): number {
    if (register === FIFO) {
      return this.#fifo.shift() ?? 0;
    }
    return register === FIFO_LEVEL ? this.#fifo.length : this.#register(register);
  }

  #write(register: number, value: number): void {
    switch (register) {
      case FIFO: {
        this.#fifo.push(value);
        break;
      }
      case FIFO_LEVEL: {
        this.#fifo = (value & FLUSH) === 0 ? this.#fifo : [];
        break;
      }
      case IRQS: {
        const irqs = this.#register(IRQS);
        this.#registers[IRQS] = (value & 0x80) === 0 ? irqs & ~value : irqs | value;
        break;
      }
      default: {
        this.#registers[register] = value;
        this.#execute(register, value);
      }
    }
  }

  #execute(register: number, value: number): void {
    if (register === COMMAND) {
      this.#exchanges += 1;
      if ((value & 0x0f) === SOFT_RESET) {
        this.#reset();
      }
    }
    const isStart = register === BIT_FRAMING && (value & START) !== 0;
    if (isStart && this.#register(COMMAND) === TRANSCEIVE) {
      this.#transceive(value & 0x07);
    }
  }

  #reset(): void {
    this.#registers.fill(0);
    this.#registers[COMMAND] = 0x20;
    this.#registers[ANTENNA] = 0x80;
    this.#registers[VERSION] = 0x92;
    this.#fifo = [];
  }

  #transceive(bits: number): void {
    const sent = this.#fifo;
    this.#fifo = [];
    this.#registers[ERRORS] = 0;
    const isHeard =
      (this.#register(ANTENNA) & ANTENNA_ON) === ANTENNA_ON &&
      (this.#register(MODULATION) & FULL_ASK) !== 0;
    const answer = isHeard ? this.#answer(sent, bits) : undefined;
    if (answer !== undefined) {
      this.#finish(ANSWER_US, RECEIVED, answer);
    } else if ((this.#register(TIMER_MODE) & TIMER_AUTO) !== 0) {
      this.#finish(this.#timeoutUs(), TIMED_OUT, []);
    }
  }

  /** A card leaves READY without an answer when it gets anything but the next step. */
  #answer(sent: readonly number[], bits: number): readonly number[] | undefined {
    const uid = this.#uid;
    const isNextStep = this.#isReady ? isAnticollision(sent, bits) : isRequest(sent, bits);
    if (uid === undefined || !isNextStep) {
      this.#isReady = false;
      return undefined;
    }
    if (this.#isReady) {
      return firstCascade(uid);
    }
    this.#isReady = true;
    return [uid.length === 4 ? 0x04 : 0x44, 0x00];
  }

  #timeoutUs(): number {
    const prescaler = ((this.#register(TIMER_MODE) & 0x0f) << 8) | this.#register(0x2b);
    const reload = (this.#register(0x2c) << 8) | this.#register(0x2d);
    return ((2 * prescaler + 1) * (reload + 1) * 1e6) / CARRIER_HZ;
  }

  #finish(delayUs: number, irq: number, answer: readonly number[]): void {
    const exchange = this.#exchanges;
    this.#host?.schedule(delayUs, () => {
      if (exchange === this.#exchanges) {
        this.#fifo = [...answer];
        this.#registers[IRQS] = this.#register(IRQS) | irq;
      }
    });
  }

  #register(register: number): number {
    return this.#registers[register] ?? 0;
  }
}
