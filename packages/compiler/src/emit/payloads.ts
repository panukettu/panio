import { U16, U8, arrayPointer, headerOf } from "../ctypes.ts";
import { heapPlace } from "../lower/items.ts";
import { heapCall } from "../lower/managed.ts";
import { charName, readToHeap } from "../lower/radios.ts";
import type {
  BoundChar,
  CodeUnit,
  Codegen,
  Expr,
  Handler,
  Registration,
  StaticObject,
} from "../types.ts";
import { defineFunction } from "./format.ts";

/** The handlers for the writes of a characteristic with bytes, and the calls that run them. */
export interface Delivery {
  readonly bound: BoundChar;
  readonly handlers: readonly Handler[];
  readonly calls: readonly string[];
}

/** The bytes of the write that the handlers are busy with, for a handler that takes them. */
export function writtenBytes({ analysis }: Codegen, bound: BoundChar): Expr {
  const array = charName("payload", bound);
  const code = analysis.heap === undefined ? `&${array}` : array;
  return { code, type: arrayPointer(U8) };
}

function takesBytes({ handlers }: Delivery): boolean {
  return handlers.some(({ unit }) => unit.params.length > 0);
}

function asyncCount({ handlers }: Delivery): number {
  return handlers.filter(({ unit }) => unit.suspends).length;
}

function arrayObjects({ analysis }: Codegen, { bound }: Delivery): readonly StaticObject[] {
  const { device, char } = bound;
  const array = { name: charName("payload", bound), category: "tasks" } as const;
  const label = `bytes of ${device.name}.${char.name}`;
  if (analysis.heap !== undefined) {
    return [{ ...array, type: arrayPointer(U8), label }];
  }
  const bytes = charName("bytes", bound);
  const initializer = `{${bytes}, 0, ${char.maxLength}, 0, PANIO_ARR_UNWATCHED}`;
  return [
    { ...array, name: bytes, type: { kind: "array", element: U8, length: char.maxLength }, label },
    { ...array, type: headerOf(U8), initializer, label: `length of the ${label}` },
  ];
}

function counterObjects({ bound }: Delivery): readonly StaticObject[] {
  const { device, char } = bound;
  const label = `writes of ${device.name}.${char.name}`;
  return [
    {
      name: charName("running", bound),
      category: "tasks",
      type: U8,
      label: `handlers for ${label}`,
    },
    { name: charName("waiting", bound), category: "tasks", type: U16, label: `queued ${label}` },
  ];
}

/** Takes one write out of the queue of the HAL, which has one for each event. */
function takeLines(codegen: Codegen, delivery: Delivery): readonly string[] {
  const { bound, handlers } = delivery;
  const { id, maxLength } = bound.char;
  const array = charName("payload", bound);
  if (!takesBytes(delivery)) {
    return [`(void)panio_hal_ble_char_take_write(${id}, NULL, 0);`];
  }
  if (codegen.analysis.heap === undefined) {
    const bytes = charName("bytes", bound);
    return [`${array}.length = panio_hal_ble_char_take_write(${id}, ${bytes}, ${maxLength});`];
  }
  const { node } = handlers[0]?.registration ?? codegen.model;
  return [
    `${heapCall(codegen, "renew", U8, [`&${array}`, heapPlace(codegen, node)])};`,
    ...readToHeap(codegen, node, {
      array,
      maxLength,
      read: (into) => `panio_hal_ble_char_take_write(${id}, ${into}, ${maxLength})`,
      names: { bytes: "bytes", length: "length" },
    }),
  ];
}

function dropLines(codegen: Codegen, delivery: Delivery): readonly string[] {
  const array = charName("payload", delivery.bound);
  const isKept = codegen.analysis.heap !== undefined && takesBytes(delivery);
  return isKept ? [`${heapCall(codegen, "drop", U8, [`&${array}`])};`] : [];
}

/** The last async handler that is done lets the next write in. */
function finishFunction(codegen: Codegen, delivery: Delivery): readonly string[] {
  const { bound } = delivery;
  const [running, waiting] = [charName("running", bound), charName("waiting", bound)];
  const drops = dropLines(codegen, delivery);
  return defineFunction(`static void ${charName("finish", bound)}(void)`, [
    `${running} -= 1;`,
    `if (${running} != 0) return;`,
    `if (${waiting} != 0) {`,
    `${waiting} -= 1;`,
    `${charName("deliver", bound)}();`,
    ...(drops.length === 0 ? [] : ["} else {", ...drops]),
    "}",
  ]);
}

/** As in JavaScript, all handlers are done with one write before any of them gets the next one. */
export function deliveryUnit(codegen: Codegen, delivery: Delivery): CodeUnit {
  const { bound, calls } = delivery;
  const count = asyncCount(delivery);
  const isAsync = count > 0;
  const deliver = defineFunction(`static void ${charName("deliver", bound)}(void)`, [
    ...(isAsync ? [`${charName("running", bound)} = ${count};`] : []),
    ...takeLines(codegen, delivery),
    ...calls,
    ...(isAsync ? [] : dropLines(codegen, delivery)),
  ]);
  return {
    statics: [
      ...(takesBytes(delivery) ? arrayObjects(codegen, delivery) : []),
      ...(isAsync ? counterObjects(delivery) : []),
    ],
    prototypes: isAsync ? [`static void ${charName("finish", bound)}(void);`] : [],
    functions: [...deliver, ...(isAsync ? finishFunction(codegen, delivery) : [])],
    init: { 0: [], 1: [] },
  };
}

/** What the listener for the writes does. */
export function deliverCalls(delivery: Delivery): readonly string[] {
  const { bound } = delivery;
  const deliver = `${charName("deliver", bound)}();`;
  return asyncCount(delivery) === 0
    ? [deliver]
    : [
        `if (${charName("running", bound)} != 0) {`,
        `${charName("waiting", bound)} += 1;`,
        "return;",
        "}",
        deliver,
      ];
}

/** What an async handler does at the end of each run. */
export function finishCalls(registration: Registration): readonly string[] {
  const origin = registration.kind === "on" ? registration.origin : undefined;
  const isDelivery = origin?.kind === "write" && origin.char.type === "bytes";
  return isDelivery ? [`${charName("finish", origin)}();`] : [];
}
