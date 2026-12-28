import { type BoardManifest, getPinById } from "#boards";

import { formatMemory } from "../shared/format.ts";
import type { BusSignalPins } from "./types.ts";

type Pin = BoardManifest["pins"][number];

const HERTZ_PER_MHZ = 1_000_000;

export function busSignals({ buses }: BoardManifest): readonly BusSignalPins[] {
  return Object.entries(buses).flatMap(([kind, instances]) =>
    instances.flatMap(({ id, pins }) =>
      Object.entries(pins).map(([signal, ids]) => ({
        bus: `${kind}${id}`,
        signal: signal.slice(kind.length + 1),
        pins: ids,
      })),
    ),
  );
}

/** `i2c0.sda` for one signal, `i2c0` for a pin that can carry any signal of the bus. */
export function pinRoutes(board: BoardManifest, pin: number): readonly string[] {
  const signals = busSignals(board);
  const buses = [...new Set(signals.map(({ bus }) => bus))];
  return buses.flatMap((bus) => {
    const all = signals.filter((signal) => signal.bus === bus);
    const usable = all.filter(({ pins }) => pins.includes(pin));
    return usable.length === all.length ? [bus] : usable.map(({ signal }) => `${bus}.${signal}`);
  });
}

function otherNames({ pinAliases }: BoardManifest, { id, name }: Pin, shown: string): string {
  const aliases = Object.keys(pinAliases).filter((alias) => pinAliases[alias] === id);
  const names = [name, ...aliases].filter((candidate) => candidate !== shown);
  return names.length === 0 ? "" : ` (also \`${names.join("`, `")}\`)`;
}

function pinNotes({ powerHoldPin }: BoardManifest, pin: Pin): readonly string[] {
  const limits = [
    ...(pin.inputOnly ? ["input-only"] : []),
    ...(pin.noPull ? ["no internal pull"] : []),
  ];
  return [
    ...(limits.length === 0 ? [] : [`Limits: ${limits.join(", ")}`]),
    ...(pin.id === powerHoldPin ? ["Reserved for battery power hold."] : []),
    ...(pin.name === "WL_LED"
      ? ["Driven by the CYW43 radio chip rather than a GPIO of the MCU, so it has no PWM."]
      : []),
  ];
}

export function pinCard(board: BoardManifest, pin: Pin, name: string): string {
  const routes = pinRoutes(board, pin.id);
  return [
    `**${name}**${otherNames(board, pin, name)}: pin ${pin.id} of ${board.name}`,
    `Capabilities: ${pin.capabilities.join(", ")}`,
    ...(routes.length === 0 ? [] : [`Buses: ${routes.join(", ")}`]),
    ...pinNotes(board, pin),
  ].join("\n\n");
}

export function busCard(board: BoardManifest, bus: string): string {
  const rows = busSignals(board)
    .filter((signal) => signal.bus === bus)
    .map(({ signal, pins }) => {
      const names = pins.map((id) => getPinById(board, id)?.name ?? `#${id}`);
      return `| ${signal} | ${names.join(" ")} |`;
    });
  return [`**${bus}** of ${board.name}`, "", "| Signal | Pins |", "| --- | --- |", ...rows].join(
    "\n",
  );
}

export function boardSummary(board: BoardManifest): string {
  return `${board.mcu} · ${formatMemory(board)}`;
}

export function boardCard(board: BoardManifest): string {
  const { arch, clock, cores, flashProtocol, id, mcu, name, wireless } = board;
  const mhz = clock.hz / HERTZ_PER_MHZ;
  return [
    `**${name}** (\`${id}\`)`,
    "",
    "| | |",
    "| --- | --- |",
    `| MCU | ${mcu} (${arch}), ${cores} ${cores === 1 ? "core" : "cores"}, ${mhz} MHz |`,
    `| Memory | ${formatMemory(board)} |`,
    `| Wireless | ${wireless.join(", ") || "none"} |`,
    `| Flashing | ${flashProtocol} |`,
  ].join("\n");
}
