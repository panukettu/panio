import { BOOL } from "../ctypes.ts";
import type {
  ArrayInstance,
  CType,
  Codegen,
  EventOrigin,
  FunctionUnit,
  Handler,
  Registration,
  StateField,
} from "../types.ts";
import { arrayOf } from "./arrays.ts";
import { connectArrays, headerPointer } from "./elements.ts";
import { createScope, unitOf } from "./functions.ts";
import { CHAR_TYPES } from "./radios.ts";
import { uniqueName } from "./values.ts";

function eventName(origin: EventOrigin): string {
  const event = origin.kind === "write" ? `${origin.char.name}_write` : origin.event;
  return `${origin.device.name}_${event}`;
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
    default: {
      return uniqueName(codegen, "task", registration.kind === "spawn1" ? "core1" : "core0");
    }
  }
}

function payloadTypes(origin: EventOrigin): readonly CType[] {
  if (origin.kind === "write") {
    return [CHAR_TYPES[origin.char.type]];
  }
  return origin.event === "change" ? [BOOL] : [];
}

/** The array behind a state field, which a watcher gets instead of a copy. */
export function watchedArray(codegen: Codegen, field: StateField): ArrayInstance | undefined {
  return field.kind === "array" ? arrayOf(createScope(codegen), field.array) : undefined;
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
  return registration.kind === "on" ? payloadTypes(registration.origin) : [];
}

function connectWatcher(codegen: Codegen, field: StateField, unit: FunctionUnit): void {
  const array = watchedArray(codegen, field);
  const [parameter] = unit.arrayParams.values();
  if (array !== undefined && parameter !== undefined) {
    connectArrays(createScope(codegen), array, parameter);
  }
}

function lowerHandler(codegen: Codegen, registration: Registration): Handler {
  const name = stemOf(codegen, registration);
  const role = { name, args: argumentTypes(codegen, registration) };
  const unit = unitOf(codegen, registration.handler, role);
  if (registration.kind === "watch") {
    connectWatcher(codegen, registration.field, unit);
  }
  return { registration, name, unit };
}

export function lowerHandlers(codegen: Codegen): readonly Handler[] {
  return codegen.model.registrations.map((registration) => lowerHandler(codegen, registration));
}
