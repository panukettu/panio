// @ts-nocheck `@0xp/panio/board` only exists inside compiler.test.ts, which typechecks this file.
import { board } from "@0xp/panio/board";
import type { u8 } from "@0xp/panio/hal";
import { DigitalIn, Led, Program, log, ms, sleep, us } from "@0xp/panio/std";

const program = new Program(board, {
  state: { count: 0 as u8, go: false, done: false, xs: [0, 0], name: "idle" },
  devices: {
    led: new Led(board.pins.LED),
    limit: new DigitalIn(board.pins.GP15, { pull: "up" }),
  },
});
const { state, devices } = program;
const { led, limit } = devices;

function isReady(least: number): boolean {
  let sum = 0;
  for (const x of state.xs) sum += x;
  return sum >= least;
}

program.watch("count", (count) => {
  if (count % 2 === 1) led.on();
  else led.off();
});

program.when(
  () => state.count === 1 && led.isOn(),
  () => log("one and lit\n"),
);

program.when(
  () => state.count % 2 === 0,
  () => log(`even ${state.count}\n`),
);

program.when(
  () => led.isOn(),
  async () => {
    log(`lit at ${state.count}\n`);
    await sleep(ms(25));
    log(`done at ${state.count}\n`);
  },
);

program.watch("done", () => {
  state.done = false;
});

program.when(
  () => state.done,
  () => log("never: a watcher clears it first\n"),
);

function copied(): number {
  const ys = [...state.xs];
  ys.push(1);
  return ys.length;
}

program.when(
  () => copied() === 3 && state.xs.slice().reverse()[0]! === 7,
  () => log("reversed\n"),
);

async function waitFor(least: number): Promise<number> {
  await program.until(() => state.count >= least && !state.go);
  return state.count;
}

program.spawn(async () => {
  for (let i = 0; i < 5; i++) {
    await sleep(ms(10));
    state.count += 1;
  }
  state.xs[1] = 7;
  state.name = "ready";
  state.done = true;
});

program.spawn(async () => {
  const least = 2;
  const own = { from: state.count, label: state.go ? "on" : "off" };
  for (const step of [1, 2]) {
    const { from } = own;
    const near = await program.until(() => from + step > 1 && own.label === "off", {
      timeout: us(2500),
    });
    log(`${step} ${near.ok}\n`);
  }
  let rounds = 0;
  for (let i = 0; i < 40; i++) {
    const met = await program.until(() => true, { timeout: ms(1) });
    if (met.ok) rounds += 1;
  }
  log(`${rounds} met\n`);
  log(`waited for ${await waitFor(least + 1)}\n`);
  const missed = await program.until(() => state.go, { timeout: ms(3) });
  log(`${missed.ok ? "met" : missed.error}\n`);
  const met = await program.until(() => isReady(least + 5), { timeout: ms(500) });
  log(`${met.ok ? "met" : met.error}\n`);
  await program.until(() => state.name === "ready");
  log(`named ${state.name}\n`);
  await program.until(() => !limit.read());
  log("pressed\n");
  const released = await program.until(() => limit.read(), { timeout: ms(2000) });
  log(`released ${released.ok}\n`);
});
