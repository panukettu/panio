import { BOOL } from "../ctypes.ts";
import type { CType, Codegen, Handler, Registration } from "../types.ts";
import { unitOf } from "./functions.ts";
import { uniqueName } from "./values.ts";

function stemOf(codegen: Codegen, registration: Registration): string {
  switch (registration.kind) {
    case "on": {
      return uniqueName(codegen, "on", `${registration.device.name}_${registration.event}`);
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

/** Types of the values a handler is called with; it may take fewer of them. */
function argumentTypes(registration: Registration): readonly CType[] {
  if (registration.kind === "watch") {
    return [registration.field.type, registration.field.type];
  }
  return registration.kind === "on" && registration.event === "change" ? [BOOL] : [];
}

export function lowerHandlers(codegen: Codegen): readonly Handler[] {
  return codegen.model.registrations.map((registration) => {
    const name = stemOf(codegen, registration);
    const role = { name, args: argumentTypes(registration) };
    return { registration, name, unit: unitOf(codegen, registration.handler, role) };
  });
}
