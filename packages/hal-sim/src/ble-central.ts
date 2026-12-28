import {
  type BleAddress,
  type BleCentralHal,
  type BleError,
  type BleScanResult,
  type Result,
  asI8,
  asU16,
  asU8,
  err,
  ok,
} from "@0xp/panio/hal";

import type { DeviceHost } from "./types.ts";

const UUID = /^(?:[0-9a-f]{4}|[0-9a-f]{32})$/u;
const NAME_BYTES = 31;
/** What fits one packet at the MTU of the firmware. */
const MAX_WRITE_BYTES = 252;
const NO_TIMEOUT = 0xff_ff_ff_ff;
const ADDRESS_BYTES = 6;
const MAX_ADDRESS_TYPE = 3;

type GattBytes = readonly number[] | Uint8Array;
type Received = Result<number, BleError>;

export interface VirtualGattCharacteristic {
  readonly uuid: string;
  /** What a read returns until the central writes. Empty by default. */
  readonly value?: GattBytes;
  /** What the central may do. Only `read` is on by default. */
  readonly read?: boolean;
  readonly write?: boolean;
  readonly notify?: boolean;
  readonly onWrite?: (data: Uint8Array) => void;
}

export interface VirtualGattService {
  readonly uuid: string;
  readonly characteristics: readonly VirtualGattCharacteristic[];
}

export interface VirtualGattPeripheral {
  readonly addr: BleAddress;
  /** 0, a public address, by default. */
  readonly addrType?: number;
  readonly name?: string;
  /** -60 dBm by default. */
  readonly rssi?: number;
  readonly services?: readonly VirtualGattService[];
}

interface GattEntry {
  readonly service: string;
  readonly uuid: string;
  readonly spec: VirtualGattCharacteristic;
  value: Uint8Array;
}

interface Peripheral {
  readonly key: string;
  readonly advertisement: BleScanResult;
  readonly entries: readonly GattEntry[];
}

interface Listener {
  readonly entry: GattEntry;
  readonly into: Uint8Array;
  readonly resolve: (result: Received) => void;
}

/** A scan, or a connection attempt to a peripheral out of range. */
interface Attempt {
  readonly kind: "scan" | "connect";
  readonly end: () => void;
}

function normalize(uuid: string): string {
  return uuid.replaceAll("-", "").toLowerCase();
}

function requireUuid(uuid: string): string {
  const normalized = normalize(uuid);
  if (!UUID.test(normalized)) {
    throw new TypeError(`${uuid} is not a 16-bit or 128-bit UUID`);
  }
  return normalized;
}

function isWithin(value: number, max: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= max;
}

function copyAddress(addr: BleAddress): BleAddress {
  return [...addr];
}

function requireAddress(addr: BleAddress, addrType: number): BleAddress {
  const isAddress = addr.length === ADDRESS_BYTES && addr.every((byte) => isWithin(byte, 0xff));
  if (!isAddress || !isWithin(addrType, MAX_ADDRESS_TYPE)) {
    throw new RangeError(`${addressKey(addr, addrType)} is not a BLE address and its type`);
  }
  return copyAddress(addr);
}

function addressKey(addr: BleAddress, addrType: number): string {
  return `${addr.join(":")}/${addrType}`;
}

/** Never splits a character. */
function cutName(name: string): string {
  const { read } = new TextEncoder().encodeInto(name, new Uint8Array(NAME_BYTES));
  return name.slice(0, read);
}

function createEntries({ uuid, characteristics }: VirtualGattService): GattEntry[] {
  const service = requireUuid(uuid);
  return characteristics.map((spec) => ({
    service,
    uuid: requireUuid(spec.uuid),
    spec,
    value: Uint8Array.from(spec.value ?? []),
  }));
}

function createPeripheral(peripheral: VirtualGattPeripheral): Peripheral {
  const { addrType = 0, name = "", rssi = -60, services = [] } = peripheral;
  const addr = requireAddress(peripheral.addr, addrType);
  return {
    key: addressKey(addr, addrType),
    advertisement: { addr, addrType: asU8(addrType), rssi: asI8(rssi), name: cutName(name) },
    entries: services.flatMap(createEntries),
  };
}

function copyInto(into: Uint8Array, value: Uint8Array): Received {
  into.set(value.subarray(0, into.length));
  return value.length > into.length ? err("buffer_overflow") : ok(asU16(value.length));
}

/** The app as a central, among peripherals that are always in range. */
export class VirtualBleCentral implements BleCentralHal {
  readonly #host: Pick<DeviceHost, "schedule">;
  readonly #peripherals = new Map<string, Peripheral>();
  #linked: Peripheral | undefined;
  /** The operation that runs, unless it only waits for a notification. */
  #running: object | undefined;
  #attempt: Attempt | undefined;
  #listener: Listener | undefined;

  constructor(host: Pick<DeviceHost, "schedule">) {
    this.#host = host;
  }

  /** Replaces the peripheral with the same address, which stays connected as it was. */
  addPeripheral(peripheral: VirtualGattPeripheral): void {
    const added = createPeripheral(peripheral);
    this.#peripherals.set(added.key, added);
  }

  /**
   * The connected peripheral notifies the app. Returns whether the app received it: like on a board,
   * a notification is lost unless the app is waiting for it.
   */
  pushNotification(serviceUuid: string, charUuid: string, data: GattBytes): boolean {
    const entry = this.#find(requireUuid(serviceUuid), requireUuid(charUuid));
    const listener = this.#listener;
    if (listener === undefined || listener.entry !== entry) {
      return false;
    }
    this.#finish(copyInto(listener.into, Uint8Array.from(data)));
    return true;
  }

  async scan(durationMs: number, cap: number): Promise<Result<readonly BleScanResult[], BleError>> {
    return this.#exclusively(async () => {
      await this.#wait("scan", durationMs);
      const found = [...this.#peripherals.values()].slice(0, asU8(cap));
      return ok(
        found.map(({ advertisement }) => ({
          ...advertisement,
          addr: copyAddress(advertisement.addr),
        })),
      );
    });
  }

  async connect(
    addr: BleAddress,
    addrType: number,
    timeoutMs: number,
  ): Promise<Result<void, BleError>> {
    if (!isWithin(addrType, MAX_ADDRESS_TYPE)) {
      return err("io_error");
    }
    return this.#exclusively(async () => {
      if (this.#linked !== undefined) {
        return err("busy");
      }
      const peripheral = this.#peripherals.get(addressKey(addr, addrType));
      if (peripheral === undefined) {
        await this.#wait("connect", timeoutMs);
        return err("not_connected");
      }
      this.#linked = peripheral;
      return ok(undefined);
    });
  }

  /** Also stands for a peripheral that goes away. Like on a board, a scan goes on. */
  disconnect(): void {
    if (this.#attempt?.kind === "connect") {
      this.#attempt.end();
    }
    this.#linked = undefined;
    this.#finish(err("not_connected"));
  }

  /** What a reset of the board does. A scan ends early, with what it has found. */
  reset(): void {
    this.disconnect();
    this.#attempt?.end();
  }

  isConnected(): boolean {
    return this.#linked !== undefined;
  }

  async gattRead(serviceUuid: string, charUuid: string, into: Uint8Array): Promise<Received> {
    return this.#withEntry(serviceUuid, charUuid, ({ spec, value }) =>
      spec.read === false ? err("io_error") : copyInto(into, value),
    );
  }

  async gattWrite(
    serviceUuid: string,
    charUuid: string,
    data: Uint8Array,
    withResponse: boolean,
  ): Promise<Result<void, BleError>> {
    return this.#withEntry(serviceUuid, charUuid, (entry) => {
      if (data.length > MAX_WRITE_BYTES) {
        return err("buffer_overflow");
      }
      if (entry.spec.write !== true) {
        // Without a response, nobody tells the central that its write was refused.
        return withResponse ? err("io_error") : ok(undefined);
      }
      entry.value = Uint8Array.from(data);
      entry.spec.onWrite?.(Uint8Array.from(data));
      return ok(undefined);
    });
  }

  async gattSubscribe(
    serviceUuid: string,
    charUuid: string,
    into: Uint8Array,
    timeoutMs: number,
  ): Promise<Received> {
    if (this.#listener !== undefined) {
      return err("busy");
    }
    const waiting = await this.#withEntry(serviceUuid, charUuid, (entry) => {
      if (entry.spec.notify !== true) {
        return err("io_error");
      }
      const received = new Promise<Received>((resolve) => {
        this.#listen({ entry, into, resolve }, timeoutMs);
      });
      // In an object, because a bare promise would keep the central busy until it settles.
      return ok({ received });
    });
    return waiting.ok ? waiting.value.received : waiting;
  }

  #listen(listener: Listener, timeoutMs: number): void {
    this.#listener = listener;
    if (timeoutMs !== NO_TIMEOUT) {
      this.#host.schedule(timeoutMs * 1000, () => {
        if (this.#listener === listener) {
          this.#finish(err("io_error"));
        }
      });
    }
  }

  #finish(result: Received): void {
    this.#listener?.resolve(result);
    this.#listener = undefined;
  }

  #find(service: string, uuid: string): GattEntry | undefined {
    return this.#linked?.entries.find((entry) => entry.service === service && entry.uuid === uuid);
  }

  async #withEntry<T>(
    serviceUuid: string,
    charUuid: string,
    use: (entry: GattEntry) => Result<T, BleError>,
  ): Promise<Result<T, BleError>> {
    return this.#exclusively(async () => {
      const [service, uuid] = [normalize(serviceUuid), normalize(charUuid)];
      if (!UUID.test(service) || !UUID.test(uuid)) {
        return err("invalid_uuid");
      }
      await Promise.resolve();
      if (this.#linked === undefined) {
        return err("not_connected");
      }
      const entry = this.#find(service, uuid);
      return entry === undefined ? err("invalid_uuid") : use(entry);
    });
  }

  async #exclusively<T>(
    operation: () => Promise<Result<T, BleError>>,
  ): Promise<Result<T, BleError>> {
    if (this.#running !== undefined) {
      return err("busy");
    }
    this.#running = operation;
    try {
      return await operation();
    } finally {
      if (this.#running === operation) {
        this.#running = undefined;
      }
    }
  }

  /** The next operation can start as soon as the attempt ends. */
  async #wait(kind: Attempt["kind"], timeoutMs: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const end = (): void => {
        if (this.#attempt?.end !== end) {
          return;
        }
        this.#attempt = undefined;
        this.#running = undefined;
        resolve();
      };
      this.#attempt = { kind, end };
      this.#host.schedule(timeoutMs * 1000, end);
    });
  }
}
