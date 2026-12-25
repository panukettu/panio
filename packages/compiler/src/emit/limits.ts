import type { HalFamily } from "@panio/hal";

import type {
  Analysis,
  CoreId,
  DiagnosticCode,
  ExecutorSizing,
  Handler,
  ProgramModel,
  Registration,
} from "../types.ts";

const SMALL: ExecutorSizing = { tasks: 8, watchers: 8, events: 8, timers: 4 };
const LARGE: ExecutorSizing = { tasks: 16, watchers: 16, events: 16, timers: 8 };

/** The `-DPANIO_MAX_*` values @panio/builder compiles the runtime with. */
const SIZING: Readonly<Record<HalFamily, ExecutorSizing>> = {
  avr: SMALL,
  rp2: LARGE,
  esp32: LARGE,
};

const TABLES = {
  tasks: "tasks (including async handlers and buttons)",
  watchers: "watched state fields",
  events: "buttons",
  timers: "`every` timers",
};

const MAX_SYMBOLS = 256;

function countOf(registrations: readonly Registration[], kind: Registration["kind"]): number {
  return registrations.filter((registration) => registration.kind === kind).length;
}

function isCore0Task({ registration, unit }: Handler): boolean {
  return registration.kind === "spawn" || (registration.kind !== "spawn1" && unit.suspends);
}

/** What one core needs at most; each button runs one task while it settles. */
function usageOn(core: CoreId, model: ProgramModel, handlers: readonly Handler[]): ExecutorSizing {
  if (core === 1) {
    return { tasks: countOf(model.registrations, "spawn1"), watchers: 0, events: 0, timers: 0 };
  }
  const buttons = [...model.devices.values()].filter(({ kind }) => kind === "Button").length;
  const watched = model.registrations.flatMap((entry) =>
    entry.kind === "watch" ? [entry.field] : [],
  );
  return {
    tasks: handlers.filter(isCore0Task).length + buttons,
    watchers: new Set(watched).size,
    events: buttons,
    timers: countOf(model.registrations, "every"),
  };
}

const CODE: DiagnosticCode = "LIMIT_EXCEEDED";

/** Checks every fixed-size table and returns the capacity the program needs. */
export function checkLimits(
  { project, reporter }: Analysis,
  model: ProgramModel,
  handlers: readonly Handler[],
  symbolCount: number,
): ExecutorSizing {
  const limits = SIZING[project.board.hal];
  const core0 = usageOn(0, model, handlers);
  const usage = { ...core0, tasks: Math.max(core0.tasks, usageOn(1, model, handlers).tasks) };
  for (const table of ["tasks", "watchers", "events", "timers"] as const) {
    if (usage[table] > limits[table]) {
      const message = `${usage[table]} ${TABLES[table]} exceed the ${limits[table]} that ${project.board.name} supports`;
      reporter.error(model.node, CODE, message);
    }
  }
  if (symbolCount > MAX_SYMBOLS) {
    reporter.error(model.node, CODE, `more than ${MAX_SYMBOLS} different string values`);
  }
  return usage;
}
