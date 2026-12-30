import { isPolled } from "../analysis/usage.ts";
import {
  BOOL,
  CHAR,
  I32,
  U8,
  cIdentifier,
  declare,
  TEXT,
  VOID,
  headerElement,
  isManaged,
  isScalar,
} from "../ctypes.ts";
import { labelHandlers } from "../labels.ts";
import { staticConstant } from "../lower/arrays.ts";
import { headerPointer } from "../lower/elements.ts";
import { createScope, inputsOf } from "../lower/functions.ts";
import { watchedArray } from "../lower/handlers.ts";
import { heapPlace } from "../lower/items.ts";
import {
  heapCall,
  dropValue,
  moveValue,
  putValue,
  releaseValue,
  sharedValue,
} from "../lower/managed.ts";
import { putCall, renewCall } from "../lower/pointers.ts";
import { charName, readChar } from "../lower/radios.ts";
import { coerce, constantExpr, isSameValue, use } from "../lower/values.ts";
import type {
  ArrayParam,
  BleChar,
  BoundChar,
  ButtonDevice,
  ButtonEvent,
  CType,
  CodeUnit,
  Codegen,
  CoreId,
  Device,
  DigitalInDevice,
  EncoderDevice,
  EventOrigin,
  EveryRegistration,
  Expr,
  FunctionUnit,
  Handler,
  LinkEvent,
  RadioDevice,
  StateArray,
  StateField,
  StateScalar,
  StaticObject,
  StructType,
} from "../types.ts";
import { emitterOf } from "./devices.ts";
import { defineFunction } from "./format.ts";
import { deliverCalls, deliveryUnit, finishCalls, writtenBytes } from "./payloads.ts";

const NO_INIT = { 0: [], 1: [] };

/** Runs of an async handler that can be outstanding, including the current one. */
const MAX_QUEUED_EVENTS = 255;
const MAX_QUEUED_VALUES = 2;

function frameOf(codegen: Codegen, { unit }: Handler): StructType | undefined {
  return codegen.functions.get(unit)?.frame;
}

function argumentsFor(
  codegen: Codegen,
  { unit, registration, out }: Handler,
  values: readonly Expr[],
): readonly string[] {
  const scope = createScope(codegen);
  const args = unit.params.map(({ type }, index) => {
    const value = values[index] ?? constantExpr(scope, 0);
    return coerce(scope, registration.node, value, type);
  });
  return out === undefined ? args : [...args, headerPointer(out).code];
}

/** A string for a parameter that has to keep it. */
function keptString(codegen: Codegen, { registration }: Handler, { type, code }: Expr): string {
  const place = heapPlace(codegen, registration.node);
  const helper = isScalar(type, "string") ? "panio_string_copy" : "panio_string_retain";
  return `${use(codegen, helper)}(${code}, ${place})`;
}

/* ---- Arrays on the heap ---- */

/** The slot for a new array that the handler returns, if it is on the heap. */
function heapSlot({ out }: Handler): ArrayParam | undefined {
  return out?.storage === "param" && out.isHeap ? out : undefined;
}

/** The parameter for the array of a state field, if the handler has to keep it alive. */
function heapParam({ unit }: Handler): ArrayParam | undefined {
  return [...unit.arrayParams.values()].find(({ isHeap }) => isHeap);
}

function drop(codegen: Codegen, { element }: ArrayParam, place: string): string {
  return `${heapCall(codegen, "drop", element, [`&${place}`])};`;
}

/** Makes room for the result of a handler. */
function renew(codegen: Codegen, handler: Handler): readonly string[] {
  const slot = heapSlot(handler);
  return slot ? [`${renewCall(codegen, handler.registration.node, slot)};`] : [];
}

/** Gives back what the frame of a handler still refers to when the handler is done. */
function frameDrops(codegen: Codegen, handler: Handler): readonly string[] {
  const { name, unit } = handler;
  const [param, slot] = [heapParam(handler), heapSlot(handler)];
  const field = (code: string): string => code.replace("f->", `frame_${name}.`);
  const owned = [...unit.params, { name: "ret", type: unit.returns }].filter(
    ({ type }) => isManaged(type) && headerElement(type) === undefined,
  );
  return [
    ...owned.map(({ name: key, type }) => `${dropValue(codegen, `frame_${name}.${key}`, type)};`),
    ...(param ? [drop(codegen, param, field(param.code))] : []),
    ...(unit.result?.isHeap ? [drop(codegen, unit.result, field(unit.result.code))] : []),
    ...(slot ? [drop(codegen, slot, slot.code)] : []),
  ];
}

/* ---- Calls ---- */

function storeArguments(
  codegen: Codegen,
  handler: Handler,
  values: readonly Expr[],
): readonly string[] {
  const args = argumentsFor(codegen, handler, values);
  const param = heapParam(handler);
  const stores = inputsOf(handler.unit).map(({ name, type }, index) => {
    const place = `frame_${handler.name}.${name}`;
    const value = args[index] ?? "0";
    const given = values[index];
    if (given !== undefined && isScalar(type, "text")) {
      const text = isScalar(given.type, "symbol") ? { type, code: value } : given;
      return `${moveValue(codegen, place, type, keptString(codegen, handler, text))};`;
    }
    return param?.code === `f->${name}`
      ? `${putCall(codegen, handler.registration.node, { ...param, code: place }, value)};`
      : `${place} = ${value};`;
  });
  return [...renew(codegen, handler), ...stores];
}

/** Calls the handler with strings of a device, which it can keep. */
function callWithCopies(codegen: Codegen, handler: Handler, values: readonly Expr[]): string {
  const copies = values.map((value, index) =>
    isScalar(value.type, "string")
      ? { name: `copy_${index}`, code: keptString(codegen, handler, value) }
      : undefined,
  );
  const names = copies.map((copy, index) =>
    copy === undefined ? values[index] : { code: copy.name, type: TEXT },
  );
  const made = copies.filter((copy) => copy !== undefined);
  return [
    "{",
    ...made.map(({ name, code }) => `${declare(TEXT, name)} = ${code};`),
    callNow(
      codegen,
      handler,
      names.filter((value) => value !== undefined),
    ),
    ...made.map(({ name }) => `${releaseValue(codegen, TEXT, name)};`),
    "}",
  ].join(" ");
}

/** Calls the handler, and gives back what it returns. */
function callNow(codegen: Codegen, handler: Handler, values: readonly Expr[]): string {
  const { text } = codegen.analysis.project.facts;
  if (text.name === "text" && values.some(({ type }) => isScalar(type, "string"))) {
    return callWithCopies(codegen, handler, values);
  }
  const { cName, result, returns } = handler.unit;
  const code = `${cName}(${argumentsFor(codegen, handler, values).join(", ")})`;
  const slot = heapSlot(handler);
  if (slot !== undefined) {
    return `{ ${[...renew(codegen, handler), `${code};`, drop(codegen, slot, slot.code)].join(" ")} }`;
  }
  if (isManaged(returns) && headerElement(returns) === undefined) {
    return `${releaseValue(codegen, returns, code)};`;
  }
  return result?.isHeap ? `${heapCall(codegen, "release", result.element, [code])};` : `${code};`;
}

function call(codegen: Codegen, handler: Handler, values: readonly Expr[]): string {
  return handler.unit.suspends ? `start_${handler.name}();` : callNow(codegen, handler, values);
}

/* ---- Async handlers ---- */

function stateValue({ cName, type }: StateScalar): Expr {
  return { code: `g_state.${cName}`, type };
}

/** A watched array itself, if some handler takes it. */
function arrayValue(codegen: Codegen, field: StateArray): readonly Expr[] {
  const array = watchedArray(codegen, field);
  return array === undefined ? [] : [headerPointer(array)];
}

/** A handler keeps its own copy of a text, which later writes and `get()` leave alone. */
function writtenText({ name }: Handler): string {
  return `written_${name}`;
}

/** The last value that an input passed on, for async handlers. */
function latestInput({ name }: Device): string {
  return `latest_${cIdentifier(name)}`;
}

function writtenValue(codegen: Codegen, handler: Handler, bound: BoundChar): Expr {
  const { type } = bound.char;
  return type === "bytes"
    ? writtenBytes(codegen, bound)
    : readChar(codegen, bound.char, type, writtenText(handler));
}

function latestPayload(codegen: Codegen, handler: Handler, origin: EventOrigin): readonly Expr[] {
  switch (origin.kind) {
    case "turn": {
      return [{ code: latestInput(origin.device), type: I32 }];
    }
    case "edge": {
      return [{ code: latestInput(origin.device), type: BOOL }];
    }
    case "button": {
      return [{ code: `${origin.device.cName}.pressed`, type: BOOL }];
    }
    case "write": {
      return handler.unit.params.length > 0 ? [writtenValue(codegen, handler, origin)] : [];
    }
    default: {
      return [];
    }
  }
}

/** What a watched function gives. */
function watchedType({ condition }: Handler): CType {
  return condition?.returns ?? VOID;
}

function latestValues(codegen: Codegen, handler: Handler): readonly Expr[] {
  const { registration, name } = handler;
  if (registration.kind === "watch") {
    const { field } = registration;
    return field.kind === "array"
      ? arrayValue(codegen, field)
      : [stateValue(field), { code: `seen_${name}`, type: field.type }];
  }
  if (registration.kind === "value") {
    return ["value", "seen"].map((role) => ({
      code: `${role}_${name}`,
      type: watchedType(handler),
    }));
  }
  return registration.kind === "on" ? latestPayload(codegen, handler, registration.origin) : [];
}

function seenField(
  codegen: Codegen,
  { name: handler }: Handler,
  { type, initial, node, name }: StateScalar,
): StaticObject {
  const value = staticConstant(createScope(codegen), node, initial, type);
  const label = `previous ${name} of ${handler}`;
  return { name: `seen_${handler}`, category: "tasks", type, initializer: value, label };
}

/** The value a run saw last, which is `prev` for the next one. */
function seenValue(codegen: Codegen, handler: Handler): readonly StaticObject[] {
  const { registration, unit, name } = handler;
  if (unit.params.length < 2) {
    return [];
  }
  if (registration.kind === "value") {
    const label = `previous value of ${name}`;
    return [{ name: `seen_${name}`, category: "tasks", type: watchedType(handler), label }];
  }
  const field = registration.kind === "watch" ? registration.field : undefined;
  return field?.kind === "scalar" ? [seenField(codegen, handler, field)] : [];
}

function loadFrame(
  codegen: Codegen,
  handler: Handler,
  seen: readonly StaticObject[],
): readonly string[] {
  const { name, registration } = handler;
  const values = latestValues(codegen, handler);
  const [latest] = values;
  const update = seen.map((object) => {
    const storing = { node: registration.node, type: object.type, value: latest?.code ?? "0" };
    return `${putValue(codegen, object.name, storing)};`;
  });
  return [...storeArguments(codegen, handler, values), ...update, `frame_${name}.state = 0;`];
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
      ...frameDrops(codegen, handler),
      ...finishCalls(registration),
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
  return { statics, prototypes: [], functions, init: seenInit(codegen, handler, seen) };
}

function seenInit(
  codegen: Codegen,
  handler: Handler,
  seen: readonly StaticObject[],
): CodeUnit["init"] {
  const field = watchedField(handler);
  if (!field || !codegen.model.persist.has(field.name)) {
    return NO_INIT;
  }
  return { 0: seen.map((object) => `${object.name} = g_state.${field.cName};`), 1: [] };
}

/* ---- Tasks ---- */

/** What a task does each time it wakes up, unless its own poll function is all that it needs. */
function taskSteps(codegen: Codegen, handler: Handler): readonly string[] {
  if (!handler.unit.suspends) {
    return ["(void)raw;", "(void)ctx;", call(codegen, handler, []), "return PANIO_POLL_READY;"];
  }
  const drops = frameDrops(codegen, handler);
  const poll = `poll_${handler.unit.cName}(raw, ctx)`;
  const wait = `if (${poll} == PANIO_POLL_PENDING) return PANIO_POLL_PENDING;`;
  return drops.length === 0 ? [] : [wait, ...drops, "return PANIO_POLL_READY;"];
}

function task(codegen: Codegen, handler: Handler): CodeUnit {
  const { name, unit, registration } = handler;
  const core: CoreId = registration.kind === "spawn1" ? 1 : 0;
  const frame = frameOf(codegen, handler);
  const steps = taskSteps(codegen, handler);
  const poll = steps.length === 0 ? `poll_${unit.cName}` : `run_${name}`;
  const argument = frame ? `&frame_${name}` : "NULL";
  const signature = `static panio_poll_t run_${name}(void *raw, const panio_ctx_t *ctx)`;
  const spawn = [
    ...(frame ? storeArguments(codegen, handler, []) : []),
    `panio_rt_spawn(&g_rt${core}, ${poll}, ${argument});`,
  ];
  return {
    statics: frame ? [{ name: `frame_${name}`, category: "tasks", type: frame, label: name }] : [],
    prototypes: [],
    functions: steps.length === 0 ? [] : defineFunction(signature, steps),
    init: { ...NO_INIT, [core]: spawn },
  };
}

/* ---- Timers and watchers ---- */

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

/** Leaves out writes that brought the old value back. */
function compareField(codegen: Codegen, { node, cName, type }: StateScalar): readonly string[] {
  return [
    `${declare(type, "value")} = g_state.${cName};`,
    `${declare(type, "prev")} = g_prev.${cName};`,
    `if (${isSameValue(codegen, type, "value", "prev")}) return;`,
    `g_prev.${cName} = ${sharedValue(codegen, { node, type, value: "value" })};`,
  ];
}

function watchedValues(codegen: Codegen, field: StateField): readonly Expr[] {
  return field.kind === "array"
    ? arrayValue(codegen, field)
    : ["value", "prev"].map((code) => ({ code, type: field.type }));
}

/** Keeps an array on the heap alive for a handler that can replace it in its state field. */
function notify(codegen: Codegen, handler: Handler, values: readonly Expr[]): readonly string[] {
  const param = heapParam(handler);
  const [value] = values;
  if (param === undefined || value === undefined || handler.unit.suspends) {
    return [call(codegen, handler, values)];
  }
  const held = { ...param, code: "held" };
  return [
    "{",
    `${declare(value.type, held.code)} = NULL;`,
    `${putCall(codegen, handler.registration.node, held, value.code)};`,
    call(codegen, handler, [{ ...value, code: held.code }]),
    drop(codegen, held, held.code),
    "}",
  ];
}

function watcher(codegen: Codegen, field: StateField, handlers: readonly Handler[]): CodeUnit {
  const { name, cName } = field;
  const bit = codegen.watched.get(name) ?? 0;
  const values = watchedValues(codegen, field);
  const body = [
    "(void)user_ctx;",
    ...(field.kind === "scalar" ? compareField(codegen, field) : []),
    ...handlers.flatMap((handler) => notify(codegen, handler, values)),
    ...(field.kind === "scalar" && isManaged(field.type)
      ? [`${releaseValue(codegen, field.type, "prev")};`]
      : []),
  ];
  return {
    statics: [],
    prototypes: [],
    functions: defineFunction(`static void notify_${cName}(void *user_ctx)`, body),
    init: { 0: [`panio_rt_watch(&g_rt0, ${bit}, notify_${cName}, NULL);`], 1: [] },
  };
}

/* ---- Events ---- */

interface Subscriber {
  readonly handler: Handler;
  readonly origin: EventOrigin;
}

function subscriberOf(handler: Handler): readonly Subscriber[] {
  const { registration } = handler;
  return registration.kind === "on" ? [{ handler, origin: registration.origin }] : [];
}

const EVENT_TESTS: Readonly<Record<ButtonEvent | LinkEvent, string>> = {
  press: "event == PANIO_BUTTON_PRESS",
  release: "event == PANIO_BUTTON_RELEASE",
  change: "event != PANIO_BUTTON_LONG_PRESS",
  longPress: "event == PANIO_BUTTON_LONG_PRESS",
  connected: "event->arg0 != 0",
  disconnected: "event->arg0 == 0",
};

/** One guarded call for every handler of the events that `device` itself emits. */
function deviceCalls(
  codegen: Codegen,
  device: Device,
  subscribers: readonly Subscriber[],
  payload: readonly Expr[],
): readonly string[] {
  return subscribers.flatMap(({ handler, origin }) =>
    (origin.kind === "button" || origin.kind === "link") && origin.device === device
      ? [`if (${EVENT_TESTS[origin.event]}) ${call(codegen, handler, payload)}`]
      : [],
  );
}

function button(
  codegen: Codegen,
  device: ButtonDevice,
  subscribers: readonly Subscriber[],
): CodeUnit {
  const signature = `static void ${emitterOf(device)}(uint8_t event)`;
  const pressed: Expr = { code: "(event == PANIO_BUTTON_PRESS)", type: BOOL };
  const calls = deviceCalls(codegen, device, subscribers, [pressed]);
  return {
    statics: [],
    prototypes: [`${signature};`],
    functions: defineFunction(signature, calls.length === 0 ? ["(void)event;"] : calls),
    init: NO_INIT,
  };
}

/** An input that passes one value on with each of its events. */
interface InputEvents {
  readonly value: Expr;
  /** What each event asks of the value, in the order in which their handlers run. */
  readonly guards: Readonly<Record<string, string>>;
}

const TURN_EVENTS: InputEvents = { value: { code: "delta", type: I32 }, guards: { turn: "" } };

const EDGE_EVENTS: InputEvents = {
  value: { code: "level", type: BOOL },
  guards: { change: "", rise: "if (level) ", fall: "if (!level) " },
};

/** An async handler can start later, when the argument of the emitter is gone. */
function input(
  codegen: Codegen,
  device: DigitalInDevice | EncoderDevice,
  { value, guards }: InputEvents,
  subscribers: readonly Subscriber[],
): readonly CodeUnit[] {
  const own = subscribers.flatMap(({ handler, origin }) =>
    origin.kind !== "write" && origin.device === device ? [{ handler, event: origin.event }] : [],
  );
  const calls = Object.entries(guards).flatMap(([event, guard]) =>
    own
      .filter((subscriber) => subscriber.event === event)
      .map(({ handler }) => `${guard}${call(codegen, handler, [value])}`),
  );
  const isKept = own.some(({ handler: { unit } }) => unit.suspends && unit.params.length > 0);
  const latest = latestInput(device);
  const signature = `static void ${emitterOf(device)}(${declare(value.type, value.code)})`;
  const store = isKept ? `${latest} = ${value.code};` : `(void)${value.code};`;
  const label = `last event of ${device.name}`;
  const unit: CodeUnit = {
    statics: isKept ? [{ name: latest, category: "tasks", type: value.type, label }] : [],
    prototypes: [`${signature};`],
    functions: defineFunction(signature, [store, ...calls]),
    init: NO_INIT,
  };
  return own.length === 0 ? [] : [unit];
}

/** `source` is the event type and the id of what emits it. */
function listener(name: string, source: string, calls: readonly string[]): CodeUnit {
  const signature = `static void ${name}(const panio_isr_event_t *event, void *user_ctx)`;
  return {
    statics: [],
    prototypes: [],
    functions: defineFunction(signature, ["(void)event;", "(void)user_ctx;", ...calls]),
    init: { 0: [`panio_rt_on_event(&g_rt0, ${source}, ${name}, NULL);`], 1: [] },
  };
}

function link(
  codegen: Codegen,
  device: RadioDevice,
  subscribers: readonly Subscriber[],
): readonly CodeUnit[] {
  const type = device.kind === "Wifi" ? "PANIO_EVENT_WIFI" : "PANIO_EVENT_BLE";
  const calls = deviceCalls(codegen, device, subscribers, []);
  const name = `link_${cIdentifier(device.name)}`;
  return calls.length === 0 ? [] : [listener(name, `${type}, 0`, calls)];
}

function writtenObject(handler: Handler, { type, maxLength }: BleChar): readonly StaticObject[] {
  const name = writtenText(handler);
  const text: CType = { kind: "array", element: CHAR, length: maxLength + 1 };
  return type === "text" && handler.unit.params.length > 0
    ? [{ name, category: "tasks", type: text, label: `text of ${handler.name}` }]
    : [];
}

function writes(
  codegen: Codegen,
  bound: BoundChar,
  subscribers: readonly Subscriber[],
): readonly CodeUnit[] {
  const { char } = bound;
  const own = subscribers.filter(({ origin }) => origin.kind === "write" && origin.char === char);
  const calls = own.map(({ handler, origin }) =>
    call(codegen, handler, latestPayload(codegen, handler, origin)),
  );
  if (own.length === 0) {
    return [];
  }
  const [name, source] = [charName("write", bound), `PANIO_EVENT_BLE_WRITE, ${char.id}`];
  if (char.type === "bytes") {
    const delivery = { bound, handlers: own.map(({ handler }) => handler), calls };
    return [deliveryUnit(codegen, delivery), listener(name, source, deliverCalls(delivery))];
  }
  const statics = own.flatMap(({ handler }) => writtenObject(handler, char));
  return [{ ...listener(name, source, calls), statics }];
}

function eventUnits(
  codegen: Codegen,
  device: Device,
  subscribers: readonly Subscriber[],
): readonly CodeUnit[] {
  switch (device.kind) {
    case "Button": {
      return [button(codegen, device, subscribers)];
    }
    case "RotaryEncoder": {
      return input(codegen, device, TURN_EVENTS, subscribers);
    }
    case "DigitalIn": {
      return input(codegen, device, EDGE_EVENTS, subscribers);
    }
    case "Wifi": {
      return link(codegen, device, subscribers);
    }
    case "Ble": {
      const written = device.chars.flatMap((char) =>
        writes(codegen, { device, char }, subscribers),
      );
      return [...link(codegen, device, subscribers), ...written];
    }
    default: {
      return [];
    }
  }
}

/* ---- Watched functions ---- */

/** What the value of a watched function is compared to; the first one starts no handler. */
function firstValue(
  codegen: Codegen,
  handler: Handler,
  { returns: type }: FunctionUnit,
  value: string,
): readonly string[] {
  const { name, registration } = handler;
  const storing = { node: registration.node, type, value: `value_${name}` };
  const seen = handler.unit.suspends ? seenValue(codegen, handler) : [];
  return [
    `value_${name} = ${value};`,
    ...seen.map((object) => `${object.name} = ${sharedValue(codegen, storing)};`),
  ];
}

/** What a function returns when nothing changed, and after it ran the handler. */
interface Returns {
  readonly same: string;
  readonly changed: string;
}

/** Runs the handler if `value` is another one than the last. */
function compareValue(
  codegen: Codegen,
  handler: Handler,
  { returns: type }: FunctionUnit,
  { same, changed }: Returns,
): readonly string[] {
  const release = (value: string): readonly string[] =>
    isManaged(type) ? [`${releaseValue(codegen, type, value)};`] : [];
  const values = ["value", "prev"].map((code) => ({ code, type }));
  return [
    `${declare(type, "prev")} = value_${handler.name};`,
    `if (${isSameValue(codegen, type, "value", "prev")}) {`,
    ...release("value"),
    `return ${same};`,
    "}",
    `value_${handler.name} = value;`,
    call(codegen, handler, values),
    ...release("prev"),
    `return ${changed};`,
  ];
}

function lastValue({ name }: Handler, { returns: type }: FunctionUnit): StaticObject {
  return { name: `value_${name}`, category: "tasks", type, label: `last value of ${name}` };
}

function watchedFunction(codegen: Codegen, handler: Handler, read: FunctionUnit): CodeUnit {
  const { name } = handler;
  const functions = [
    ...defineFunction(
      `static void first_${name}(void)`,
      firstValue(codegen, handler, read, `${read.cName}()`),
    ),
    ...defineFunction(`static bool check_${name}(void)`, [
      `${declare(read.returns, "value")} = ${read.cName}();`,
      ...compareValue(codegen, handler, read, { same: "false", changed: "true" }),
    ]),
  ];
  return { statics: [lastValue(handler, read)], prototypes: [], functions, init: NO_INIT };
}

/* ---- Conditions ---- */

/** Runs the handler if `is_new` tells that the condition is met now. */
function compareMet(
  codegen: Codegen,
  handler: Handler,
  after: readonly string[],
): readonly string[] {
  const { name } = handler;
  return [
    `if (is_new != was_${name}) {`,
    `was_${name} = is_new;`,
    "if (is_new) {",
    call(codegen, handler, []),
    ...after,
    "}",
    "}",
  ];
}

function lastCheck({ name }: Handler): StaticObject {
  return { name: `was_${name}`, category: "tasks", type: BOOL, label: `last check of ${name}` };
}

function checkSteps(codegen: Codegen, handler: Handler, index: number): readonly string[] {
  const { name, condition, registration } = handler;
  if (condition === undefined) {
    return [];
  }
  const guard = index === 0 ? "if (next_condition == 0) {" : `if (next_condition <= ${index}) {`;
  const advance = `next_condition = ${index + 1};`;
  const body =
    registration.kind === "value"
      ? [`if (check_${name}()) {`, advance, "return true;", "}"]
      : [
          `is_new = ${condition.cName}();`,
          ...compareMet(codegen, handler, [advance, "return true;"]),
        ];
  return [guard, ...body, "}"];
}

/**
 * One check for all watched functions and for the conditions of `when`, which start out as not met.
 * It ends with the first handler that runs, resuming at the next one so a cycle cannot starve others.
 */
function conditionUnits(codegen: Codegen, own: readonly Handler[]): readonly CodeUnit[] {
  if (own.length === 0) {
    return [];
  }
  const whens = own.filter(({ registration }) => registration.kind === "when");
  const nextType: CType = own.length < 255 ? U8 : { kind: "scalar", name: "u16" };
  const statics: readonly StaticObject[] = [
    ...whens.map(lastCheck),
    { name: "next_condition", category: "tasks", type: nextType, label: "next condition" },
  ];
  const functions = defineFunction("static bool check_conditions(void)", [
    ...(whens.length === 0 ? [] : ["bool is_new;"]),
    ...own.flatMap((handler, index) => checkSteps(codegen, handler, index)),
    "next_condition = 0;",
    "return false;",
  ]);
  const init = { ...NO_INIT, 0: ["panio_rt_on_settled(&g_rt0, check_conditions);"] };
  return [{ statics, prototypes: [], functions, init }];
}

/* ---- Async functions of `watch` and `when` ---- */

const PAUSED = "PANIO_POLL_PENDING";

/** The first value and the result of a `when` before it differ: a condition starts out as not met. */
function pollSteps(codegen: Codegen, handler: Handler, read: FunctionUnit): readonly string[] {
  const { name, registration } = handler;
  if (registration.kind === "when") {
    return [...compareMet(codegen, handler, []), `return ${PAUSED};`];
  }
  return [
    `if (!has_${name}) {`,
    `has_${name} = true;`,
    ...firstValue(codegen, handler, read, "value"),
    `return ${PAUSED};`,
    "}",
    ...compareValue(codegen, handler, read, { same: PAUSED, changed: PAUSED }),
  ];
}

function pollObjects(handler: Handler, read: FunctionUnit): readonly StaticObject[] {
  const { name, registration } = handler;
  if (registration.kind === "when") {
    return [lastCheck(handler)];
  }
  const label = `whether ${name} has a value`;
  return [lastValue(handler, read), { name: `has_${name}`, category: "tasks", type: BOOL, label }];
}

/** A task that runs the function to its end, looks at the result and sleeps, again and again. */
function poller(codegen: Codegen, handler: Handler, read: FunctionUnit, pauseMs: number): CodeUnit {
  const { name, registration } = handler;
  const type = codegen.functions.get(read)?.frame;
  const frame = `reading_${name}`;
  const result = registration.kind === "when" ? "is_new" : "value";
  const run = type && [
    `if (poll_${read.cName}(&${frame}, ctx) == PANIO_POLL_PENDING) return PANIO_POLL_PENDING;`,
    `${frame}.state = 0;`,
  ];
  return {
    statics: [
      ...(type
        ? [{ name: frame, category: "tasks", type, label: `function of ${name}` } as const]
        : []),
      ...pollObjects(handler, read),
    ],
    prototypes: [],
    functions: defineFunction(
      `static panio_poll_t read_${name}(void *raw, const panio_ctx_t *ctx)`,
      [
        "(void)raw;",
        ...(run ?? []),
        `${declare(read.returns, result)} = ${type ? `${frame}.ret` : `${read.cName}()`};`,
        `panio_rt_sleep_ms(ctx->rt, ctx->task_id, ${pauseMs}u);`,
        ...pollSteps(codegen, handler, read),
      ],
    ),
    init: { ...NO_INIT, 0: [`panio_rt_spawn(&g_rt0, read_${name}, NULL);`] },
  };
}

/* ---- Program ---- */

function watchedField({ registration }: Handler): StateField | undefined {
  return registration.kind === "watch" ? registration.field : undefined;
}

function readUnits(codegen: Codegen, handler: Handler, read: FunctionUnit): readonly CodeUnit[] {
  const { registration } = handler;
  if ("pauseMs" in registration && registration.pauseMs !== undefined) {
    return [poller(codegen, handler, read, registration.pauseMs)];
  }
  return registration.kind === "value" ? [watchedFunction(codegen, handler, read)] : [];
}

function handlerUnits(codegen: Codegen, handler: Handler): readonly CodeUnit[] {
  const { registration, unit, condition } = handler;
  if (registration.kind === "spawn" || registration.kind === "spawn1") {
    return [task(codegen, handler)];
  }
  const frame = unit.suspends ? frameOf(codegen, handler) : undefined;
  return [
    ...(frame ? [asyncHandler(codegen, handler, frame)] : []),
    ...(registration.kind === "every" ? [timer(codegen, handler, registration)] : []),
    ...(condition ? readUnits(codegen, handler, condition) : []),
  ];
}

/** Like other conditions, a `watch` gets its first value before all tasks run, and a `when` after. */
function startRank({ registration }: Handler): number {
  if (!isPolled(registration)) {
    return 1;
  }
  return registration.kind === "value" ? 0 : 2;
}

export function emitHandlers(codegen: Codegen, handlers: readonly Handler[]): readonly CodeUnit[] {
  const watched = Map.groupBy(handlers, watchedField);
  const subscribers = handlers.flatMap(subscriberOf);
  const checked = handlers.filter(
    ({ condition, registration }) => condition !== undefined && !isPolled(registration),
  );
  const started = handlers.toSorted((a, b) => startRank(a) - startRank(b));
  const devices = [...codegen.model.devices.values()];
  return [
    ...started.flatMap((handler) =>
      labelHandlers(codegen, [handler], handlerUnits(codegen, handler)),
    ),
    ...[...watched].flatMap(([field, group]) =>
      field ? labelHandlers(codegen, group, [watcher(codegen, field, group)]) : [],
    ),
    ...devices.flatMap((device) => {
      const owners = subscribers
        .filter(({ origin }) => origin.device === device)
        .map((s) => s.handler);
      return labelHandlers(codegen, owners, eventUnits(codegen, device, subscribers));
    }),
    ...labelHandlers(codegen, checked, conditionUnits(codegen, checked)),
  ];
}
