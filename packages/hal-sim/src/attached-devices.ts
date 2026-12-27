import type { VirtualClock } from "./clock.ts";
import type { PinBank } from "./pins.ts";
import type {
  AttachedDevice,
  DisplaySnapshot,
  EmitEvent,
  PeripheralSnapshot,
  SensorSnapshot,
  SimEventBody,
  VirtualI2cDevice,
  VirtualSpiDevice,
} from "./types.ts";

function displaySnapshot({ id, device }: AttachedDevice): readonly DisplaySnapshot[] {
  const frame = device.frame?.();
  if (frame === undefined) {
    return [];
  }
  return [{ ...frame, pixels: [...frame.pixels], deviceId: id, kind: device.kind }];
}

function sensorSnapshot({ id, device }: AttachedDevice): readonly SensorSnapshot[] {
  const reading = device.reading?.();
  return reading === undefined ? [] : [{ ...reading, deviceId: id, kind: device.kind }];
}

/** Devices of one bus kind by id. A device attached to a taken id replaces the old one. */
export class AttachedDevices<Device extends VirtualI2cDevice | VirtualSpiDevice> {
  readonly #devices = new Map<string, Device>();
  readonly #pins: PinBank;
  readonly #emit: EmitEvent;
  readonly #clock: VirtualClock;

  constructor(pins: PinBank, emit: EmitEvent, clock: VirtualClock) {
    this.#clock = clock;
    this.#pins = pins;
    this.#emit = emit;
  }

  attach(id: string, device: Device): void {
    const attached: AttachedDevice = { id, device };
    this.#devices.set(id, device);
    this.#emit({ type: "device_attached", deviceId: id, kind: device.kind });
    device.connect?.({
      nowMs: this.#clock.hal.nowMs,
      schedule: (delayUs, fire) => this.#clock.schedule(delayUs, fire),
      showPeripheral: (state) =>
        this.#emitFrom(attached, { type: "peripheral_change", deviceId: id, ...state }),
      readPin: (pinId) => this.#pins.level(pinId),
      showFrame: (frame) =>
        this.#emitFrom(attached, { type: "display_frame", deviceId: id, ...frame }),
      showReading: (reading) =>
        this.#emitFrom(attached, {
          type: "sensor_change",
          deviceId: id,
          kind: device.kind,
          ...reading,
        }),
    });
  }

  get(id: string): Device | undefined {
    return this.#devices.get(id);
  }

  displays(): readonly DisplaySnapshot[] {
    return this.#list().flatMap(displaySnapshot);
  }

  peripherals(): readonly PeripheralSnapshot[] {
    return this.#list().flatMap(({ id, device }) => {
      const state = device.state?.();
      return state === undefined ? [] : [{ deviceId: id, ...state }];
    });
  }

  sensors(): readonly SensorSnapshot[] {
    return this.#list().flatMap(sensorSnapshot);
  }

  /** A replaced device keeps its host, but its id belongs to another one. */
  #emitFrom({ id, device }: AttachedDevice, event: SimEventBody): void {
    if (this.#devices.get(id) === device) {
      this.#emit(event);
    }
  }

  #list(): readonly AttachedDevice[] {
    return [...this.#devices].map(([id, device]) => ({ id, device }));
  }
}
