// @ts-nocheck `@0xp/panio/board` only exists inside compiler.test.ts, which typechecks this file.
import { board } from "@0xp/panio/board";
import type { f32, i32, u32, u8 } from "@0xp/panio/hal";
import { Program, log, ms, sleep } from "@0xp/panio/std";

interface Point {
  x: i32;
  y: i32;
}

const gamma: readonly u8[] = [0, 4, 16, 64, 255];
const names: readonly string[] = ["zero", "one", "two"];
const tall: readonly u32[] = [4_294_967_295, 1, 2];
const points: readonly Point[] = [
  { x: 0, y: 0 },
  { x: 2, y: 3 },
];
const limits = [4_000_000_000, -1];
const bytes: u8[] = [200, 100, 0];
const temperatures: f32[] = [20.5, -3.25, 0];
const spare = [3, 9];
const setup = { a: 4, b: spare.pop()! };

const program = new Program(board, {
  state: {
    scaled: [1, 2],
    tail: [] as number[],
  },
});

function add(sum: number, value: number): number {
  return sum + value;
}

function isEven(value: number): boolean {
  return value % 2 === 0;
}

function same(value: number): number {
  return value;
}

function noisy(value: i32): i32 {
  log(`noisy ${value}\n`);
  return value;
}

function countTo(n: i32, step = 1): number[] {
  const counted: number[] = [];
  for (let i = 1; i <= n && counted.length < 3; i++) counted.push(i * step);
  return counted;
}

function print(xs: readonly number[]): void {
  for (const x of xs) log(`${x} `);
  log(`(${xs.length})\n`);
}

function compare(a: readonly number[], b: readonly number[]): void {
  log(`${a.length} ${b.length} ${a.reduce(add, 0)} ${b.reduce(add, 0)}\n`);
}

function logged(xs: number[]): number[] {
  log("logged ");
  return xs;
}

function either(isFirst: boolean): number[] {
  if (isFirst) return [1, 2];
  return countTo(3, 5);
}

const evens = (xs: readonly number[]) => xs.filter(isEven);

function own(x: number): number[] {
  return logged([x, x + 1]);
}

function results(): void {
  compare(countTo(2), countTo(3, 10));
  const few = countTo(1);
  const many = countTo(9, 0.5);
  few.push(8);
  compare(few, many);
  print(either(true));
  print(either(false));
  print(evens(bytes.concat(4, 6)));
  const same = logged(spare);
  same[0] = 11;
  log(`${same.length} ${spare[0]!} ${countTo(3).length} ${countTo(3)[1]!} ${own(6)[1] ?? 0}\n`);
  for (const x of countTo(2, 7).reverse()) log(`${x} `);
  log(
    `${countTo(4)
      .filter(isEven)
      .map((x) => x / 4)
      .indexOf(0.5)} ${countTo(3).at(-1) ?? 0}\n`,
  );
  countTo(noisy(1));
}

function transforms(): void {
  print(bytes.map((x) => x + 100));
  print(gamma.map((x, at) => x / 2 - at));
  print(limits.map(same));
  print(temperatures.slice(0, 2).filter((x) => x < 1));
  log(
    `${names.map((name) => name === "one").indexOf(true)} ${names.filter((_, at) => at !== 1)[1] ?? ""}\n`,
  );
  const moved = points.map(({ x, y }, at) => ({ x: y, y: x + at }));
  for (const { x, y } of moved) log(`${x},${y} `);
  const mixed: number[] = [...bytes, 300, ...temperatures.slice(0, 1), ...gamma];
  print(mixed);
  print(tall.concat([-1], 5));
  print(bytes.concat(countTo(2, 0.5), -1));
}

function slices(from: i32, to: i32): void {
  print(gamma.slice());
  print(gamma.slice(from));
  print(gamma.slice(-from, to));
  print(gamma.slice(to, from));
  print(gamma.slice(-90, 90));
  print(gamma.slice(undefined, -to));
}

function changesInPlace(at: i32): void {
  const xs = [5, 3, 9, 1];
  print(xs.reverse());
  print(xs.fill(0, at, -1));
  print(xs.fill(noisy(7), 3, 2).fill(4, -1));
  print([0.75, 0.25, 0.5].sort((a, b) => a - b));
  print(tall.slice().sort((a, b) => a - b));
  print(tall.slice().sort((a, b) => b - a));
  const ranked: Point[] = [
    { x: 1, y: 2 },
    { x: 2, y: 1 },
    { x: 3, y: 2 },
    { x: 4, y: 1 },
  ];
  for (const { x } of ranked.sort((a, b) => a.y - b.y)) log(`${x} `);
  const strange: f32[] = [2, 0 / (at - 1), 1];
  log(`${strange.sort((a, b) => a - b)[0]!}\n`);
}

function inserts(at: i32): void {
  const xs = [1, 2];
  log(`${xs.unshift(xs.length, ...xs)} ${xs.unshift()} `);
  print(xs);
  const removed = xs.splice(at, 2, 7.5, noisy(8), 9);
  print(removed);
  print(xs);
  xs.splice(-1);
  xs.splice(1, undefined);
  xs.splice(1, 0, 4);
  xs.splice(0, -3);
  print(xs.splice(90, 1, 6));
  print(xs);
  print(xs.splice(at));
}

const later = async (n: i32): Promise<number[]> => {
  await sleep(ms(1));
  return countTo(n, 3);
};

function passed(n: i32): Promise<number[]> {
  return later(n);
}

async function awaitedArrays(): Promise<void> {
  const first = await later(2);
  const second = await passed(3);
  await sleep(ms(1));
  compare(first, second);
  log(`${(await later(4)).slice(1, noisy(3)).length} `);
  log(`${(await passed(1))[0]!}\n`);
  for (const x of await later(2)) {
    await sleep(ms(1));
    log(`${x} `);
  }
  log("\n");
}

program.watch("scaled", (scaled) => {
  log(`scaled ${scaled.reduce(add, 0)} of ${scaled.length}\n`);
});

program.watch("tail", async (tail) => {
  const { length } = tail;
  await sleep(ms(1));
  log(`tail ${length} ${program.state.tail.at(-1) ?? 0}\n`);
});

function remember(value: number): void {
  program.state.tail = [...program.state.tail.slice(-2), value];
}

async function replacements(): Promise<void> {
  program.state.scaled = program.state.scaled.map((x) => x + program.state.scaled[0]!);
  print(program.state.scaled);
  await sleep(ms(2));
  program.state.scaled = [];
  await sleep(ms(2));
  program.state.scaled = [];
  await sleep(ms(2));
  program.state.scaled = countTo(3, 1.5);
  await sleep(ms(2));
  program.state.scaled.sort((a, b) => b - a).fill(2, 1, 1);
  await sleep(ms(2));
  program.state.scaled.splice(3, 0);
  program.state.scaled.fill(1, 2, 1);
  await sleep(ms(2));
  log("quiet\n");
  for (const value of [1, 2, 0.5, 4]) remember(value);
  print(program.state.tail);
  await sleep(ms(3));
  program.state.tail = program.state.tail.filter((x) => x > 1).reverse();
  await sleep(ms(3));
  print(program.state.tail);
}

program.spawn(async () => {
  results();
  transforms();
  slices(1, 3);
  slices(4, 3);
  changesInPlace(1);
  inserts(1);
  await awaitedArrays();
  await replacements();
});

log(`boot ${setup.a} ${spare.length}\n`);
