import type { PinBank } from "./pins.ts";
import type {
  AttachedDevice,
  DisplaySnapshot,
  EmitEvent,
  SensorSnapshot,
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

  constructor(pins: PinBank, emit: EmitEvent) {
    this.#pins = pins;
    this.#emit = emit;
  }

  attach(id: string, device: Device): void {
    this.#devices.set(id, device);
    this.#emit({ type: "device_attached", deviceId: id, kind: device.kind });
    device.connect?.({
      readPin: (pinId) => this.#pins.level(pinId),
      showFrame: (frame) => this.#emit({ type: "display_frame", deviceId: id, ...frame }),
      showReading: (reading) =>
        this.#emit({ type: "sensor_change", deviceId: id, kind: device.kind, ...reading }),
    });
  }

  get(id: string): Device | undefined {
    return this.#devices.get(id);
  }

  displays(): readonly DisplaySnapshot[] {
    return this.#list().flatMap(displaySnapshot);
  }

  sensors(): readonly SensorSnapshot[] {
    return this.#list().flatMap(sensorSnapshot);
  }

  #list(): readonly AttachedDevice[] {
    return [...this.#devices].map(([id, device]) => ({ id, device }));
  }
}
