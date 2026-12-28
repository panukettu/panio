// @ts-nocheck `@0xp/panio/board` only exists inside compiler.test.ts, which typechecks this file.
import { board } from "@0xp/panio/board";
import type { f32, u8 } from "@0xp/panio/hal";
import { DigitalIn, Led, Program, log, ms, sleep, us } from "@0xp/panio/std";

const program = new Program(board, {
  state: {
    count: 0 as u8,
    go: false,
    done: false,
    grown: [1, 2, 3],
    xs: [0, 0],
    name: "idle" as string,
    early: 0,
    level: 0.5 as f32,
    raw: 0.5 as f32,
    pump: { isOn: false, speed: 1 as u8 },
    spin: false,
    spinCount: 0 as u8,
    spinReady: false,
    spinStop: false,
  },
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

/** Puts the largest number first. */
function raise(xs: number[]): number {
  for (const x of xs) xs[0] = Math.max(xs[0] ?? 0, x);
  return xs[0] ?? 0;
}

program.when(
  () => {
    const own = [...state.xs];
    const best = { value: 1 };
    best.value += raise(own);
    own.length = 0;
    return best.value === 8 && own.length === 0;
  },
  () => log(`raised ${state.xs[0]!}\n`),
);

program.spawn(async () => {
  await sleep(ms(950));
  log(`${raise(state.xs)} ${state.xs[0]!}\n`);
});

const grown = program.state.grown;

program.spawn(async () => {
  grown.length = 0;
  const has = (value: number): boolean => grown.map((x) => x + 1).includes(value);
  const isIn = await program.until(() => has(4) && [...grown].slice().includes(3), {
    timeout: ms(100),
  });
  log(`grown ${isIn.ok} ${grown.length}\n`);
});

program.spawn(async () => {
  await sleep(ms(7));
  grown.push(2);
  grown.push(3);
});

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

program.watch(
  () => state.done,
  () => log("never: it is false again once all watchers ran\n"),
);

program.watch("level", (level) => {
  if (level > 2) state.level = 2;
});

const half = (): f32 => state.level / 2;

state.early = 1;

program.watch(
  () => state.early + 1,
  (value, prev) => log(`early ${prev} -> ${value}\n`),
);

state.early = 2;

program.watch(
  () => state.count > 3,
  (isHigh, wasHigh) => log(`high ${wasHigh} -> ${isHigh}\n`),
);

program.watch(
  () => (limit.read() ? "open" : "closed"),
  (door, before) => log(`door ${before} -> ${door}\n`),
);

program.watch(
  () => state.count * 10,
  async (value, prev) => {
    log(`from ${prev} to ${value}\n`);
    await sleep(ms(24));
    log(`reached ${value}\n`);
  },
);

program.watch(
  () => state.name,
  (name, prev) => log(`name ${prev} -> ${name}\n`),
);

program.watch(
  () => state.pump.isOn,
  (isOn) => log(`pump ${isOn}\n`),
);

program.watch(
  () => state.xs.map((x) => x + state.pump.speed).reduce((a, b) => a + b, 0),
  (sum, prev) => log(`sum ${prev} -> ${sum}\n`),
);

program.watch(half, (value, prev) => log(`half ${1 / prev} -> ${1 / value}\n`));

program.watch(
  () => state.raw,
  async (raw, prev) => log(`raw ${1 / prev} -> ${1 / raw}\n`),
);

program.watch(
  () => state.spin,
  (isSpinning) => {
    if (!state.spinStop) {
      state.spinCount += 1;
      state.spin = !isSpinning;
    }
  },
);

program.watch(
  () => state.spinCount > 0,
  (isGoing) => {
    if (isGoing) {
      log(`spin saw ${state.spinCount}\n`);
      state.spinReady = true;
    }
  },
);

program.spawn(async () => {
  await program.until(() => state.spinReady && state.spinCount >= 2);
  log(`spin waited ${state.spinCount}\n`);
  state.spinStop = true;
});

program.spawn(async () => {
  await sleep(ms(1000));
  for (const level of [NaN, NaN, 0, -0, 0, 4]) {
    state.level = level;
    await sleep(ms(5));
    state.raw = level;
    await sleep(ms(5));
  }
  state.pump.speed = 3;
  state.pump.isOn = true;
  await sleep(ms(20));
  state.spin = true;
});
