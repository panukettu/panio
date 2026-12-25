import { BOOL, U8, declare } from "../ctypes.ts";
import { createScope } from "../lower/functions.ts";
import { coerce, constantExpr } from "../lower/values.ts";
import type {
  ButtonDevice,
  CodeUnit,
  Codegen,
  CoreId,
  EveryRegistration,
  Expr,
  Handler,
  StateField,
  StaticObject,
  StructType,
} from "../types.ts";
import { emitterOf } from "./devices.ts";
import { defineFunction } from "./format.ts";

const NO_INIT = { 0: [], 1: [] };

/** Runs of an async handler that can be outstanding, including the current one. */
const MAX_QUEUED_EVENTS = 255;
const MAX_QUEUED_VALUES = 2;

function frameOf(codegen: Codegen, { unit }: Handler): StructType | undefined {
  return codegen.functions.get(unit.node)?.frame;
}

function argumentsFor(
  codegen: Codegen,
  { unit, registration }: Handler,
  values: readonly Expr[],
): readonly string[] {
  const scope = createScope(codegen);
  return unit.params.map(({ type }, index) => {
    const value = values[index] ?? constantExpr(scope, 0);
    return coerce(scope, registration.node, value, type);
  });
}

function call(codegen: Codegen, handler: Handler, values: readonly Expr[]): string {
  return handler.unit.suspends
    ? `start_${handler.name}();`
    : `${handler.unit.cName}(${argumentsFor(codegen, handler, values).join(", ")});`;
}

/* ---- Async handlers ---- */

function stateValue({ cName, type }: StateField): Expr {
  return { code: `g_state.${cName}`, type };
}

function latestValues({ registration, name }: Handler): readonly Expr[] {
  if (registration.kind === "watch") {
    const { field } = registration;
    return [stateValue(field), { code: `seen_${name}`, type: field.type }];
  }
  return registration.kind === "on"
    ? [{ code: `${registration.device.cName}.pressed`, type: BOOL }]
    : [];
}

/** The value a run saw last, which is `prev` for the next one. */
function seenValue(
  codegen: Codegen,
  { registration, unit, name }: Handler,
): readonly StaticObject[] {
  if (registration.kind !== "watch" || unit.params.length < 2) {
    return [];
  }
  const { type, initial, node, name: key } = registration.field;
  const scope = createScope(codegen);
  const value = coerce(scope, node, constantExpr(scope, initial), type);
  const label = `previous ${key} of ${name}`;
  return [{ name: `seen_${name}`, category: "tasks", type, initializer: value, label }];
}

function loadFrame(
  codegen: Codegen,
  handler: Handler,
  seen: readonly StaticObject[],
): readonly string[] {
  const { name, unit, registration } = handler;
  const args = argumentsFor(codegen, handler, latestValues(handler));
  const stores = unit.params.map(
    (param, index) => `frame_${name}.${param.name} = ${args[index] ?? "0"};`,
  );
  const update =
    registration.kind === "watch"
      ? seen.map((object) => `${object.name} = ${stateValue(registration.field).code};`)
      : [];
  return [...stores, ...update, `frame_${name}.state = 0;`];
}

/**
 * A handler has one frame, so its runs never overlap: triggers during a run queue another one,
 * which reads the latest values when it starts. Events without a value are all counted.
 */
function asyncHandler(codegen: Codegen, handler: Handler, frame: StructType): CodeUnit {
  const { name, unit, registration } = handler;
  const counts = registration.kind === "on" && unit.params.length === 0;
  const limit = counts ? MAX_QUEUED_EVENTS : MAX_QUEUED_VALUES;
  const seen = seenValue(codegen, handler);
  const functions = [
    ...defineFunction(`static void load_${name}(void)`, loadFrame(codegen, handler, seen)),
    ...defineFunction(`static panio_poll_t run_${name}(void *raw, const panio_ctx_t *ctx)`, [
      "(void)raw;",
      `while (poll_${unit.cName}(&frame_${name}, ctx) == PANIO_POLL_READY) {`,
      `pending_${name} -= 1;`,
      `if (pending_${name} == 0) return PANIO_POLL_READY;`,
      `load_${name}();`,
      "}",
      "return PANIO_POLL_PENDING;",
    ]),
    ...defineFunction(`static void start_${name}(void)`, [
      `if (pending_${name} == 0) {`,
      `load_${name}();`,
      `panio_rt_spawn(&g_rt0, run_${name}, NULL);`,
      "}",
      `if (pending_${name} < ${limit}) pending_${name} += 1;`,
    ]),
  ];
  const statics: readonly StaticObject[] = [
    { name: `frame_${name}`, category: "tasks", type: frame, label: name },
    { name: `pending_${name}`, category: "tasks", type: U8, label: `queue of ${name}` },
    ...seen,
  ];
  return { statics, prototypes: [], functions, init: NO_INIT };
}

/* ---- Tasks ---- */

function task(codegen: Codegen, handler: Handler): CodeUnit {
  const { name, unit, registration } = handler;
  const core: CoreId = registration.kind === "spawn1" ? 1 : 0;
  const frame = frameOf(codegen, handler);
  const poll = frame ? `poll_${unit.cName}` : `run_${name}`;
  const argument = frame ? `&frame_${name}` : "NULL";
  const spawn = [`panio_rt_spawn(&g_rt${core}, ${poll}, ${argument});`];
  return {
    statics: frame ? [{ name: `frame_${name}`, category: "tasks", type: frame, label: name }] : [],
    prototypes: [],
    functions: frame
      ? []
      : defineFunction(`static panio_poll_t run_${name}(void *raw, const panio_ctx_t *ctx)`, [
          "(void)raw;",
          "(void)ctx;",
          `${unit.cName}();`,
          "return PANIO_POLL_READY;",
        ]),
    init: { ...NO_INIT, [core]: spawn },
  };
}

/* ---- Timers, watchers and buttons ---- */

function timer(codegen: Codegen, handler: Handler, { periodMs }: EveryRegistration): CodeUnit {
  const { name } = handler;
  const body = ["(void)user_ctx;", call(codegen, handler, [])];
  return {
    statics: [],
    prototypes: [],
    functions: defineFunction(`static void tick_${name}(void *user_ctx)`, body),
    init: { 0: [`panio_rt_every(&g_rt0, ${periodMs}u, tick_${name}, NULL);`], 1: [] },
  };
}

function watcher(codegen: Codegen, field: StateField, handlers: readonly Handler[]): CodeUnit {
  const { name, cName, type } = field;
  const bit = codegen.watched.get(name) ?? 0;
  const values = ["value", "prev"].map((code): Expr => ({ code, type }));
  const body = [
    "(void)user_ctx;",
    `${declare(type, "value")} = g_state.${cName};`,
    `${declare(type, "prev")} = g_prev.${cName};`,
    "if (value == prev) return;",
    `g_prev.${cName} = value;`,
    ...handlers.map((handler) => call(codegen, handler, values)),
  ];
  return {
    statics: [],
    prototypes: [],
    functions: defineFunction(`static void notify_${cName}(void *user_ctx)`, body),
    init: { 0: [`panio_rt_watch(&g_rt0, ${bit}, notify_${cName}, NULL);`], 1: [] },
  };
}

const EVENT_TESTS = {
  press: "event == PANIO_BUTTON_PRESS",
  release: "event == PANIO_BUTTON_RELEASE",
  change: "event != PANIO_BUTTON_LONG_PRESS",
  longPress: "event == PANIO_BUTTON_LONG_PRESS",
};

function button(codegen: Codegen, device: ButtonDevice, handlers: readonly Handler[]): CodeUnit {
  const signature = `static void ${emitterOf(device)}(uint8_t event)`;
  const pressed: Expr = { code: "(event == PANIO_BUTTON_PRESS)", type: BOOL };
  const calls = handlers.flatMap((handler) =>
    handler.registration.kind === "on"
      ? [`if (${EVENT_TESTS[handler.registration.event]}) ${call(codegen, handler, [pressed])}`]
      : [],
  );
  return {
    statics: [],
    prototypes: [`${signature};`],
    functions: defineFunction(signature, calls.length === 0 ? ["(void)event;"] : calls),
    init: NO_INIT,
  };
}

/* ---- Program ---- */

function watchedField({ registration }: Handler): StateField | undefined {
  return registration.kind === "watch" ? registration.field : undefined;
}

function handlerUnits(codegen: Codegen, handler: Handler): readonly CodeUnit[] {
  const { registration, unit } = handler;
  if (registration.kind === "spawn" || registration.kind === "spawn1") {
    return [task(codegen, handler)];
  }
  const frame = unit.suspends ? frameOf(codegen, handler) : undefined;
  return [
    ...(frame ? [asyncHandler(codegen, handler, frame)] : []),
    ...(registration.kind === "every" ? [timer(codegen, handler, registration)] : []),
  ];
}

export function emitHandlers(codegen: Codegen, handlers: readonly Handler[]): readonly CodeUnit[] {
  const watched = Map.groupBy(handlers, watchedField);
  const buttons = [...codegen.model.devices.values()].filter((device) => device.kind === "Button");
  return [
    ...handlers.flatMap((handler) => handlerUnits(codegen, handler)),
    ...[...watched].flatMap(([field, group]) => (field ? [watcher(codegen, field, group)] : [])),
    ...buttons.map((device) =>
      button(
        codegen,
        device,
        handlers.filter(
          ({ registration }) => registration.kind === "on" && registration.device === device,
        ),
      ),
    ),
  ];
}
