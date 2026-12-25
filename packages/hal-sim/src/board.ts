import type { BoardManifest } from "@panio/boards";
import { type BusKind, type BusRef, type Hal, createPin } from "@panio/hal";

import type { SimBoard, SimPin } from "./types.ts";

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

export function createBoard(manifest: BoardManifest, hal: Hal): SimBoard {
  return {
    id: manifest.id,
    cores: manifest.cores,
    hal,
    i2c0: { __kind: "i2c", id: 0 },
    i2c1: optionalBus(manifest, "i2c", 1),
    spi0: { __kind: "spi", id: 0 },
    spi1: optionalBus(manifest, "spi", 1),
    uart0: { __kind: "uart", id: 0 },
    uart1: optionalBus(manifest, "uart", 1),
    uart2: optionalBus(manifest, "uart", 2),
    pins: createPins(manifest),
  };
}
