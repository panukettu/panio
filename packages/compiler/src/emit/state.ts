import { byAlignment, declare } from "../ctypes.ts";
import { createScope } from "../lower/functions.ts";
import { coerce, constantExpr } from "../lower/values.ts";
import type { CodeUnit, Codegen, Field, StateField, StaticObject, StructType } from "../types.ts";
import { defineFunction, initializer } from "./format.ts";

function initialValue(codegen: Codegen, { initial, type, node }: StateField): string {
  const scope = createScope(codegen);
  return coerce(scope, node, constantExpr(scope, initial), type);
}

function stateObject(
  codegen: Codegen,
  name: string,
  label: string,
  fields: readonly StateField[],
): StaticObject {
  const values = fields.map((field) => [field.cName, initialValue(codegen, field)] as const);
  const type: StructType = {
    kind: "struct",
    role: "record",
    name: `panio_${name}_t`,
    fields: byAlignment(
      codegen.analysis.project.board.hal,
      fields.map((field): Field => ({
        name: field.cName,
        type: field.type,
        shared: name === "state" && codegen.ownership.sharedState.has(field.name),
      })),
    ),
  };
  const initial = initializer(Object.fromEntries(values));
  return { name: `g_${name}`, category: "state", type, initializer: initial, label };
}

function setter({ cName, type }: StateField, bit: number): readonly string[] {
  return defineFunction(`static void state_set_${cName}(${declare(type, "value")})`, [
    `if (g_state.${cName} == value) return;`,
    `g_state.${cName} = value;`,
    `panio_rt_mark_dirty(&g_rt0, ${bit});`,
  ]);
}

/** Watchers live on core 0, so writes from either core mark its executor dirty. */
export function emitState(codegen: Codegen, isWritten: (setter: string) => boolean): CodeUnit {
  const fields = [...codegen.model.state.values()];
  const watched = fields.filter(({ name }) => codegen.watched.has(name));
  const written = watched.filter(({ cName }) => isWritten(`state_set_${cName}`));
  return {
    statics: [
      ...(fields.length === 0 ? [] : [stateObject(codegen, "state", "program.state", fields)]),
      ...(watched.length === 0
        ? []
        : [stateObject(codegen, "prev", "previous values of watched state", watched)]),
    ],
    prototypes: [],
    functions: written.flatMap((field) => setter(field, codegen.watched.get(field.name) ?? 0)),
    init: { 0: [], 1: [] },
  };
}
