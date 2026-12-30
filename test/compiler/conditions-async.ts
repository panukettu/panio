// @ts-nocheck `@0xp/panio/board` only exists inside conditions-async.test.ts, which typechecks this file.
import { board } from "@0xp/panio/board";
import type { f32, u8 } from "@0xp/panio/hal";
import { Program, log, ms, now, sleep } from "@0xp/panio/std";

const program = new Program(board, {
  state: { begun: false, count: 0 as u8, level: 0.5 as f32, reads: 0 as u8 },
});
const { state } = program;

program.when(
  async () => !state.begun,
  () => log("never: the task below runs first\n"),
);

program.spawn(async () => {
  state.begun = true;
  await sleep(ms(55));
  state.count = 1;
  await sleep(ms(21));
  state.count = 2;
  await sleep(ms(21));
  state.count = 3;
  await sleep(ms(400));
  for (const level of [NaN, NaN, 0, -0]) {
    state.level = level;
    await sleep(ms(25));
  }
});

program.watch(
  async () => state.begun,
  (begun, prev) => log(`${now()} begun ${prev} -> ${begun}\n`),
);

async function slowCount(): Promise<number> {
  await sleep(ms(5));
  return state.count;
}

program.watch(
  () => slowCount(),
  (count, prev) => log(`${now()} slow ${prev} -> ${count}\n`),
);

program.watch(
  async () => state.count,
  async (count, prev) => {
    log(`${now()} start ${prev} -> ${count}\n`);
    await sleep(ms(52));
    log(`${now()} end ${count}\n`);
  },
  { interval: ms(20) },
);

program.when(
  async () => (await slowCount()) % 2 === 0,
  () => log(`${now()} even\n`),
  { interval: ms(2) },
);

async function total(): Promise<number> {
  const xs = [state.count, 1];
  await sleep(ms(3));
  xs.push(state.count);
  return xs.reduce((sum, x) => sum + x, 0);
}

program.watch(total, (sum, prev) => log(`${now()} total ${prev} -> ${sum}\n`));
program.watch(total, (sum, prev) => log(`${now()} fast total ${prev} -> ${sum}\n`), {
  interval: ms(30),
});

program.watch(
  async () => (state.count > 2 ? "many" : "few"),
  (amount, prev) => log(`${now()} ${prev} -> ${amount}\n`),
);

program.watch(
  async () => state.level,
  (level, prev) => log(`${now()} level ${1 / prev} -> ${1 / level}\n`),
  { interval: ms(10) },
);

program.when(
  async () => {
    state.reads += 1;
    await program.until(() => state.count > 0);
    return state.reads > 2;
  },
  async () => log(`${now()} read ${state.reads} times\n`),
  { interval: ms(200) },
);
