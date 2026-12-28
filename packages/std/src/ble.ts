import {
  type BleCharSpec,
  type BleConfig,
  type BleError,
  type BleRef,
  type BleValue,
  type BleValueOf,
  type BleValueType,
  type EventEmitter,
  type EventSource,
  type Hal,
  type Result,
  type bool,
  createEventSource,
  err,
} from "@0xp/panio/hal";

import type {
  BleCharConfig,
  BleCharConfigs,
  BleChars,
  BleLink,
  BleOptions,
  BoundBleChar,
  HalDevice,
} from "./types.ts";

export type { BleError, BleValueOf, BleValueType } from "@0xp/panio/hal";
export type {
  BleCharConfig,
  BleCharConfigs,
  BleCharacteristic,
  BleChars,
  BleOptions,
} from "./types.ts";

const MAX_CHARS = 16;
const ZERO: { readonly [T in BleValueType]: BleValueOf<T> } = {
  bool: false,
  u32: 0,
  i32: 0,
  f32: 0,
  text: "",
  bytes: [],
};

function isValueOf<T extends BleValueType>(type: T, value: BleValue): value is BleValueOf<T> {
  return type === "bytes" ? Array.isArray(value) : typeof value === typeof ZERO[type];
}

function snapshot<T extends BleValueType>(
  type: T,
  value: BleValue,
  maxLength: number,
): BleValueOf<T> {
  const copy = Array.isArray(value)
    ? value.slice(0, maxLength).map((byte: number) => byte & 0xff)
    : value;
  if (!isValueOf(type, copy)) {
    throw new TypeError(`expected a BLE ${type} value`);
  }
  return copy;
}

function byteLength({ type, maxLength = 20 }: BleCharConfig): number {
  if (type !== "text" && type !== "bytes") {
    return type === "bool" ? 1 : 4;
  }
  if (!Number.isInteger(maxLength) || maxLength < 1 || maxLength > 244) {
    throw new RangeError("BLE maxLength must be an integer from 1 to 244");
  }
  return maxLength;
}

function describeChar(config: BleCharConfig, id: number, service: string): BleCharSpec {
  const { uuid, type, service: serviceUuid = service } = config;
  const { read = true, write = false, notify = false } = config;
  return { id, serviceUuid, uuid, type, maxLength: byteLength(config), read, write, notify };
}

function describeChars(configs: BleCharConfigs, service: string): BleCharSpec[] {
  const chars = Object.values(configs);
  if (chars.length > MAX_CHARS) {
    throw new RangeError(`BLE supports at most ${MAX_CHARS} characteristics`);
  }
  const specs = chars.map((config, id) => describeChar(config, id, service));
  let total = 0;
  for (const { maxLength } of specs) {
    total += maxLength;
  }
  if (total > 1024) {
    throw new RangeError("BLE characteristic values exceed 1024 bytes");
  }
  return specs;
}

function frameSize(value: BleValue): number {
  return Array.isArray(value) ? value.length + 3 : 0;
}

interface WriteQueue<T extends BleValue> {
  readonly pending: T[];
  draining: boolean;
}

function clearWrites(queue: WriteQueue<BleValue>, link: BleLink): void {
  for (const pending of queue.pending) {
    link.pendingBytes -= frameSize(pending);
  }
  queue.pending.length = 0;
  queue.draining = false;
}

async function drainWrites<T extends BleValue>(
  queue: WriteQueue<T>,
  emit: EventEmitter<T>["emit"],
  link: BleLink,
) {
  const { generation } = link;
  queue.draining = true;
  try {
    while (link.generation === generation && queue.pending[0] !== undefined) {
      const [next] = queue.pending;
      queue.pending.shift();
      link.pendingBytes -= frameSize(next);
      await emit(next);
    }
  } finally {
    if (link.generation === generation) {
      clearWrites(queue, link);
    }
  }
}

/** Program.on coalesces pending values. Deliver byte writes one at a time per characteristic. */
function byteQueue<T extends BleValue>(emit: EventEmitter<T>["emit"], link: BleLink) {
  const queue: WriteQueue<T> = { pending: [], draining: false };
  return {
    reset: () => clearWrites(queue, link),
    deliver: async (value: T) => {
      const size = frameSize(value);
      if (link.pendingBytes + size > 1024) {
        return;
      }
      link.pendingBytes += size;
      queue.pending.push(value);
      if (!queue.draining) {
        await drainWrites(queue, emit, link);
      }
    },
  };
}

function bindChar<T extends BleValueType>(
  type: T,
  { id, uuid, notify, maxLength }: BleCharSpec,
  link: BleLink,
): BoundBleChar<T> {
  const { source, emit } = createEventSource<BleValueOf<T>>(`ble.${uuid}.write`);
  const queue = type === "bytes" ? byteQueue(emit, link) : undefined;
  const deliver = queue?.deliver ?? emit;
  return {
    reset: () => queue?.reset(),
    characteristic: {
      get: () => {
        const value = link.hal?.getCharValue(id) ?? ZERO[type];
        return snapshot(type, isValueOf(type, value) ? value : ZERO[type], maxLength);
      },
      set: (value) => link.hal?.setCharValue(id, snapshot(type, value, maxLength), notify),
      write: {
        ...source,
        subscribe: (handler) =>
          source.subscribe(async (value) => handler(snapshot(type, value, maxLength))),
      },
    },
    receive: async (value) => {
      if (isValueOf(type, value)) {
        await deliver(snapshot(type, value, maxLength));
      }
    },
  };
}

function nameChars<C extends BleCharConfigs>(
  chars: object,
  configs: C,
  bound: readonly BoundBleChar<BleValueType>[],
): asserts chars is BleChars<C> {
  for (const [index, name] of Object.keys(configs).entries()) {
    Object.assign(chars, { [name]: bound[index]?.characteristic });
  }
}

/** GATT server with a fixed table of typed characteristics. */
export class Ble<C extends BleCharConfigs> implements HalDevice {
  readonly radio: BleRef;
  readonly chars: BleChars<C>;
  readonly connected: EventSource;
  readonly disconnected: EventSource;
  readonly #config: BleConfig;
  readonly #link: BleLink = { hal: undefined, pendingBytes: 0, generation: 0 };
  readonly #bound: readonly BoundBleChar<BleValueType>[];
  readonly #connected = createEventSource("ble.connected");
  readonly #disconnected = createEventSource("ble.disconnected");
  #unsubscribes: readonly (() => void)[] = [];

  constructor(radio: BleRef, { name, service, characteristics }: BleOptions<C>) {
    const specs = describeChars(characteristics, service);
    const chars = {};
    this.radio = radio;
    this.#config = { name, characteristics: specs };
    this.#bound = specs.map((spec) => bindChar(spec.type, spec, this.#link));
    nameChars(chars, characteristics, this.#bound);
    this.chars = chars;
    this.connected = this.#connected.source;
    this.disconnected = this.#disconnected.source;
  }

  attachHal({ ble }: Hal): void {
    this.detachHal();
    this.#link.hal = ble;
    if (ble !== undefined) {
      ble.configure(this.#config);
      this.#unsubscribes = [
        ble.connected.subscribe(this.#connected.emit),
        ble.disconnected.subscribe(this.#disconnected.emit),
        ble.charWrite.subscribe(async ({ id, value }) => this.#bound[id]?.receive(value)),
      ];
    }
  }

  detachHal(): void {
    this.#link.hal = undefined;
    this.#link.generation += 1;
    for (const char of this.#bound) {
      char.reset();
    }
    this.#link.pendingBytes = 0;
    for (const unsubscribe of this.#unsubscribes) {
      unsubscribe();
    }
    this.#unsubscribes = [];
  }

  async startAdvertising(): Promise<Result<void, BleError>> {
    return this.#link.hal?.startAdvertising() ?? err("init_failed");
  }

  stopAdvertising(): void {
    this.#link.hal?.stopAdvertising();
  }

  isConnected(): bool {
    return this.#link.hal?.isConnected() ?? false;
  }
}
