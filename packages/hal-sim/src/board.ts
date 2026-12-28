import {
  type BusKind,
  type BusRef,
  type ClockHal,
  type Hal,
  bindSleepHal,
  createBleRef,
  createPin,
  createWifiRef,
} from "@0xp/panio/hal";

import type { BoardManifest } from "#boards";

import { VirtualAudio } from "./audio.ts";
import { VirtualBleCentral } from "./ble-central.ts";
import { VirtualCamera } from "./camera.ts";
import type { VirtualHardware } from "./hal.ts";
import { VirtualPulse } from "./pulse.ts";
import { VirtualSdCard } from "./sd.ts";
import type { VirtualSleep } from "./sleep.ts";
import { VirtualStepper } from "./stepper.ts";
import type { BoardPeripherals, SimBoard, SimPin } from "./types.ts";

/** Only these chips have an SDMMC host and the parallel port of a camera. */
const XTENSA_MCUS: ReadonlySet<string> = new Set(["esp32", "esp32s3"]);
const STEPPER_SLOTS = [0, 1, 2, 3];
const AUDIO_SLOTS = [0, 1];

function optionalBus<Kind extends BusKind, Id extends number>(
  { buses }: BoardManifest,
  kind: Kind,
  id: Id,
): BusRef<Kind, Id> | undefined {
  return buses[kind].some((bus) => bus.id === id) ? { __kind: kind, id } : undefined;
}

function createPins({ pins, pinAliases }: BoardManifest): Readonly<Record<string, SimPin>> {
  const named = pins.map(({ id, name, capabilities }) => createPin(id, name, capabilities));
  const aliased = Object.entries(pinAliases).flatMap(([alias, id]) =>
    named.filter((pin) => pin.id === id).map((pin): [string, SimPin] => [alias, pin]),
  );
  return Object.fromEntries([...named.map((pin): [string, SimPin] => [pin.name, pin]), ...aliased]);
}

function createStepper({ clock, hal, pins }: VirtualHardware): VirtualStepper {
  return new VirtualStepper(clock, hal.gpio, pins);
}

/** Audio stops with the clock of the app. A pulse capture has to time out even across a reset. */
export function createPeripherals(hardware: VirtualHardware, appClock: ClockHal): BoardPeripherals {
  const { manifest, clock } = hardware;
  const { mcu, wireless, psramBytes = 0 } = manifest;
  const isXtensa = XTENSA_MCUS.has(mcu);
  return {
    stepper: createStepper(hardware),
    ...(isXtensa && { camera: new VirtualCamera({ hasPsram: psramBytes > 0 }) }),
    ...(wireless.includes("ble") && { bleCentral: new VirtualBleCentral(clock) }),
    ...(manifest.hal !== "avr" && {
      sd: new VirtualSdCard({ supportsSdmmc: isXtensa }),
      pulse: new VirtualPulse(clock.hal),
      audio: new VirtualAudio(appClock),
    }),
  };
}

/** Files, virtual BLE peripherals, inputs and recordings outlive the reset that ends the sleep. */
export function powerDown(hardware: VirtualHardware, peripherals: BoardPeripherals): void {
  const { stepper, camera, sd, bleCentral, audio } = peripherals;
  for (const slot of STEPPER_SLOTS) {
    stepper.stop(slot, false);
  }
  peripherals.stepper = createStepper(hardware);
  camera?.deinit();
  sd?.unmount();
  bleCentral?.disconnect();
  for (const slot of AUDIO_SLOTS) {
    audio?.hal.close(slot);
  }
}

function peripheralHals({ pulse, audio, ...hals }: BoardPeripherals): Partial<Hal> {
  return { ...hals, ...(pulse && { pulse: pulse.hal }), ...(audio && { audio: audio.hal }) };
}

export function createBoard(
  { manifest, hal }: VirtualHardware,
  sleep: VirtualSleep,
  peripherals: BoardPeripherals,
): SimBoard {
  bindSleepHal(sleep);
  return {
    id: manifest.id,
    cores: manifest.cores,
    hal: {
      ...hal,
      ...peripheralHals(peripherals),
      get stepper() {
        return peripherals.stepper;
      },
      sleep,
      clock: sleep.clock,
    },
    i2c0: { __kind: "i2c", id: 0 },
    i2c1: optionalBus(manifest, "i2c", 1),
    spi0: { __kind: "spi", id: 0 },
    spi1: optionalBus(manifest, "spi", 1),
    uart0: { __kind: "uart", id: 0 },
    uart1: optionalBus(manifest, "uart", 1),
    uart2: optionalBus(manifest, "uart", 2),
    ...(manifest.wireless.includes("wifi") && { wifi: createWifiRef() }),
    ...(manifest.wireless.includes("ble") && { ble: createBleRef() }),
    pins: createPins(manifest),
  };
}
