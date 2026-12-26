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

const bytes: u8[] = [200, 100, 0];
const temperatures: f32[] = [20.5, -3.25, 0];
const pair: [number, number] = [4, -5];

const program = new Program(board, {
  state: {
    turn: 0,
    seen: 0 as u8,
    history: [1, 2, 3],
    levels: new Array<u8>(4).fill(0),
    spots: [{ x: 1, y: 2 }, ORIGIN] as Point[],
    recent: [] as u16[],
  },
});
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

/* ---- Parameters ---- */

function total(xs: number[]): number {
  let sum = 0;
  for (const x of xs) {
    sum += x;
  }
  return sum;
}

function first(xs: readonly number[]): number {
  return xs[0] ?? -1;
}

function largestOf(xs: readonly number[]): number {
  let largest = -Infinity;
  for (let i = 0; i < xs.length; i++) {
    largest = Math.max(largest, xs[i]!);
  }
  return largest;
}

function rotate(xs: number[], value: number): void {
  for (let i = xs.length - 1; i > 0; i--) {
    xs[i] = xs[i - 1] ?? 0;
  }
  xs[0] = value;
}

function record(xs: number[], value: number): number {
  rotate(xs, value);
  const { length } = xs;
  return length;
}

function countDown(xs: number[], at: i32): i32 {
  if (at < 0) {
    return 0;
  }
  xs[at] = at * 100;
  return 1 + countDown(xs, at - 1);
}

function describe(list: readonly Track[], name: string): string {
  return list.find((track) => track.name === name)?.start.y === 0 ? "level" : "other";
}

function parameters(): void {
  log(`${total([1, 2, 3])} ${total(limits)} ${total([0.5, 0.25])} ${total(bytes)}\n`);
  log(`${total([4_100_000_000, 7])} ${total(pair)} ${total([])} ${first([])} ${first(curve)}\n`);
  log(`${first(gamma)} ${first(bytes)} ${first(wide)} ${first(readings)} ${first([7, 8])}\n`);
  log(`${largestOf(gamma)} ${largestOf(temperatures)} ${largestOf([-9, -8])}\n`);
}

/* ---- Methods and callbacks ---- */

function add(sum: number, value: number): number {
  return sum + value;
}

function isEven(value: number): boolean {
  return value % 2 === 0;
}

function show(value: number, at: number): void {
  log(`${at}=${value} `);
}

function searches(at: i32): void {
  log(
    `${gamma.at(-1) ?? 0} ${gamma.at(at) ?? 0} ${gamma.at(at - 9) ?? 77} ${names.at(-9) ?? "-"}\n`,
  );
  log(
    `${wide.find((step) => step > 1500) ?? 0} ${wide.find((step) => step > at + 50_000) ?? -1}\n`,
  );
  log(`${names.indexOf("two")} ${names.indexOf("two", -1)} ${names.includes("zero", at)}\n`);
  log(
    `${gamma.includes(64)} ${gamma.indexOf(5)} ${limits.includes(-1)} ${modes.includes("fast")}\n`,
  );
  temperatures[2] = 0 / (at - 1);
  log(`${temperatures.includes(temperatures[2]!)} ${temperatures.indexOf(temperatures[2]!)}\n`);
  log(`${wide.findIndex(isEven)} ${gamma.findIndex((step, i) => step > 3 && i > 1)}\n`);
  log(`${tracks.at(at)?.name ?? "none"} ${describe(tracks, "outro")} ${describe(tracks, "?")}\n`);
}

function callbacks(): void {
  log(`${gamma.reduce(add, 0)} ${limits.reduce(add, 7)} ${curve.reduce(add, 0)}\n`);
  log(
    `${limits.reduce((low, value) => Math.min(low, value), Infinity)} ${pair.reduce(add, 0.5)}\n`,
  );
  bytes.forEach(show);
  limits.forEach(show);
  let odd = 0;
  let last = "";
  names.forEach((name, i) => {
    if (i === 1) {
      return;
    }
    for (const step of gamma) {
      if (step > 4) {
        break;
      }
      odd += step + i;
    }
    last = name;
  });
  log(`${odd} ${last}\n`);
  const corner = points.reduce(
    (far, { x, y }) => ({ x: Math.max(far.x, x), y: far.y + y }),
    ORIGIN,
  );
  log(`${corner.x},${corner.y} ${gamma.some(isEven)} ${gamma.every((step) => step > 0)}\n`);
  let limit = 3;
  while (counts.some((count) => count < limit) && limit > 0) {
    limit -= 1;
  }
  const known = names.includes("four") || [1, 5].some((step) => noisy(step) > 3) ? limit : -limit;
  log(`${known} ${[3, 1, 2].findIndex((value) => value === limit)}\n`);
}

/* ---- Callbacks that end without a value ---- */

type Maybe = number | undefined;

function above(value: number): Maybe {
  if (value > 4) {
    return value - 5;
  }
  return;
}

function largeOnly(kept: Maybe, value: number): Maybe {
  return value > 150 ? value : kept;
}

function same(value: number): number {
  return value;
}

function endings(limit: i32): void {
  const found = pair.findIndex((x) => {
    if (x < limit) {
      return true;
    }
  });
  const all = pair.every((x) => {
    if (x > limit) {
      return true;
    }
    return;
  });
  log(`${found} ${all} ${wide.find(() => limit > 0) !== undefined}\n`);
  const last = bytes.reduce((_: Maybe, x) => {
    if (x > 150) {
      return x;
    }
  }, undefined as Maybe);
  const most = pair.reduce(
    (kept: Maybe, x) => (kept === undefined || x > kept ? x : kept),
    undefined as Maybe,
  );
  log(`${last === undefined} ${most ?? 0} ${bytes.reduce(largeOnly, undefined as Maybe) ?? -1}\n`);
  if (bytes.reduce(largeOnly, undefined as Maybe) === 200 && !pair.reduce(largeOnly, 0 as Maybe)) {
    log(`${[5, 7].findIndex(above)} ${pair.some(above)}\n`);
  }
  limit > 1 ? pair.forEach(show) : limit > 0 ? log("one") : bytes.forEach(show);
}

function notNumbers(zero: f32): void {
  const values: f32[] = [zero / zero, 3, zero];
  const none = values[0]!;
  log(`${values.findIndex((x) => x)} ${values.find(same) ?? -1} ${none ? 1 : 2} ${!values[0]}\n`);
  log(`${Math.max(none, 3)} ${Math.max(3, none)} ${Math.min(none, 3)} ${Math.min(3, none, 1)}\n`);
}

/* ---- Calls: order, default values and sizes ---- */

const tall: u32[] = [4_294_967_295, 1, 2];
const whole = [1, 2];
const split = [0.5];

function replace(xs: number[], value: number): void {
  xs[0] = value;
}

function grow(by = 0, xs = [1]): number {
  xs[0]! += by + 1;
  return xs[0]!;
}

function sizes(): void {
  log(`${grow(grow())} ${grow(grow(grow(2)))}\n`);
  log(`${tall.reduce((sum, x) => sum + x, 0)} ${tall.reduce(add, 0)}\n`);
  log(`${tall.reduce((most, x) => Math.max(most, x), 0)}\n`);
  replace(whole, 16_777_217);
  replace(split, 0.25);
  log(`${whole[0]!} ${split[0]!}\n`);
}

async function bump(xs: number[]): Promise<number> {
  xs[0]! += 10;
  return xs[0]!;
}

async function note(): Promise<void> {
  log("noted ");
}

async function noteTwice(): Promise<void> {
  await note();
  return note();
}

async function firstOf(xs: readonly number[]): Promise<Maybe> {
  await sleep(ms(1));
  for (const x of xs) {
    return x;
  }
}

async function firstAbove(xs: readonly number[], limit: i32): Promise<Maybe> {
  await sleep(ms(1));
  if (xs[0]! > limit) {
    return xs[0];
  }
  return;
}

async function awaited(): Promise<void> {
  await noteTwice();
  log(`${(await bump(whole)) + whole.reduce(add, 0)}\n`);
  log(`${(await firstOf([7])) ?? -1} `);
  log(`${(await firstOf([])) ?? -1} `);
  log(`${(await firstAbove(pair, 0)) ?? -1} `);
  log(`${(await firstAbove(pair, 9)) ?? -1}\n`);
}

/* ---- Growth ---- */

const stack: number[] = [];
const words: string[] = ["one"];
const path: Point[] = [];

/** Adds an element and keeps the last three. */
function keep(xs: number[], x: number): number {
  const alias = xs;
  const length = alias.push(x);
  while (xs.length > 3) alias.shift();
  return length;
}

function drain(xs: number[]): number {
  let sum = 0;
  while (xs.length > 0) sum = sum * 10 + xs.pop()!;
  return sum;
}

function growth(ready: boolean): void {
  log(
    `${stack.length} ${stack[0] ?? -1} ${stack.at(-1) ?? -2} ${stack.pop() ?? -3} ${stack.push()}\n`,
  );
  log(`${stack.push(stack.length + 5, stack.length + 1)} ${stack[0]!} ${stack[1]!}\n`);
  log(`${stack.pop()! + 1} ${stack.shift()! * 2} ${stack.shift() === undefined}\n`);
  ready && stack.push(4);
  ready || stack.push(5);
  while (stack.push(stack.length * 300) < 4) log(`${stack.length} `);
  [1, 2].forEach((x) => stack.push(-x));
  if (stack.pop() && ready) stack.pop();
  const { length } = stack;
  log(
    `${length} ${stack.reduce(add, 0)} ${stack.indexOf(300)} ${stack.find((x) => x > 300) ?? 0}\n`,
  );
  for (const x of stack) log(`${x} `);
  stack.length = 0;
  log(`${stack.length} ${stack.includes(4)}\n`);
  for (let i = 1; i < 6; i++) log(`${keep(stack, i)} `);
  log(`${drain(stack)} ${stack.length}\n`);
}

/** Every `case` before the one that matches is evaluated, also next to `default`. */
function choices(at: i32): void {
  switch (at) {
    case noisy(1):
      log("one\n");
      break;
    case noisy(2):
    default:
      log("two or other\n");
      break;
    case noisy(3):
      log("three\n");
  }
  switch (at) {
    case 1:
      log("first\n");
      break;
    case noisy(3):
    case noisy(4):
    default:
      log("last\n");
  }
}

function discards(): void {
  stack.push(1, 2);
  const {} = stack.pop()!;
  log(`${stack.length}\n`);
  stack.length = 0;
}

/** The array starts over whenever its declaration runs. */
function renew(n: number): number {
  const xs = [n];
  if (n > 1) xs.push(n * 2, n * 3);
  xs.shift();
  const length = xs.push(7);
  return length * 100 + total(xs);
}

function structs(): void {
  words.push("two", path.length === 0 ? "none" : "some");
  log(`${words.shift() ?? ""} ${words.pop()!} ${words[0]!} ${words.length}\n`);
  path.push({ x: 1, y: 2 }, { ...ORIGIN, x: 3 });
  const first = path.shift();
  log(`${first?.x ?? 0} ${path[0]?.x ?? 0} ${path.pop()?.y ?? 0} ${path.pop()?.y ?? -1}\n`);
}

async function pausing(): Promise<void> {
  for (let round = 0; round < 2; round++) {
    const seen: number[] = [];
    for (let i = 0; i < 3; i++) {
      seen.push(round * 10 + i);
      await sleep(ms(1));
    }
    log(`${seen.shift() ?? 0} ${total(seen)} ${seen.length}\n`);
  }
}

program.watch("recent", (recent) => {
  log(`recent ${recent.length} ${recent.at(-1) ?? 0}\n`);
});

async function recents(): Promise<void> {
  const { recent } = program.state;
  recent.pop();
  recent.push();
  recent.length = 0;
  await sleep(ms(2));
  log("quiet\n");
  recent.push(3);
  keep(program.state.recent, 4);
  await sleep(ms(2));
  recent.shift();
  await sleep(ms(2));
  drain(recent);
  await sleep(ms(2));
  recent.push(8);
  recent.length = 0;
  await sleep(ms(2));
}

/* ---- State ---- */

program.watch("history", (history) => {
  log(`history ${history.reduce(add, 0)} of ${history.length}, ${history[0]!}\n`);
});

program.watch("levels", async (levels) => {
  await sleep(ms(2));
  log(`levels ${levels.reduce(add, 0)} ${total(levels)}\n`);
});

program.watch("spots", () => {
  log(`spots ${program.state.spots.reduce((sum, { x }) => sum + x, 0)}\n`);
});

async function fade(xs: number[], steps: number): Promise<number> {
  let written = 0;
  for (let i = 0; i < steps; i++) {
    await sleep(ms(3));
    xs[i % xs.length]! += 10;
    written += 1;
  }
  return written + total(xs);
}

async function state(): Promise<void> {
  const { history: alias } = program.state;
  const { levels } = program.state;
  log(`${record(alias, next() + 70_000)} ${record(program.state.history, 70_000)}\n`);
  rotate(alias, noisy(alias.length));
  await sleep(ms(5));
  alias[0] = alias[0]!;
  await sleep(ms(5));
  log(`quiet ${alias.at(-1) ?? 0} ${countDown(alias, 1)}\n`);
  await sleep(ms(5));
  rotate(levels, 200);
  levels.forEach((level, i) => {
    levels[i] = level + 1;
  });
  await sleep(ms(10));
  program.state.spots[1] = { ...program.state.spots[0]!, x: 40 };
  await sleep(ms(5));
  const own = [0, 0, 0.5];
  log(`${await fade(own, 4)} ${own[0]!}\n`);
  log(`${await fade([70_000], 2)}\n`);
  log(`${await fade(levels, 3)}\n`);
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
  parameters();
  searches(1);
  callbacks();
  endings(0);
  endings(1);
  endings(2);
  notNumbers(0);
  sizes();
  await awaited();
  counts[0] = await paused("first");
  log(`${counts[0]!}\n`);
  await state();
  growth(true);
  log(`${renew(1)} ${renew(2)} ${renew(1)}\n`);
  structs();
  [1, 2, 3, 4].forEach(choices);
  discards();
  await pausing();
  await recents();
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
