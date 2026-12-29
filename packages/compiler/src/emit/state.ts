import { dynamicField } from "../analysis/refs.ts";
import { VOID, byAlignment, declare, headerOf, pointerTo } from "../ctypes.ts";
import { arrayOf, arrayType, headerInitializer, staticConstant } from "../lower/arrays.ts";
import { pointerOf } from "../lower/elements.ts";
import { createScope } from "../lower/functions.ts";
import { putValue } from "../lower/managed.ts";
import { allUnits } from "../lower/per-unit.ts";
import { fieldPointer } from "../lower/pointers.ts";
import { isSameValue } from "../lower/values.ts";
import type {
  ArrayParam,
  CType,
  CodeUnit,
  Codegen,
  Field,
  FunctionScope,
  StateArray,
  StateField,
  StateScalar,
  StaticObject,
  StructType,
} from "../types.ts";
import { elementsObject, initialObjects } from "./arrays.ts";
import { defineFunction, initializer } from "./format.ts";

/** A field as C declares it. */
interface FieldValue {
  readonly type: CType;
  readonly initial: string;
}

/** A field that points to an array; one on the heap is created when the program starts. */
function pointerValue(
  scope: FunctionScope,
  { array }: StateArray,
  { element }: ArrayParam,
): FieldValue {
  const isOnHeap = scope.codegen.analysis.heap?.arrays.has(array) === true;
  const initial = isOnHeap ? undefined : arrayOf(scope, array);
  return {
    type: pointerTo(headerOf(element)),
    initial: initial === undefined ? "NULL" : pointerOf(initial),
  };
}

function fieldValue(codegen: Codegen, field: StateField): FieldValue {
  const scope = createScope(codegen);
  if (field.kind === "scalar") {
    const { initial, type, node } = field;
    return { type, initial: staticConstant(scope, node, initial, type) };
  }
  const pointer = fieldPointer(codegen, dynamicField(codegen.analysis, field.array));
  if (pointer !== undefined) {
    return pointerValue(scope, field, pointer);
  }
  const array = arrayOf(scope, field.array);
  if (array === undefined) {
    return { type: VOID, initial: "{0}" };
  }
  return array.isGrowable
    ? { type: headerOf(array.element), initial: headerInitializer(array) }
    : { type: arrayType(array), initial: array.initializer ?? "{0}" };
}

/** An array that grows has its header in `g_state` and its elements outside. */
function growingElements({ arrays }: Codegen): readonly StaticObject[] {
  return allUnits(arrays)
    .filter(({ storage, isGrowable }) => storage === "state" && isGrowable)
    .map(elementsObject);
}

/** Marks a change that only conditions look at. The bits of watched fields start at 0. */
const CONDITION_BIT = 31;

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

/** Wakes the executors that have to look at a field again. */
function marks({ watched, conditions }: Codegen, name: string): readonly string[] {
  const bit = watched.get(name);
  const isRead = conditions.sharedFields.has(name);
  return [
    ...(bit === undefined ? [] : [`panio_rt_mark_dirty(&g_rt0, ${bit});`]),
    ...(isRead && bit === undefined ? [`panio_rt_mark_dirty(&g_rt0, ${CONDITION_BIT});`] : []),
    ...(isRead ? [`panio_rt_mark_dirty(&g_rt1, ${CONDITION_BIT});`] : []),
  ];
}

function setter(codegen: Codegen, field: StateScalar): readonly string[] {
  const { name, cName, type, node } = field;
  const place = `g_state.${cName}`;
  return defineFunction(`static void state_set_${cName}(${declare(type, "value")})`, [
    `if (${isSameValue(codegen, type, place, "value")}) return;`,
    `${putValue(codegen, place, { node, type, value: "value" })};`,
    ...(codegen.model.persist.has(name) ? ["panio_persist_changed();"] : []),
    ...marks(codegen, name),
  ]);
}

/** Watchers live on core 0, so writes from either core mark its executor dirty. Conditions can be on both. */
export function emitState(codegen: Codegen, isWritten: (setter: string) => boolean): CodeUnit {
  const fields = [...codegen.model.state.values()];
  const scalars = fields.filter((field) => field.kind === "scalar");
  const watched = scalars.filter(({ name }) => codegen.watched.has(name));
  const written = scalars.filter(({ cName }) => isWritten(`state_set_${cName}`));
  return {
    statics: [
      ...growingElements(codegen),
      ...initialObjects(codegen),
      ...(fields.length === 0 ? [] : [stateObject(codegen, "state", "program.state", fields)]),
      ...(watched.length === 0
        ? []
        : [stateObject(codegen, "prev", "previous values of watched state", watched)]),
    ],
    prototypes: [],
    functions: written.flatMap((field) => setter(codegen, field)),
    init: { 0: [], 1: [] },
  };
}
