import {
  type BusKind,
  type I2cError,
  type I2cHal,
  type Result,
  type SpiHal,
  type UartError,
  type UartHal,
  type u32,
  err,
  ok,
} from "@0xp/panio/hal";

import type { BoardManifest } from "#boards";

import { AttachedDevices } from "./attached-devices.ts";
import type { VirtualClock } from "./clock.ts";
import type { PinBank } from "./pins.ts";
import type {
  EmitEvent,
  UartLogLine,
  UartPort,
  UartSnapshot,
  UnmatchedHooks,
  UnmatchedI2c,
  VirtualI2cDevice,
  VirtualSpiDevice,
} from "./types.ts";

const NO_BYTES = new Uint8Array();
/** What an SPI master reads while nothing drives MISO. */
const OPEN_BUS = 0xff;
const UART_TX_CAPACITY = 4096;
const LOG_CAPACITY = 1000;

export function requireBus({ id, buses }: BoardManifest, kind: BusKind, busId: number): void {
  if (!buses[kind].some((bus) => bus.id === busId)) {
    throw new RangeError(`${id} has no ${kind}${busId}`);
  }
}

export function i2cDeviceId(busId: number, address: number): string {
  return `i2c${busId}:0x${address.toString(16).padStart(2, "0")}`;
}

function spiDeviceId(busId: number, csPinId?: number): string {
  return csPinId === undefined ? `spi${busId}` : `spi${busId}:cs${csPinId}`;
}

export class I2cBuses {
  readonly hal: I2cHal;
  readonly devices: AttachedDevices<VirtualI2cDevice>;
  readonly #board: BoardManifest;
  readonly #hooks: UnmatchedHooks;

  constructor(
    board: BoardManifest,
    pins: PinBank,
    emit: EmitEvent,
    hooks: UnmatchedHooks,
    clock: VirtualClock,
  ) {
    this.#board = board;
    this.#hooks = hooks;
    this.devices = new AttachedDevices(pins, emit, clock);
    this.hal = {
      configure: (_bus, { sda, scl }) => pins.claimForBus("i2c", "up", [sda, scl]),
      write: async ({ id }, address, data) => this.#transact(id, address, data, NO_BYTES),
      read: async ({ id }, address, into) => this.#transact(id, address, NO_BYTES, into),
      writeRead: async ({ id }, address, data, into) => this.#transact(id, address, data, into),
    };
  }

  attach(busId: number, device: VirtualI2cDevice): void {
    requireBus(this.#board, "i2c", busId);
    this.devices.attach(i2cDeviceId(busId, device.address), device);
  }

  #transact(
    busId: number,
    address: number,
    data: Uint8Array,
    into: Uint8Array,
  ): Result<void, I2cError> {
    const device = this.#select({ busId, address, data, rxLength: into.length });
    if (device === undefined) {
      return err("nack");
    }
    if (data.length > 0) {
      device.write(data);
    }
    if (into.length > 0) {
      device.read(into);
    }
    return ok(undefined);
  }

  #select(request: UnmatchedI2c): VirtualI2cDevice | undefined {
    const { busId, address, data } = request;
    const id = i2cDeviceId(busId, address);
    if (this.devices.get(id) === undefined) {
      const device = this.#hooks.onUnmatchedI2c?.({ ...request, data: Uint8Array.from(data) });
      if (device !== undefined) {
        this.attach(busId, device);
      }
    }
    return this.devices.get(id);
  }
}

export class SpiBuses {
  readonly hal: SpiHal;
  readonly devices: AttachedDevices<VirtualSpiDevice>;
  readonly #board: BoardManifest;
  readonly #pins: PinBank;
  readonly #hooks: UnmatchedHooks;
  readonly #chipSelects = new Map<number, number | undefined>();

  constructor(
    board: BoardManifest,
    pins: PinBank,
    emit: EmitEvent,
    hooks: UnmatchedHooks,
    clock: VirtualClock,
  ) {
    this.#board = board;
    this.#pins = pins;
    this.#hooks = hooks;
    this.devices = new AttachedDevices(pins, emit, clock);
    this.hal = {
      configure: ({ id }, { sck, mosi, miso, cs }) => {
        pins.claimForBus("spi", "none", [sck, mosi, cs], miso);
        this.#chipSelects.set(id, cs?.id);
      },
      write: async ({ id }, data) => this.#transact(id, data, NO_BYTES),
      transfer: async ({ id }, data, into) => this.#transact(id, data, into),
    };
  }

  /** Without `csPinId` the device is always selected, unless another one owns the active CS pin. */
  attach(busId: number, device: VirtualSpiDevice, csPinId?: number): void {
    requireBus(this.#board, "spi", busId);
    this.devices.attach(spiDeviceId(busId, csPinId), device);
  }

  #transact(busId: number, data: Uint8Array, into: Uint8Array): Result<void, never> {
    into.fill(OPEN_BUS);
    this.#select(busId, data)?.transfer(data, into);
    return ok(undefined);
  }

  #select(busId: number, data: Uint8Array): VirtualSpiDevice | undefined {
    const csPinId = this.#chipSelects.get(busId);
    const selected =
      this.devices.get(spiDeviceId(busId, csPinId)) ?? this.devices.get(spiDeviceId(busId));
    if (selected !== undefined) {
      return selected;
    }
    const { lastLowOutputPinId } = this.#pins;
    const device = this.#hooks.onUnmatchedSpi?.({
      busId,
      csPinId,
      data: Uint8Array.from(data),
      ...(lastLowOutputPinId !== undefined ? { lastLowOutputPinId } : {}),
    });
    if (device !== undefined) {
      this.attach(busId, device, csPinId);
    }
    return device;
  }
}

function wakeReaders(readers: UartPort["readers"]): void {
  for (const wake of readers) {
    wake();
  }
  readers.clear();
}

export class UartPorts {
  readonly hal: UartHal;
  readonly #board: BoardManifest;
  readonly #ports: ReadonlyMap<number, UartPort>;
  readonly #lines: UartLogLine[] = [];

  constructor(board: BoardManifest, pins: PinBank, emit: EmitEvent, nowMs: () => number) {
    this.#board = board;
    this.#ports = new Map(
      board.buses.uart.map(({ id }) => [id, { rx: [], tx: [], readers: new Set() }]),
    );
    this.hal = {
      configure: ({ id }, { tx, rx }) => {
        const port = this.#port(id);
        pins.claimForBus("uart", "up", [tx], rx);
        wakeReaders(port.readers);
        port.readers = new Set();
      },
      write: async ({ id }, data) => this.#write(id, data),
      read: async ({ id }, into) => this.#read(id, into),
      log: (message) => {
        this.#appendLine({ timestampMs: nowMs(), message });
        emit({ type: "uart_log", message });
      },
    };
  }

  inject(busId: number, bytes: Uint8Array): void {
    const { rx, readers } = this.#port(busId);
    for (const byte of bytes) {
      rx.push(byte);
    }
    wakeReaders(readers);
  }

  lines(): readonly UartLogLine[] {
    return [...this.#lines];
  }

  snapshot(): readonly UartSnapshot[] {
    return [...this.#ports].map(([busId, { tx }]) => ({ busId, tx: [...tx] }));
  }

  /** Waiting reads never settle, like sleeps of a disposed clock. */
  dispose(): void {
    for (const { readers } of this.#ports.values()) {
      readers.clear();
    }
  }

  #port(busId: number): UartPort {
    const port = this.#ports.get(busId);
    if (port === undefined) {
      throw new RangeError(`${this.#board.id} has no uart${busId}`);
    }
    return port;
  }

  #write(busId: number, data: Uint8Array): void {
    const { tx } = this.#port(busId);
    for (const byte of data) {
      tx.push(byte);
    }
    tx.splice(0, tx.length - UART_TX_CAPACITY);
  }

  async #read(busId: number, into: Uint8Array): Promise<Result<u32, UartError>> {
    const port = this.#port(busId);
    const { rx, readers } = port;
    while (rx.length === 0) {
      await new Promise<void>((resolve) => {
        readers.add(resolve);
      });
      if (port.readers !== readers) {
        return err("framing");
      }
    }
    const received = rx.splice(0, into.length);
    into.set(received);
    return ok(received.length);
  }

  #appendLine(line: UartLogLine): void {
    this.#lines.push(line);
    if (this.#lines.length > LOG_CAPACITY) {
      this.#lines.shift();
    }
  }
}
