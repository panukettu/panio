import { U8, describeType, headerElement, isManaged } from "../ctypes.ts";
import values from "../drivers/heap-values.c" with { type: "text" };
import heap from "../drivers/heap.c" with { type: "text" };
import { splitSnippets } from "../drivers/snippets.ts";
import { variantTest } from "../lower/unions.ts";
import { ungroup } from "../lower/values.ts";
import type {
  CSnippet,
  CType,
  Codegen,
  CountedType,
  Field,
  HeapPlan,
  StaticObject,
  StructType,
} from "../types.ts";

const ARRAY_HELPERS = splitSnippets(heap);
const VALUE_HELPERS = splitSnippets(values);

/** The helper that adds or gives back one user of everything that a value of the type holds. */
function countHelper(helper: "release" | "retain", type: CType): string {
  const element = headerElement(type);
  if (type.kind === "scalar") {
    return `panio_string_${helper}`;
  }
  return element === undefined
    ? `panio_val_${helper}_${describeType(type)}`
    : `panio_arr_${helper}_${describeType(element)}`;
}

function expand(helpers: readonly CSnippet[], letter: string, name: string): readonly CSnippet[] {
  const word = new RegExp(`_${letter}(?=_t\\b|\\b)`, "gu");
  return helpers.map((helper) => ({
    name: helper.name.replaceAll(word, `_${name}`),
    code: helper.code.replaceAll(word, `_${name}`),
  }));
}

/** Elements that hold nothing have no helper to give it back. */
function arrayHelpers(element: CType): readonly CSnippet[] {
  const release = isManaged(element) ? countHelper("release", element) : undefined;
  const helpers = ARRAY_HELPERS.map(({ name, code }) => ({
    name,
    code:
      release === undefined
        ? code.replaceAll(/^.*PANIO_RELEASE_T.*\n/gmu, "")
        : code.replaceAll("PANIO_RELEASE_T", release),
  }));
  return expand(helpers, "T", describeType(element));
}

function countFields(
  fields: readonly Field[],
  helper: "release" | "retain",
  owner: string,
): readonly string[] {
  const place = helper === "retain" ? ", file, line" : "";
  const result = helper === "retain" ? "(void)" : "";
  return fields
    .filter(({ type }) => isManaged(type))
    .map(({ name, type }) => `${result}${countHelper(helper, type)}(${owner}.${name}${place});`);
}

function onlyIf(test: string, statements: readonly string[]): readonly string[] {
  return statements.length === 0
    ? []
    : [`if (${test}) {`, ...statements.map((line) => `  ${line}`), "}"];
}

/** An empty optional holds nothing, and a union only what belongs to its variant. */
function countStatements(
  codegen: Codegen,
  type: StructType,
  helper: "release" | "retain",
): readonly string[] {
  const common = type.fields.filter((field) => field.type.kind !== "union");
  const statements = countFields(common, helper, "value");
  if (type.role === "optional") {
    return onlyIf("value.some", statements);
  }
  const variants = type.union?.variants ?? [];
  return [
    ...statements,
    ...variants.flatMap((variant) => {
      const { payload } = variant;
      const own = payload
        ? countFields(payload.type.fields, helper, `value.as.${payload.name}`)
        : [];
      return onlyIf(ungroup(variantTest(codegen, type, "value", variant)), own);
    }),
  ];
}

function defineHelper(name: string, head: string, lines: readonly string[]): CSnippet {
  return { name, code: [`static ${head} {`, ...lines.map((line) => `  ${line}`), "}"].join("\n") };
}

function valueHelpers(codegen: Codegen, type: StructType): readonly CSnippet[] {
  const { name } = type;
  const [release, retain] = [countHelper("release", type), countHelper("retain", type)];
  return [
    defineHelper(
      release,
      `void ${release}(${name} value)`,
      countStatements(codegen, type, "release"),
    ),
    defineHelper(retain, `${name} ${retain}(${name} value, const char *file, uint16_t line)`, [
      ...countStatements(codegen, type, "retain"),
      "return value;",
    ]),
    ...expand(VALUE_HELPERS, "V", describeType(type)),
  ];
}

function helpersFor(codegen: Codegen, counted: CountedType): readonly CSnippet[] {
  if (counted.kind === "array") {
    return arrayHelpers(counted.element);
  }
  return counted.type.kind === "struct" ? valueHelpers(codegen, counted.type) : [];
}

/** The helpers that the program calls, and those that they call themselves. */
function usedHelpers(codegen: Codegen, used: ReadonlySet<string>): readonly CSnippet[] {
  const helpers = [...codegen.counted.values()].flatMap((counted) => helpersFor(codegen, counted));
  const wanted = new Set(used);
  for (const { name, code } of helpers.toReversed()) {
    for (const word of wanted.has(name) ? (code.match(/\w+/gu) ?? []) : []) {
      wanted.add(word);
    }
  }
  return helpers.filter(({ name }) => wanted.has(name));
}

/** What a program with arrays on the heap needs besides its own code. */
export interface HeapParts {
  readonly helpers: readonly CSnippet[];
  /** The memory for all arrays, if the program ever creates one. */
  readonly regions: readonly StaticObject[];
}

function regionOf({ bytes }: HeapPlan): StaticObject {
  return {
    name: "g_heap",
    category: "heap",
    type: { kind: "array", element: U8, length: bytes },
    isAligned: true,
    label: "memory.heap",
  };
}

/** What puts texts, messages and the bytes for the HAL on the heap. */
const COPIERS = new Set([
  "panio_text_build",
  "panio_text_resume",
  "panio_string_copy",
  "panio_slice_copy",
  "panio_http_json_text",
  "panio_http_ws_copy",
  "panio_bytes_copy",
  "panio_bytes_take",
  "panio_heap_alloc",
]);

const ALLOCATION = /\bpanio_heap_(?:try_)?alloc\(/u;

/** Whether code with these words needs the heap, even if the program counts no users of an array. */
export function copiesToHeap(used: ReadonlySet<string>): boolean {
  return [...COPIERS].some((name) => used.has(name));
}

export function emitHeap(codegen: Codegen, used: ReadonlySet<string>): HeapParts {
  const { heap: plan } = codegen.analysis;
  const helpers = usedHelpers(codegen, used);
  const allocates = copiesToHeap(used) || helpers.some(({ code }) => ALLOCATION.test(code));
  return { helpers, regions: plan && allocates ? [regionOf(plan)] : [] };
}

const EMPTY_ARRAY = /^panio_array_(?<element>\w+)_t$/u;

/** What stands for an array that is missing, so that reading its length is always safe. */
export function emptyArrays(
  structs: Iterable<StructType>,
  used: ReadonlySet<string>,
): readonly string[] {
  return [...structs].flatMap(({ name }) => {
    const empty = `panio_empty_arr_${EMPTY_ARRAY.exec(name)?.groups?.["element"] ?? ""}`;
    return used.has(empty)
      ? [`static ${name} ${empty} = {NULL, 0, 0, 0, PANIO_ARR_UNWATCHED};`]
      : [];
  });
}
