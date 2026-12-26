// @ts-nocheck `@0xp/panio/board` only exists inside compiler.test.ts, which typechecks this file.
import { board } from "@0xp/panio/board";
import type { f32, i32, u16, u32, u8 } from "@0xp/panio/hal";
import { Channel, Program, log, ms, sleep } from "@0xp/panio/std";

interface Point {
  x: i32;
  y: i32;
}

interface Track {
  name: string;
  start: Point;
  loud: boolean;
}

type Mode = "idle" | "fast" | "slow";

const ORIGIN = { x: 0, y: 0 };
const LIMIT = { x: 3, y: 4 };
const gamma: readonly u8[] = [0, 4, 16, 64, 255];
const wide: readonly u16[] = [1000, 2000, 40_000];
const curve = [0, 0.5, 1, 0.25] as const;
const names: readonly string[] = ["zero", "one", "two"];
const tracks: readonly Track[] = [
  { name: "intro", start: { x: 1, y: -2 }, loud: true },
  { name: "outro", start: ORIGIN, loud: false },
];
const modes = ["idle", "fast"] as const;

const counts: i32[] = [0, 0, 0];
const buffer = new Array<u16>(40).fill(7);
const flags: boolean[] = [true, false, true];
const labels: string[] = ["a", "b"];
const points: Point[] = [ORIGIN, { x: 2, y: 3 }];
const order: Mode[] = ["slow", "idle"];
const started: f32[] = [gamma.length * 2, half(5)];
const config = { steps: [3, 5, 8] };
const unused: u8[] = [];
const counters: u32[] = [5, 4_294_967_295];
const limits = [4_000_000_000, -1];
const readings = [largest(), -7];

const program = new Program(board, { state: { turn: 0, seen: 0 as u8 } });
const queue = new Channel<i32, 2>(2);

function half(n: i32): f32 {
  return n / 2;
}

function largest(): u32 {
  return 4_100_000_000;
}

function next(): i32 {
  program.state.turn += 1;
  return program.state.turn;
}

function noisy(value: i32): i32 {
  log(`noisy ${value}\n`);
  return value;
}

function find(limit: u8): u8 | undefined {
  for (const step of gamma) {
    if (step > limit) {
      return step;
    }
  }
  return undefined;
}

function tables(): void {
  let sum = 0;
  for (let i = 0; i < gamma.length; i++) {
    sum += gamma[i]!;
  }
  for (const value of wide) {
    sum += value;
  }
  let area: f32 = 0;
  for (const value of curve) {
    area += value;
  }
  log(`sum ${sum} area ${area} ${gamma[4]!} ${wide[2]!} ${curve[1]} ${names[2]!}\n`);
  for (const { name, start, loud } of tracks) {
    log(`${name} ${start.x},${start.y} ${loud}\n`);
  }
  for (const mode of modes) {
    log(`${mode} ${mode === "fast"}\n`);
  }
  for (const name of names) {
    log(name);
  }
  log(`${tracks[1]!.name} ${tracks[0]!.start.y} ${config.steps[1]!} ${unused.length}\n`);
}

function outside(at: i32): void {
  log(`${gamma[at] ?? 77} ${wide[at] ?? 1} ${names[at] ?? "none"} ${tracks[at]?.start.x ?? -1}\n`);
  log(`${gamma[at] === undefined} ${gamma[at] === 0} ${gamma[at] !== 0} ${order[at] === "slow"}\n`);
  if (flags[at]) {
    log("flag\n");
  }
  if (!flags[at]) {
    log("no flag\n");
  }
  if (flags[at] === true || flags[0] === true) {
    log("either\n");
  }
  const value = gamma[at];
  const copy: u8 | undefined = value;
  if (value === undefined || copy === undefined) {
    log("gone\n");
  } else {
    log(`kept ${value} ${copy}\n`);
  }
  const track = tracks[at];
  if (track !== undefined) {
    log(`track ${track.name}\n`);
  }
}

function once(): void {
  log(`${gamma[next()] ?? noisy(1)} ${gamma[next() + 90] ?? noisy(2)} ${program.state.turn}\n`);
  log(`${find(20) ?? 0} ${find(255) ?? 0}\n`);
  log(
    `${gamma[next() + 90] ?? wide[next() + 90] ?? noisy(3)} ${gamma[9 + next()] ?? wide[1] ?? 0}\n`,
  );
  const missing = find(255);
  log(`${missing === 0} ${missing === undefined}\n`);
  let at = 0;
  while ((wide[at] ?? 0) !== 0) {
    at += 1;
  }
  do {
    at -= 1;
  } while (gamma[at + noisy(0)] !== undefined);
  log(`stopped ${at}\n`);
  queue.trySend(9);
  log(`${queue.tryRecv() ?? 5} ${queue.tryRecv() ?? 5}\n`);
}

function changes(): void {
  counts[0] = 5;
  counts[next() % 3] = noisy(6);
  counts[2]! += 10;
  counts[1]!++;
  buffer[39] = 40_000;
  labels[1] = "c";
  order[0] = "fast";
  flags[1] = !flags[1]!;
  let total = 0;
  for (const value of buffer) {
    total += value;
  }
  log(
    `${counts[0]!} ${counts[1]!} ${counts[2]!} ${total} ${labels[1]!} ${order[0]!} ${flags[1]!}\n`,
  );
  const corner = points[1]!;
  points[1] = { ...corner, x: 9 };
  const moved = { ...corner, y: 4 };
  moved.x += 1;
  log(`${corner.x},${corner.y} ${points[1]!.x},${points[1]!.y} ${moved.x},${moved.y}\n`);
  log(`${ORIGIN.x} ${points[0]!.x} ${started[0]!} ${started[1]!}\n`);
}

function made(x: i32): Point {
  log(`made ${x}\n`);
  return { x, y: -x };
}

function locals(seed: i32): i32 {
  const parts: i32[] = [seed, seed * 2, 0];
  const zeros = new Array<i32>(20).fill(0);
  const same = new Array<i32>(3).fill(noisy(seed));
  const weights: readonly i32[] = [1, 10, 100];
  parts[2]! += 1;
  zeros[seed] = 3;
  let sum = 0;
  for (let i = 0; i < parts.length; i++) {
    sum += parts[i]! * weights[i]!;
  }
  for (const value of zeros) {
    sum += value;
  }
  for (const value of same) {
    sum += value;
  }
  for (const extra of [seed, 1000]) {
    sum += extra;
  }
  const point: Point = { ...made(seed), y: 1 };
  const flipped: Point = { ...{ ...point, x: 7 } };
  return sum + point.x + point.y + flipped.x;
}

function pick(limit: u8, at: i32): u8 | undefined {
  const own: u8[] = [limit, 9];
  own[at]! += noisy(1);
  return own[1];
}

function optionals(at: i32): void {
  const big = [1, 4_000_000_000];
  const value = big[at];
  const copy = value;
  const either = gamma[at + 90] ?? wide[at];
  const none = gamma[at + 90] ?? undefined;
  log(
    `${copy ?? 0} ${either ?? 0} ${none === undefined} ${pick(5, at) ?? 0} ${pick(5, 70) ?? 0}\n`,
  );
  queue.trySend(7);
  const received = queue.tryRecv();
  log(`${received === noisy(7)} ${received !== undefined && received === Math.abs(at + 6)}\n`);
  const missing = queue.tryRecv();
  log(
    `${missing === noisy(0)} ${missing !== noisy(0)} ${find(20) === 64} ${gamma[0] === find(255)}\n`,
  );
  if (find(255)) {
    log("found\n");
  }
  labels[at + 5] = names[noisy(1)] ?? "?";
  const late = big[at + 9] ?? big[at];
  const chosen = at > 0 ? big[at] : undefined;
  const nested: i32 | undefined = counts[at + 9] ?? counts[at + 8] ?? undefined;
  log(`${late ?? 0} ${chosen ?? 0} ${nested === undefined}\n`);
  for (const {} of tracks) {
    log(".");
  }
  const everything = { ...made(4), x: 9, y: 8 };
  const shifted: Point = { ...LIMIT, y: 6 };
  const start: Point = LIMIT;
  const { length } = wide;
  log(`${everything.x} ${shifted.x},${shifted.y} ${start.y} ${length}\n`);
}

/** A `u32` next to negative numbers: as fallback, as neighbour and as index. */
function signs(at: i32): void {
  const small = counters[at]!;
  const big = counters[at + 1]!;
  log(`${counters[at + 9] ?? -1} ${counters[at + 1] ?? -1} ${(counters[at + 9] ?? -1) < 0}\n`);
  const mixed = [big, at - 1, small - 10];
  const filled = new Array<number>(3).fill(small - big);
  log(`${mixed[at]!} ${mixed[at + 1]!} ${mixed[at + 2]!} ${filled[at + 1]!}\n`);
  log(`${limits[at]!} ${limits[at + 1]!} ${readings[at]!} ${readings[at + 1]!}\n`);
  for (const value of [big, at - 1]) {
    log(`${value} `);
  }
  const found = at > 0 ? 5 : at < 0 ? -1 : counters[at + 1];
  const other = counters[at + 9] ?? mixed[at + 1];
  log(`${found ?? 0} ${other ?? 0}\n`);
  log(`${gamma[big + 1] ?? 99} ${gamma[small - 6] ?? 98} ${gamma[small - 4] ?? 97}\n`);
  const distance = small - big;
  log(`${gamma[distance] ?? 96} ${gamma[small - big + big] ?? 95} ${gamma[big * 2 + 2] ?? 94}\n`);
}

function loops(): void {
  for (const a of [1, 2, 3, 4]) {
    if (a === 2) {
      continue;
    }
    if (a === 4) {
      break;
    }
    for (const b of names) {
      log(`${a}${b} `);
    }
  }
  log("\n");
}

async function paused(name: string): Promise<i32> {
  const trail: i32[] = [0, 0, 0];
  let total = 0;
  let at = 0;
  for (const value of [5, 6, 7]) {
    await sleep(ms(5));
    trail[at] = value;
    at += 1;
    for (const { x } of points) {
      await sleep(ms(1));
      total += x;
    }
  }
  for (const value of trail) {
    total += value;
  }
  log(`${name} ${total}\n`);
  return total;
}

program.spawn(async () => {
  tables();
  outside(1);
  outside(-1);
  outside(99);
  once();
  changes();
  log(`${locals(1)} ${locals(2)}\n`);
  optionals(1);
  signs(0);
  loops();
  counts[0] = await paused("first");
  log(`${counts[0]!}\n`);
});

program.spawn(async () => {
  await sleep(ms(7));
  await paused("second");
});

for (const value of gamma) {
  program.state.seen += value > 10 ? 1 : 0;
}
for (let i = 0; i < 3; i++) {
  const fresh: u8[] = [0, 0];
  fresh[0]! += 1;
  program.state.seen += fresh[0]!;
}
log(`boot ${program.state.seen}\n`);
