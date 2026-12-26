import type { Node } from "typescript/ast";

import { dynamicField } from "../analysis/refs.ts";
import { headerOf, pointerTo, spell } from "../ctypes.ts";
import { arrayType, headerInitializer } from "../lower/arrays.ts";
import { allUnits } from "../lower/per-unit.ts";
import { stringLiteral } from "../lower/values.ts";
import type { ArrayInstance, ArrayParam, CType, Codegen, StaticObject } from "../types.ts";
import { defineFunction } from "./format.ts";

/** The elements of an array that has storage of its own. */
export function elementsObject(array: ArrayInstance): StaticObject {
  const { code, name, capacity, isGrowable, storage, initializer } = array;
  return {
    name: code,
    category: storage === "state" ? "state" : "arrays",
    type: arrayType(array),
    label: `${name} (array of ${isGrowable ? "up to " : ""}${capacity})`,
    ...(initializer !== undefined && { initializer }),
    ...(storage === "flash" && { isInFlash: true }),
  };
}

/** Other arrays belong to a task frame or to the state. */
function arrayObject(array: ArrayInstance): readonly StaticObject[] {
  const { storage } = array;
  return storage === "flash" || storage === "static" ? [elementsObject(array)] : [];
}

function headerObject(array: ArrayInstance): readonly StaticObject[] {
  const { header, name, element, storage, isGrowable } = array;
  if (header === undefined || storage === "frame" || (storage === "state" && isGrowable)) {
    return [];
  }
  const type = headerOf(element);
  const label = `${name} (array header)`;
  return [{ name: header, category: "arrays", type, label, initializer: headerInitializer(array) }];
}

function pointerObject({ name, code, element }: ArrayParam): StaticObject {
  const type = pointerTo(headerOf(element));
  return { name: code, category: "arrays", type, label: `${name} (pointer to an array)` };
}

/** Headers come after the arrays that they point to. */
function objectsOf(instances: readonly ArrayInstance[]): readonly StaticObject[] {
  return [...instances.flatMap(arrayObject), ...instances.flatMap(headerObject)];
}

/** Whether a state field points to the array, and so comes after it. */
function isInitial({ analysis, model }: Codegen, node: Node): boolean {
  return [...model.state.values()].some(
    (field) =>
      field.kind === "array" &&
      field.array === node &&
      dynamicField(analysis, field.array) !== undefined,
  );
}

/** The arrays that the state fields with a pointer start with. */
export function initialObjects(codegen: Codegen): readonly StaticObject[] {
  const initial = [...codegen.arrays].filter(([node]) => isInitial(codegen, node));
  return objectsOf(initial.flatMap(([, units]) => [...units.values()]));
}

export function arrayObjects(codegen: Codegen): readonly StaticObject[] {
  const others = [...codegen.arrays].filter(([node]) => !isInitial(codegen, node));
  const instances = others.flatMap(([, units]) => [...units.values()]);
  return [...objectsOf(instances), ...[...codegen.pointers.values()].map(pointerObject)];
}

/** The arrays that generated code still refers to. */
export function usedArrays(
  { arrays }: Codegen,
  used: ReadonlySet<string>,
): readonly ArrayInstance[] {
  return allUnits(arrays).filter(
    ({ storage, code }) => (storage !== "flash" && storage !== "static") || used.has(code),
  );
}

export function defineTexts({ texts }: Codegen, used: ReadonlySet<string>): readonly string[] {
  return [...texts]
    .filter(([, name]) => used.has(name))
    .map(
      ([literal, name]) => `static const char ${name}[] PANIO_PROGMEM = ${stringLiteral(literal)};`,
    );
}

function defineRead(name: string, type: CType): readonly string[] {
  const spelled = spell(type);
  const returns = spelled.endsWith("*") ? spelled : `${spelled} `;
  return defineFunction(`static inline ${returns}${name}(${pointerToConst(spelled)}from)`, [
    `${returns}value;`,
    "PANIO_READ_FLASH(&value, from, sizeof value);",
    "return value;",
  ]);
}

function pointerToConst(spelled: string): string {
  return spelled.endsWith("*") ? `${spelled}const *` : `const ${spelled} *`;
}

/** Callbacks do not always look at the element that they get, so some readers are not used. */
export function defineFlashReads(
  { flashReads }: Codegen,
  used: ReadonlySet<string>,
): readonly string[] {
  const readers = [...flashReads].filter(([name]) => used.has(name));
  return readers.flatMap(([name, type]) => defineRead(name, type));
}

/** Reads through a header, which tells whether the data is in flash. */
export function defineHeaderReads(
  { headerReads }: Codegen,
  used: ReadonlySet<string>,
): readonly string[] {
  const readers = [...headerReads].filter(([name]) => used.has(name));
  return readers.flatMap(([name, element]) => {
    const spelled = spell(element);
    const returns = spelled.endsWith("*") ? spelled : `${spelled} `;
    const header = `const ${headerOf(element).name} *array`;
    return defineFunction(`static inline ${returns}${name}(${header}, uint16_t index)`, [
      "if ((array->flags & PANIO_ARR_FLASH) == 0) return array->data[index];",
      `${returns}value;`,
      "PANIO_READ_FLASH(&value, &array->data[index], sizeof value);",
      "return value;",
    ]);
  });
}
