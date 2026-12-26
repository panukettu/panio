import { U8 } from "../ctypes.ts";
import heap from "../drivers/heap.c" with { type: "text" };
import { splitSnippets } from "../drivers/snippets.ts";
import type { CSnippet, Codegen, HeapPlan, StaticObject } from "../types.ts";

const HELPERS = splitSnippets(heap);

/** The helpers for the arrays of one element type. */
function helpersFor(element: string): readonly CSnippet[] {
  const expand = (text: string): string => text.replaceAll(/_T(?=_t\b|\b)/gu, `_${element}`);
  return HELPERS.map(({ name, code }) => ({ name: expand(name), code: expand(code) }));
}

/** The helpers that the program calls, and those that they call themselves. */
function usedHelpers({ heapElements }: Codegen, used: ReadonlySet<string>): readonly CSnippet[] {
  const helpers = [...heapElements.keys()].flatMap(helpersFor);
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

export function emitHeap(codegen: Codegen, used: ReadonlySet<string>): HeapParts {
  const { heap } = codegen.analysis;
  const helpers = usedHelpers(codegen, used);
  const allocates = helpers.some(({ code }) => code.includes("panio_heap_alloc("));
  return { helpers, regions: heap && allocates ? [regionOf(heap)] : [] };
}
