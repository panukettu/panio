import { VOID, byAlignment, declare } from "../ctypes.ts";
import { arrayOf, arrayType } from "../lower/arrays.ts";
import { createScope } from "../lower/functions.ts";
import { coerce, constantExpr } from "../lower/values.ts";
import type {
  CType,
  CodeUnit,
  Codegen,
  Field,
  StateField,
  StateScalar,
  StaticObject,
  StructType,
} from "../types.ts";
import { defineFunction, initializer } from "./format.ts";

/** A field as C declares it. */
interface FieldValue {
  readonly type: CType;
  readonly initial: string;
}

function fieldValue(codegen: Codegen, field: StateField): FieldValue {
  const scope = createScope(codegen);
  if (field.kind === "scalar") {
    const { initial, type, node } = field;
    return { type, initial: coerce(scope, node, constantExpr(scope, initial), type) };
  }
  const array = arrayOf(scope, field.array);
  return array === undefined
    ? { type: VOID, initial: "{0}" }
    : { type: arrayType(array), initial: array.initializer ?? "{0}" };
}

function stateObject(
  codegen: Codegen,
  name: string,
  label: string,
  fields: readonly StateField[],
): StaticObject {
  const values = fields.map((field) => ({ field, ...fieldValue(codegen, field) }));
  const type: StructType = {
    kind: "struct",
    role: "record",
    name: `panio_${name}_t`,
    fields: byAlignment(
      codegen.analysis.project.board.hal,
      values.map(({ field, type: fieldType }): Field => ({
        name: field.cName,
        type: fieldType,
        shared: name === "state" && codegen.ownership.sharedState.has(field.name),
      })),
    ),
  };
  const entries = values.map(({ field, initial: value }) => [field.cName, value] as const);
  const initial = initializer(Object.fromEntries(entries));
  return { name: `g_${name}`, category: "state", type, initializer: initial, label };
}

function setter({ cName, type }: StateScalar, bit: number): readonly string[] {
  return defineFunction(`static void state_set_${cName}(${declare(type, "value")})`, [
    `if (g_state.${cName} == value) return;`,
    `g_state.${cName} = value;`,
    `panio_rt_mark_dirty(&g_rt0, ${bit});`,
  ]);
}

/** Watchers live on core 0, so writes from either core mark its executor dirty. */
export function emitState(codegen: Codegen, isWritten: (setter: string) => boolean): CodeUnit {
  const fields = [...codegen.model.state.values()];
  const watched = fields
    .filter((field) => field.kind === "scalar")
    .filter(({ name }) => codegen.watched.has(name));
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
