import { recordBytes } from "../analysis/persist.ts";
import { configValue } from "../analysis/refs.ts";
import { U32, spell } from "../ctypes.ts";
import { projectLabel } from "../labels.ts";
import { symbolName } from "../lower/values.ts";
import type { CodeUnit, Codegen, PersistedField, StaticObject } from "../types.ts";
import { defineFunction } from "./format.ts";

function capture(
  codegen: Codegen,
  { field, id, symbols }: PersistedField,
  index: number,
): string[] {
  const value = `g_state.${field.cName}`;
  if (field.type.name === "symbol") {
    return [
      `switch (${value}) {`,
      ...[...symbols].map(
        ([text, hash]) =>
          `case ${symbolName(codegen, text)}: panio_persist_put(${index}, ${id}u, ${hash}u); break;`,
      ),
      "}",
    ];
  }
  const bits =
    field.type.name === "f32" ? `(panio_persist_bits_t){.number = ${value}}.bits` : value;
  return [`panio_persist_put(${index}, ${id}u, ${bits});`];
}

function restore(codegen: Codegen, { field, symbols }: PersistedField, index: number): string[] {
  const place = `g_state.${field.cName}`;
  const value = `panio_persist_get(${index})`;
  const previous = codegen.watched.has(field.name) ? [`g_prev.${field.cName} = ${place};`] : [];
  if (field.type.name === "symbol") {
    return [
      `switch (${value}) {`,
      ...[...symbols].map(
        ([text, hash]) => `case ${hash}u: ${place} = ${symbolName(codegen, text)}; break;`,
      ),
      "}",
      ...previous,
    ];
  }
  const read =
    field.type.name === "f32"
      ? `(panio_persist_bits_t){.bits = ${value}}.number`
      : `(${spell(field.type)})${value}`;
  return [`${place} = ${read};`, ...previous];
}

/** What the program tells the runtime: the values to save, and when. */
function saveFunctions(codegen: Codegen, fields: readonly PersistedField[]): readonly string[] {
  const { debounceMs, limitMs } = codegen.model.saveDelay;
  return [
    ...defineFunction(
      "void panio_persist_capture(void)",
      fields.flatMap((entry, index) => capture(codegen, entry, index)),
    ),
    ...defineFunction("void panio_persist_changed(void)", [
      `panio_persist_touch(${debounceMs}u, ${limitMs}u);`,
    ]),
  ];
}

export function emitPersist(codegen: Codegen): CodeUnit {
  const fields = [...codegen.model.persist.values()];
  const node = configValue(codegen.analysis, codegen.model.node, "persist") ?? codegen.model.node;
  const label = { ...projectLabel(codegen, node, "program.persist"), group: "persist" } as const;
  codegen.labels.set("g_persist", label);
  codegen.labels.set("panio_persist_capture", label);
  codegen.labels.set("panio_persist_changed", label);
  const bytes = recordBytes(fields.length);
  const pages = Math.ceil(bytes / 256);
  const length = codegen.analysis.project.board.hal === "rp2" ? pages * 64 : bytes / 4;
  const buffer: StaticObject = {
    name: "g_persist",
    category: "state",
    label: "persist record",
    type: { kind: "array", element: U32, length },
  };
  return {
    statics: [buffer],
    prototypes: [],
    functions: saveFunctions(codegen, fields),
    init: {
      0: [
        `panio_persist_load(&g_rt0, g_persist, ${fields.length});`,
        ...fields.flatMap((entry, index) => restore(codegen, entry, index)),
      ],
      1: [],
    },
  };
}
