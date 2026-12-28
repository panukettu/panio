import {
  type BleCharSpec,
  type BleConfig,
  type BleError,
  type BleHal,
  type BleValue,
  type BleValueType,
  type BleWriteEvent,
  type Result,
  asF32,
  asI32,
  asU32,
  createEventSource,
  err,
  ok,
} from "@0xp/panio/hal";

import type { BleCharRef, BleCharSnapshot, BleSnapshot, EmitEvent } from "./types.ts";

const MAX_CHARS = 16;
const UUID_16 = /^[0-9a-fA-F]{4}$/u;
const UUID_128 = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u;

const ZERO: Readonly<Record<BleValueType, BleValue>> = {
  bool: false,
  u32: 0,
  i32: 0,
  f32: 0,
  text: "",
  bytes: [],
};

function isUuid(uuid: string): boolean {
  return UUID_16.test(uuid) || UUID_128.test(uuid);
}

function validLength(length: number): boolean {
  return Number.isInteger(length) && length >= 1 && length <= 244;
}

function configError(chars: readonly BleCharSpec[]): BleError | undefined {
  if (chars.length > MAX_CHARS) {
    return "buffer_overflow";
  }
  let total = 0;
  for (const { serviceUuid, uuid, maxLength } of chars) {
    if (!isUuid(serviceUuid) || !isUuid(uuid)) {
      return "invalid_uuid";
    }
    if (!validLength(maxLength)) {
      return "buffer_overflow";
    }
    total += maxLength;
  }
  return total > 1024 ? "buffer_overflow" : undefined;
}

/** Never splits a character. */
function cutText(text: string, maxLength: number): string {
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(maxLength));
  return text.slice(0, read);
}

function cutNumber(type: BleValueType, value: number): number {
  if (type === "f32") {
    return asF32(value);
  }
  return type === "u32" ? asU32(value) : asI32(value);
}

function copyValue(value: BleValue): BleValue {
  return Array.isArray(value) ? [...value] : value;
}

/** The value as its bytes on the wire can hold it. */
function toWire({ type, uuid, maxLength }: BleCharSpec, value: BleValue): BleValue {
  if (type === "bytes" && Array.isArray(value)) {
    return value.slice(0, maxLength).map((byte: number) => byte & 0xff);
  }
  if (type === "bytes" || typeof value !== typeof ZERO[type]) {
    throw new TypeError(`characteristic ${uuid} is ${type}, got ${JSON.stringify(value)}`);
  }
  if (typeof value === "string") {
    return cutText(value, maxLength);
  }
  return typeof value === "number" ? cutNumber(type, value) : value;
}

/** GATT server of the app with one central, which subscribes to every notification. */
export class VirtualBle {
  readonly hal: BleHal;
  readonly #emit: EmitEvent;
  readonly #connected = createEventSource("ble.connected");
  readonly #disconnected = createEventSource("ble.disconnected");
  readonly #charWrite = createEventSource<BleWriteEvent>("ble.charWrite");
  #name = "";
  #chars: readonly BleCharSnapshot[] = [];
  #configError: BleError | undefined;
  #isLinked = false;
  /** Outlasts connections, which only pause advertising. */
  #advWanted = false;

  constructor(emit: EmitEvent) {
    this.#emit = emit;
    this.hal = {
      configure: (config) => this.#configure(config),
      startAdvertising: async () => this.#startAdvertising(),
      stopAdvertising: () => this.#setAdvWanted(false),
      isConnected: () => this.#isLinked,
      setCharValue: (id, value, notify) => {
        this.#store(this.#char(id), value, notify);
      },
      getCharValue: (id) => copyValue(this.#char(id).value),
      connected: this.#connected.source,
      disconnected: this.#disconnected.source,
      charWrite: {
        ...this.#charWrite.source,
        subscribe: (handler) =>
          this.#charWrite.source.subscribe(async ({ id, value }) =>
            handler({ id, value: copyValue(value) }),
          ),
      },
    };
  }

  /** Throws unless the app advertises. */
  connect(): void {
    if (!this.#isAdvertising()) {
      throw new Error("no central can connect: the app is not advertising");
    }
    this.#isLinked = true;
    this.#report();
    void this.#connected.emit();
  }

  disconnect(): void {
    if (this.#isLinked) {
      this.#isLinked = false;
      this.#report();
      void this.#disconnected.emit();
    }
  }

  /** Throws when a real central could not write `value` either. */
  write(ref: BleCharRef, value: BleValue): void {
    const char = this.#char(ref);
    if (!char.write) {
      throw new TypeError(`characteristic ${char.uuid} is not writable`);
    }
    if (!this.#isLinked) {
      throw new Error("no central is connected");
    }
    const stored = this.#store(char, value, false);
    void this.#charWrite.emit({ id: char.id, value: stored });
  }

  snapshot(): BleSnapshot {
    return {
      name: this.#name,
      advertising: this.#isAdvertising(),
      connected: this.#isLinked,
      characteristics: this.#chars.map((char) => ({ ...char, value: copyValue(char.value) })),
    };
  }

  #isAdvertising(): boolean {
    return this.#advWanted && !this.#isLinked;
  }

  #report(): void {
    this.#emit({ type: "ble_state", ...this.snapshot() });
  }

  #configure({ name, characteristics }: BleConfig): void {
    this.#name = name;
    this.#chars = characteristics.map((spec) => ({
      ...spec,
      value: ZERO[spec.type],
      notifyCount: 0,
    }));
    this.#configError = configError(characteristics);
    this.#report();
  }

  #startAdvertising(): Result<void, BleError> {
    if (this.#configError !== undefined) {
      return err(this.#configError);
    }
    this.#setAdvWanted(true);
    return ok(undefined);
  }

  #setAdvWanted(advWanted: boolean): void {
    this.#advWanted = advWanted;
    this.#report();
  }

  #char(ref: BleCharRef): BleCharSnapshot {
    const char = this.#chars.find(({ id, uuid }) =>
      typeof ref === "number" ? id === ref : uuid.toLowerCase() === ref.toLowerCase(),
    );
    if (char === undefined) {
      throw new RangeError(`the app has no characteristic ${ref}`);
    }
    return char;
  }

  #store(char: BleCharSnapshot, value: BleValue, notify: boolean): BleValue {
    const notified = notify && this.#isLinked;
    const { id, uuid } = char;
    const next = {
      ...char,
      value: toWire(char, value),
      notifyCount: char.notifyCount + Number(notified),
    };
    this.#chars = this.#chars.map((other) => (other.id === id ? next : other));
    const { value: stored, notifyCount } = next;
    this.#emit({
      type: "ble_char",
      charId: id,
      uuid,
      value: copyValue(stored),
      notified,
      notifyCount,
    });
    return stored;
  }
}
