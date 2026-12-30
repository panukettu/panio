import type { HalFamily } from "@0xp/panio/hal";

import { isPolled } from "../analysis/usage.ts";
import type {
  BleChar,
  Codegen,
  CoreId,
  Device,
  DeviceKind,
  DiagnosticCode,
  ExecutorSizing,
  Handler,
  RadioDevice,
  Registration,
} from "../types.ts";
import { coreOf, handledEvents } from "./devices.ts";

const SMALL: ExecutorSizing = { tasks: 8, watchers: 8, events: 8, timers: 4 };
const LARGE: ExecutorSizing = { tasks: 16, watchers: 16, events: 16, timers: 8 };

/** The `-DPANIO_MAX_*` values #builder compiles the runtime with. */
const SIZING: Readonly<Record<HalFamily, ExecutorSizing>> = {
  avr: SMALL,
  rp2: LARGE,
  esp32: LARGE,
};

const TABLES = {
  tasks: "tasks (including async handlers and conditions, buttons and HTTP connections)",
  watchers: "watched state fields",
  events:
    "event sources (buttons, encoders, digital inputs, distance sensors, radio links and written characteristics)",
  timers: "`every` timers",
};

/** Pins that a device listens to, each of which takes a slot on the core of the device. */
const LISTENED_PINS: Readonly<Partial<Record<DeviceKind, number>>> = {
  Button: 1,
  RotaryEncoder: 2,
  Ultrasonic: 1,
};

const MAX_SYMBOLS = 256;

/** A connection keeps the number of its handler in a byte, where 0 stands for none. */
const MAX_ROUTE_HANDLERS = 255;

function countOf(registrations: readonly Registration[], kind: Registration["kind"]): number {
  return registrations.filter((registration) => registration.kind === kind).length;
}

/** A link has one listener for both of its events, a characteristic one for all its handlers. */
function radioListeners(registrations: readonly Registration[]): number {
  const sources = new Set<BleChar | RadioDevice>();
  for (const registration of registrations) {
    const origin = registration.kind === "on" ? registration.origin : undefined;
    if (origin?.kind === "write") {
      sources.add(origin.char);
    } else if (origin?.kind === "link") {
      sources.add(origin.device);
    }
  }
  return sources.size;
}

function isCore0Task({ registration, unit }: Handler): boolean {
  return registration.kind === "spawn" || (registration.kind !== "spawn1" && unit.suspends);
}

/** A `DigitalIn` that is only read needs no slot. */
function listenedPins(codegen: Codegen, device: Device): number {
  return device.kind === "DigitalIn"
    ? Math.min(1, handledEvents(codegen, device).size)
    : (LISTENED_PINS[device.kind] ?? 0);
}

/** What the devices of one core need at most; each button runs one task while it settles. */
function deviceUsage(codegen: Codegen, core: CoreId): Pick<ExecutorSizing, "tasks" | "events"> {
  const devices = [...codegen.model.devices.values()].filter(
    (device) => coreOf(codegen, device) === core,
  );
  let events = 0;
  for (const device of devices) {
    events += listenedPins(codegen, device);
  }
  return { tasks: devices.filter(({ kind }) => kind === "Button").length, events };
}

/** Timers, watchers and handlers run on core 0. */
function usageOf(codegen: Codegen, handlers: readonly Handler[]): ExecutorSizing {
  const { registrations, http } = codegen.model;
  const connections = http.server?.maxConnections ?? 0;
  const [core0, core1] = [deviceUsage(codegen, 0), deviceUsage(codegen, 1)];
  const watched = registrations.flatMap((entry) => (entry.kind === "watch" ? [entry.field] : []));
  return {
    tasks: Math.max(
      core0.tasks +
        handlers.filter(isCore0Task).length +
        registrations.filter(isPolled).length +
        connections +
        Number(codegen.model.persist.size > 0),
      core1.tasks + countOf(registrations, "spawn1"),
    ),
    watchers: new Set(watched).size,
    events: Math.max(core0.events + radioListeners(registrations), core1.events),
    timers: countOf(registrations, "every"),
  };
}

const CODE: DiagnosticCode = "LIMIT_EXCEEDED";

/** Checks what the firmware numbers with a byte. */
function checkNumbers({ analysis, model, symbols }: Codegen): void {
  const handlers = model.http.routes.flatMap((route) => [...route.handlers]);
  const counts = [
    [symbols.size, MAX_SYMBOLS, "different string values"],
    [handlers.length, MAX_ROUTE_HANDLERS, "route handlers"],
  ] as const;
  for (const [count, max, things] of counts) {
    if (count > max) {
      analysis.reporter.error(model.node, CODE, `more than ${max} ${things}`);
    }
  }
}

/** Checks every fixed-size table and returns the capacity the program needs. */
export function checkLimits(codegen: Codegen, handlers: readonly Handler[]): ExecutorSizing {
  const { analysis, model } = codegen;
  const { project, reporter } = analysis;
  const limits = SIZING[project.board.hal];
  const usage = usageOf(codegen, handlers);
  for (const table of ["tasks", "watchers", "events", "timers"] as const) {
    if (usage[table] > limits[table]) {
      const message = `${usage[table]} ${TABLES[table]} exceed the ${limits[table]} that ${project.board.name} supports`;
      reporter.error(model.node, CODE, message);
    }
  }
  checkNumbers(codegen);
  return usage;
}
