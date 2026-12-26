import { spell } from "../ctypes.ts";
import { arrayType } from "../lower/arrays.ts";
import { stringLiteral } from "../lower/values.ts";
import type { ArrayInstance, CType, Codegen, StaticObject } from "../types.ts";
import { defineFunction } from "./format.ts";

/** Arrays with storage of their own; those in a task frame belong to the frame. */
export function arrayObjects({ arrays }: Codegen): readonly StaticObject[] {
  return [...arrays.values()]
    .filter(({ storage }) => storage !== "frame")
    .map((array): StaticObject => {
      const { code, name, length, storage, initializer } = array;
      return {
        name: code,
        category: "arrays",
        type: arrayType(array),
        label: `${name} (array of ${length})`,
        ...(initializer !== undefined && { initializer }),
        ...(storage === "flash" && { isInFlash: true }),
      };
    });
}

/** The arrays that generated code still refers to. */
export function usedArrays(
  { arrays }: Codegen,
  used: ReadonlySet<string>,
): readonly ArrayInstance[] {
  return [...arrays.values()].filter(({ storage, code }) => storage === "frame" || used.has(code));
}

export function defineTexts({ texts }: Codegen): readonly string[] {
  return [...texts].map(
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

export function defineFlashReads({ flashReads }: Codegen): readonly string[] {
  return [...flashReads].flatMap(([name, type]) => defineRead(name, type));
}
