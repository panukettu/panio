import {
  type BleCharSpec,
  type BleConfig,
  type BleError,
  type BleRef,
  type BleValue,
  type BleValueOf,
  type BleValueType,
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

const ZERO: { readonly [T in BleValueType]: BleValueOf<T> } = {
  bool: false,
  u32: 0,
  i32: 0,
  f32: 0,
  text: "",
};

function isValueOf<T extends BleValueType>(type: T, value: BleValue): value is BleValueOf<T> {
  return typeof value === typeof ZERO[type];
}

function byteLength({ type, maxLength = 20 }: BleCharConfig): number {
  if (type === "text") {
    return maxLength;
  }
  return type === "bool" ? 1 : 4;
}

function describeChar(config: BleCharConfig, id: number, service: string): BleCharSpec {
  const { uuid, type, service: serviceUuid = service } = config;
  const { read = true, write = false, notify = false } = config;
  return { id, serviceUuid, uuid, type, maxLength: byteLength(config), read, write, notify };
}

function bindChar<T extends BleValueType>(
  type: T,
  { id, uuid, notify }: BleCharSpec,
  link: BleLink,
): BoundBleChar<T> {
  const { source, emit } = createEventSource<BleValueOf<T>>(`ble.${uuid}.write`);
  return {
    characteristic: {
      get: () => {
        const value = link.hal?.getCharValue(id) ?? ZERO[type];
        return isValueOf(type, value) ? value : ZERO[type];
      },
      set: (value) => link.hal?.setCharValue(id, value, notify),
      write: source,
    },
    receive: async (value) => {
      if (isValueOf(type, value)) {
        await emit(value);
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
  readonly #link: BleLink = { hal: undefined };
  readonly #bound: readonly BoundBleChar<BleValueType>[];
  readonly #connected = createEventSource("ble.connected");
  readonly #disconnected = createEventSource("ble.disconnected");
  #unsubscribes: readonly (() => void)[] = [];

  constructor(radio: BleRef, { name, service, characteristics }: BleOptions<C>) {
    const specs = Object.values(characteristics).map((config, id) =>
      describeChar(config, id, service),
    );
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
