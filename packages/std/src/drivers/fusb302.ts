import {
  type I2cBusRef,
  type I2cError,
  type Result,
  type u8,
  type u16,
  err,
  ms,
  ok,
} from "@0xp/panio/hal";

import type { DeviceSession } from "../bus.ts";
import type { I2cDeviceOptions } from "../types.ts";
import { PowerDevice } from "./chargers.ts";

export type FUSB302Options = I2cDeviceOptions;
export type Fusb302Error = I2cError | "invalid" | "wrong_chip_id" | "framing" | "rejected";
export type CcOrientation = 0 | 1 | 2;
export interface FixedPdo {
  readonly index: u8;
  readonly voltageMv: u16;
  readonly currentMa: u16;
}

interface Message {
  readonly type: number;
  readonly count: number;
  readonly data: DataView;
}
type Register = readonly [number, number];

const AUTO_CRC = 0x24;
const RX_FLUSH: Register = [0x07, 0x04];
const STARTUP: readonly Register[] = [
  [0x0c, 1],
  [0x0b, 15],
  [0x03, AUTO_CRC],
  [0x09, 7],
  [0x06, 0x40],
];
const SOURCE_CAPS = 1;
const ACCEPT = 3;
const PS_RDY = 6;

function decodePdos({ data, count }: Message): FixedPdo[] {
  const fixed: FixedPdo[] = [];
  for (let i = 0; i < count; i += 1) {
    const pdo = data.getUint32(i * 4, true);
    if (pdo >>> 30 === 0) {
      fixed.push({
        index: i + 1,
        voltageMv: ((pdo >>> 10) & 1023) * 50,
        currentMa: (pdo & 1023) * 10,
      });
    }
  }
  return fixed;
}

function request(index: u8, currentMa: u16, id: number): Uint8Array {
  const current = currentMa / 10;
  const rdo = (index << 28) | (current << 10) | current;
  const bytes = Uint8Array.of(
    0x43,
    0x12,
    0x12,
    0x12,
    0x13,
    0x86,
    0x42,
    0x10 | (id << 1),
    0,
    0,
    0,
    0,
    0xff,
    0x14,
    0xfe,
    0xa1,
  );
  new DataView(bytes.buffer).setUint32(8, rdo, true);
  return bytes;
}

function matches(message: Message, type: number): boolean {
  return message.type === type && (type === SOURCE_CAPS ? message.count > 0 : message.count === 0);
}

function orientation(cc1: number, cc2: number): CcOrientation {
  if (cc1 === cc2) {
    return 0;
  }
  return cc1 > cc2 ? 1 : 2;
}

export class FUSB302 extends PowerDevice {
  #messageId = 0;

  constructor(bus: I2cBusRef, options: I2cDeviceOptions) {
    super(bus, options, 0x22);
  }

  async init(): Promise<Result<void, Fusb302Error>> {
    return this.queue.run(async (session): Promise<Result<void, Fusb302Error>> => {
      const id = await this.registers(session, 1, 1);
      if (!id.ok) {
        return id;
      }
      if ((id.value.getUint8(0) & 0xf0) !== 0x90) {
        return err("wrong_chip_id");
      }
      if (!session.attached) {
        return err("bus_error");
      }
      this.#messageId = 0;
      return this.#configure(session, STARTUP);
    });
  }

  async #configure(
    session: DeviceSession,
    settings: readonly Register[],
  ): Promise<Result<void, I2cError>> {
    for (const [reg, value] of settings) {
      const status = await this.send(session, Uint8Array.of(reg, value));
      if (!status.ok) {
        return status;
      }
    }
    return ok(undefined);
  }

  async #measure(session: DeviceSession, cc: 1 | 2): Promise<Result<number, I2cError>> {
    const sent = await this.send(session, Uint8Array.of(2, 3 | (cc << 2)));
    if (!sent.ok) {
      return sent;
    }
    await session.hal.clock.sleep(ms(1));
    const level = await this.registers(session, 0x40, 1);
    return level.ok ? ok(level.value.getUint8(0) & 3) : level;
  }

  async detectCc(): Promise<Result<CcOrientation, I2cError>> {
    return this.queue.run(async (session) => {
      const cc1 = await this.#measure(session, 1);
      if (!cc1.ok) {
        return cc1;
      }
      const cc2 = await this.#measure(session, 2);
      if (!cc2.ok) {
        return cc2;
      }
      const cc = orientation(cc1.value, cc2.value);
      const configured = await this.#configure(session, [
        [2, 3 | (cc << 2)],
        RX_FLUSH,
        [3, AUTO_CRC | cc],
      ]);
      return configured.ok ? ok(cc) : configured;
    });
  }

  async readCapabilities(): Promise<Result<readonly FixedPdo[], Fusb302Error>> {
    return this.queue.run(async (session) => {
      const message = await this.#waitFor(session, SOURCE_CAPS);
      return message.ok ? ok(decodePdos(message.value)) : message;
    });
  }

  async requestPdo(index: u8, maxCurrentMa: u16): Promise<Result<void, Fusb302Error>> {
    if (
      !Number.isInteger(index) ||
      index < 1 ||
      index > 7 ||
      maxCurrentMa < 10 ||
      maxCurrentMa > 10_230 ||
      maxCurrentMa % 10 !== 0
    ) {
      return err("invalid");
    }
    return this.queue.run(async (session) => {
      const sent = await this.send(session, request(index, maxCurrentMa, this.#messageId));
      if (!sent.ok) {
        return sent;
      }
      if (!session.attached) {
        return err("bus_error");
      }
      this.#messageId = (this.#messageId + 1) & 7;
      const accept = await this.#waitFor(session, ACCEPT);
      if (!accept.ok) {
        return accept;
      }
      const ready = await this.#waitFor(session, PS_RDY);
      return ready.ok ? ok(undefined) : ready;
    });
  }

  async #waitFor(session: DeviceSession, type: number): Promise<Result<Message, Fusb302Error>> {
    for (let i = 0; i < 120; i += 1) {
      const status = await this.registers(session, 0x41, 1);
      if (!status.ok) {
        return status;
      }
      const reply = await this.#next(session, status.value.getUint8(0));
      if (!reply.ok) {
        return reply;
      }
      if (reply.value !== undefined && matches(reply.value, type)) {
        return ok(reply.value);
      }
    }
    return err("timeout");
  }

  async #next(
    session: DeviceSession,
    status: number,
  ): Promise<Result<Message | undefined, Fusb302Error>> {
    if ((status & 0x20) !== 0) {
      await session.hal.clock.sleep(ms(5));
      return ok(undefined);
    }
    const status0 = await this.registers(session, 0x40, 1);
    if (!status0.ok) {
      return status0;
    }
    return (status0.value.getUint8(0) & 0x10) === 0
      ? this.#framing(session)
      : this.#receive(session);
  }

  async #framing(session: DeviceSession): Promise<Result<never, Fusb302Error>> {
    const flushed = await this.send(session, Uint8Array.from(RX_FLUSH));
    return flushed.ok ? err("framing") : flushed;
  }

  async #receive(session: DeviceSession): Promise<Result<Message, Fusb302Error>> {
    const head = await this.registers(session, 0x43, 3);
    if (!head.ok) {
      return head;
    }
    const header = head.value.getUint16(1, true);
    if ((head.value.getUint8(0) & 0xe0) !== 0xe0 || (header & 0x80_00) !== 0) {
      return this.#framing(session);
    }
    const count = (header >> 12) & 7;
    const body = await this.registers(session, 0x43, 4 * count + 4);
    if (!body.ok) {
      return body;
    }
    return messageResult({ type: header & 31, count, data: body.value });
  }
}

function messageResult(message: Message): Result<Message, Fusb302Error> {
  const { count, type } = message;
  if (count === 0 && (type === 4 || type === 12)) {
    return err("rejected");
  }
  return ok(message);
}
