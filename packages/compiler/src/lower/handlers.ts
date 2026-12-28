import { dynamicField, isReadonlySource } from "../analysis/refs.ts";
import { returnedArray } from "../analysis/results.ts";
import { fieldSource } from "../analysis/usage.ts";
import { BOOL, I32 } from "../ctypes.ts";
import type {
  ArrayView,
  CType,
  Codegen,
  EventOrigin,
  FunctionUnit,
  Handler,
  Registration,
  StateField,
  ValueRegistration,
  WatchRegistration,
} from "../types.ts";
import { arrayOf, handlerSlot } from "./arrays.ts";
import { connectArrays, headerPointer } from "./elements.ts";
import { createScope, declaredName, unitOf } from "./functions.ts";
import { fieldPointer } from "./pointers.ts";
import { payloadType } from "./radios.ts";
import { fail, uniqueName } from "./values.ts";

function eventName(origin: EventOrigin): string {
  const event = origin.kind === "write" ? `${origin.char.name}_write` : origin.event;
  return `${origin.device.name}_${event}`;
}

/** The stem of the C names for a watched function. */
export function valueName(codegen: Codegen, registration: ValueRegistration): string {
  const { watchedValues } = codegen;
  const known = watchedValues.get(registration);
  if (known !== undefined) {
    return known;
  }
  const name = uniqueName(codegen, "watch", declaredName(registration.read) ?? "value");
  watchedValues.set(registration, name);
  return name;
}

function stemOf(codegen: Codegen, registration: Registration): string {
  switch (registration.kind) {
    case "on": {
      return uniqueName(codegen, "on", eventName(registration.origin));
    }
    case "every": {
      return uniqueName(codegen, "every", `${registration.periodMs}ms`);
    }
    case "watch": {
      return uniqueName(codegen, "watch", registration.field.name);
    }
    case "value": {
      return valueName(codegen, registration);
    }
    case "when": {
      return uniqueName(codegen, "when", declaredName(registration.condition) ?? "met");
    }
    default: {
      return uniqueName(codegen, "task", registration.kind === "spawn1" ? "core1" : "core0");
    }
  }
}

function payloadTypes(origin: EventOrigin): readonly CType[] {
  switch (origin.kind) {
    case "write": {
      return [payloadType(origin.char.type)];
    }
    case "turn": {
      return [I32];
    }
    default: {
      return origin.event === "change" ? [BOOL] : [];
    }
  }
}

/** The array behind a state field, which a watcher gets instead of a copy. */
export function watchedArray(codegen: Codegen, field: StateField): ArrayView | undefined {
  if (field.kind !== "array") {
    return undefined;
  }
  return (
    fieldPointer(codegen, dynamicField(codegen.analysis, field.array)) ??
    arrayOf(createScope(codegen), field.array)
  );
}

function watchedTypes(codegen: Codegen, field: StateField): readonly CType[] {
  if (field.kind === "scalar") {
    return [field.type, field.type];
  }
  const array = watchedArray(codegen, field);
  return array === undefined ? [] : [headerPointer(array).type];
}

/** Types of the values a handler is called with; it may take fewer of them. */
function argumentTypes(codegen: Codegen, registration: Registration): readonly CType[] {
  if (registration.kind === "watch") {
    return watchedTypes(codegen, registration.field);
  }
  if (registration.kind === "value") {
    const { returns } = unitOf(codegen, registration.read);
    return [returns, returns];
  }
  return registration.kind === "on" ? payloadTypes(registration.origin) : [];
}

function connectWatcher(
  codegen: Codegen,
  { field, node }: WatchRegistration,
  { arrayParams }: FunctionUnit,
): void {
  const array = watchedArray(codegen, field);
  const [parameter] = arrayParams.values();
  if (field.kind !== "array" || array === undefined || parameter === undefined) {
    return;
  }
  const scope = createScope(codegen);
  const source = fieldSource(codegen.analysis, field.array);
  if (!parameter.isReadonly && isReadonlySource(codegen.analysis, source)) {
    const message = `\`${field.name}\` is \`readonly\`, but the handler could change it; declare the parameter as \`readonly\``;
    fail(scope, node, message);
  }
  connectArrays(scope, array, parameter);
}

/** Only calls in the source fill in default values. */
function checkParameters(
  { analysis }: Codegen,
  { handler, node }: Registration,
  args: readonly CType[],
): void {
  const extra = handler.parameters[args.length];
  if (extra !== undefined) {
    const message = `nothing passes \`${extra.name.getText()}\` to this handler; leave it out, or call the function from a handler without it`;
    analysis.reporter.error(node, "UNSUPPORTED", message);
  }
}

/** Like a caller, a registration has the room for a new array that its handler returns. */
function resultSlot(codegen: Codegen, registration: Registration): ArrayView | undefined {
  const { handler } = registration;
  const isNew = returnedArray(codegen.analysis, handler)?.kind === "new";
  return isNew ? handlerSlot(codegen, registration, declaredName(handler) ?? "handler") : undefined;
}

function checkConnection(
  { analysis }: Codegen,
  { node }: Registration,
  { connection }: FunctionUnit,
): void {
  if (connection !== undefined) {
    analysis.reporter.error(node, "UNSUPPORTED", "only a route can answer a request");
  }
}

function conditionUnit(codegen: Codegen, registration: Registration): Pick<Handler, "condition"> {
  if (registration.kind === "value") {
    return { condition: unitOf(codegen, registration.read) };
  }
  return registration.kind === "when" ? { condition: unitOf(codegen, registration.condition) } : {};
}

function lowerHandler(codegen: Codegen, registration: Registration): Handler {
  const name = stemOf(codegen, registration);
  const args = argumentTypes(codegen, registration);
  checkParameters(codegen, registration, args);
  const out = resultSlot(codegen, registration);
  const role = { name, args, ...(out && { out: out.element }) };
  const unit = unitOf(codegen, registration.handler, role);
  checkConnection(codegen, registration, unit);
  if (registration.kind === "watch") {
    connectWatcher(codegen, registration, unit);
  }
  if (out !== undefined && unit.out !== undefined) {
    connectArrays(createScope(codegen), out, unit.out.array);
  }
  return {
    registration,
    name,
    unit,
    ...conditionUnit(codegen, registration),
    ...(out && { out }),
  };
}

export function lowerHandlers(codegen: Codegen): readonly Handler[] {
  return codegen.model.registrations.map((registration) => lowerHandler(codegen, registration));
}
