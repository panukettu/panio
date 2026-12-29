import { expect, test } from "bun:test";

import { createSimBoard } from "@0xp/panio/hal-sim";
import { Program, type ProgramConfig, ms, sec } from "@0xp/panio/std";

import { compile, execute } from "./c11.ts";

interface State {
  level: number;
}
type Persist = NonNullable<ProgramConfig<State, object>["persist"]>;

/** `level` goes up `count` times, once every `every` milliseconds. */
interface Changes {
  readonly every: number;
  readonly count: number;
  readonly runMs: number;
}

function sourceOf(persist: string, { every, count }: Changes): string {
  return `import { board } from "@0xp/panio/board";
import { Program, ms, sec, us } from "@0xp/panio/std";
const program = new Program(board, { state: { level: 0 }, persist: ${persist} });
program.every(ms(${every}), () => {
  if (program.state.level < ${count}) program.state.level++;
});`;
}

async function onDevice(persist: string, changes: Changes, startMs: number): Promise<string> {
  return execute({
    board: "esp32-c3",
    harness: "test/compiler/persist-delay.c",
    defines: { START_MS: `${startMs}u`, RUN_MS: `${changes.runMs}` },
    source: sourceOf(persist, changes),
  });
}

async function inBun(persist: Persist, { every, count, runMs }: Changes): Promise<string> {
  const { board, sim } = createSimBoard("esp32-c3");
  let saves = "";
  const store = board.hal.persist;
  if (store) {
    let { values } = store;
    Object.defineProperty(store, "values", {
      get: () => values,
      set: (saved: typeof values) => {
        values = saved;
        saves += `${board.hal.clock.nowMs()}:${saved.get("level")} `;
      },
    });
  }
  const program = new Program(board, { state: { level: 0 }, persist });
  program.every(ms(every), () => {
    if (program.state.level < count) {
      program.state.level += 1;
    }
  });
  await sim.advance(runMs);
  program.stop();
  await sim.dispose();
  return saves;
}

test.each<[string, Persist, Changes, string]>([
  ['["level"]', ["level"], { every: 500, count: 20, runMs: 30_000 }, "12000:20 "],
  [
    '["level"]',
    ["level"],
    { every: 1000, count: 2000, runMs: 1_300_000 },
    "601000:601 1202000:1202 ",
  ],
  [
    '{ keys: ["level"], debounce: ms(300), limit: sec(2) }',
    { keys: ["level"], debounce: ms(300), limit: sec(2) },
    { every: 100, count: 50, runMs: 9000 },
    "2100:21 4200:42 5300:50 ",
  ],
  [
    '{ keys: ["level"], debounce: ms(300) }',
    { keys: ["level"], debounce: ms(300) },
    { every: 300, count: 3, runMs: 9000 },
    "1200:3 ",
  ],
  [
    '{ keys: ["level"], debounce: sec(900) }',
    { keys: ["level"], debounce: sec(900) },
    { every: 100, count: 1, runMs: 1_000_000 },
    "900100:1 ",
  ],
])(
  "%s saves once the changes stop, or when the limit is over",
  async (code, persist, changes, saves) => {
    expect(await inBun(persist, changes)).toBe(saves);
    expect(await onDevice(code, changes, 0)).toBe(saves);
    expect(await onDevice(code, changes, 0xff_ff_ff_ff - 1500)).toBe(saves);
  },
);

test.each([
  ['{ keys: ["level"], debounce: ms(0) }', "DURATION_RANGE"],
  ['{ keys: ["level"], debounce: sec(3_000_000) }', "DURATION_RANGE"],
  ['{ keys: ["level"], debounce: sec(5), limit: sec(4) }', "DURATION_RANGE"],
  ['{ keys: ["level"], limit: ms(1999) }', "DURATION_RANGE"],
  ['{ keys: ["level"], debounce: ms(Math.random() * 9) }', "NOT_CONSTANT"],
  ['{ ...{ debounce: ms(5) }, keys: ["level"] }', "PROGRAM_SHAPE"],
])("rejects persist: %s", async (persist, code) => {
  const source = sourceOf(persist, { every: 100, count: 1, runMs: 0 });
  const { diagnostics } = await compile({ board: "pico", source });
  expect(diagnostics.map((entry) => entry.code as string)).toEqual([code]);
});

test("a limit that is shorter than the debounce also fails in Bun", async () => {
  const { board, sim } = createSimBoard("pico");
  const persist: Persist = { keys: ["level"], debounce: sec(5), limit: sec(4) };
  expect(() => new Program(board, { state: { level: 0 }, persist })).toThrow(RangeError);
  await sim.dispose();
});
