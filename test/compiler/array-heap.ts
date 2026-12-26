// @ts-nocheck `@0xp/panio/board` only exists inside compiler.test.ts, which typechecks this file.
import { board } from "@0xp/panio/board";
import type { i32, u8 } from "@0xp/panio/hal";
import { Program, log, ms, sleep } from "@0xp/panio/std";

interface Point {
  x: number;
  y: number;
}

const table: readonly u8[] = [3, 1, 4];
const other: readonly u8[] = [2, 7];
const spare: i32[] = [7, 8];
const idle: i32[] = [0];

const program = new Program(board, {
  state: {
    watched: [1, 2] as i32[],
    kept: [] as i32[],
    round: 0 as i32,
  },
});

function show(xs: readonly number[]): void {
  for (const x of xs) log(`${x} `);
  log(`(${xs.length})\n`);
}

function pick(isFirst: boolean, a: i32[], b: i32[]): i32[] {
  return isFirst ? a : b;
}

function either(isNew: boolean, xs: i32[]): i32[] {
  if (isNew) return [...xs, 9];
  return xs;
}

function countDown(n: i32): i32[] {
  if (n === 0) return [];
  const xs = countDown(n - 1);
  xs.unshift(n);
  return xs;
}

function replace(xs: i32[], next: i32[]): number {
  program.state.kept = next;
  return xs.length * 10 + program.state.kept.length;
}

function later(xs: i32[]): void {
  program.state.kept = xs;
}

function sum(xs: readonly number[]): number {
  return xs.reduce((total, x) => total + x, 0);
}

async function slow(xs: i32[], n: i32): Promise<i32[]> {
  const own = [...xs, n];
  await sleep(ms(1));
  own.push(xs.length);
  return n > 2 ? own : xs;
}

function assign(): void {
  let xs = [1, 2];
  const first = xs;
  xs.push(3);
  xs = [...xs, 4];
  xs.push(...xs);
  first.push(50);
  show(first);
  show(xs);
  xs = first;
  xs.length = 0;
  show(first);
  let bytes = table;
  bytes = first.length === 0 ? other : table;
  show(bytes);
  log(`${bytes[1] ?? 0} ${bytes.at(-1) ?? 0} ${bytes.indexOf(7)}\n`);
}

function choose(): void {
  const a = [1];
  const b = [2, 3];
  for (const isFirst of [true, false]) {
    const chosen = isFirst ? a : b;
    chosen.push(sum(pick(isFirst, b, a)));
    pick(!isFirst, a, b).push(5);
    show((isFirst ? a : b).map((x) => x * 2));
  }
  show(a);
  show(b);
  show(either(true, a));
  either(false, a).reverse();
  show(a);
  either(true, b);
}

function grow(): void {
  const all: i32[] = [];
  let last = all;
  for (let i = 0; i < 40; i++) {
    all.push(i);
    if (i % 3 === 0) all.splice(1, 1, i, i + 1);
    if (i === 20) last = all.slice(-3);
  }
  while (all.length > 5) all.shift();
  show(all);
  show(last);
  show(countDown(4));
}

function escape(): void {
  let best: i32[] = [];
  for (let i = 0; i < 4; i++) {
    const made = [i, i * i];
    if (i === 1) continue;
    const total = sum(made);
    if (total > sum(best)) best = made;
    if (i === 2) {
      later(made);
      break;
    }
  }
  best.push(6);
  show(best);
  show(program.state.kept);
}

function points(): void {
  let line: Point[] = [];
  for (const x of table) line = [...line, { x, y: line.length }];
  const names: string[] = [];
  line.forEach(({ x, y }) => names.push(x > 2 ? "far" : "near", y > 0 ? "up" : "flat"));
  for (const name of names) log(`${name} `);
  log(`${line.length}\n`);
}

function loops(): void {
  let xs = [1, 2, 3];
  for (const x of xs) {
    if (x < 3) xs.push(x * 10);
    if (x === 3) xs = [4, 5];
  }
  show(xs);
  xs.forEach((x) => {
    if (xs.length < 6) xs.push(x);
    log(`${x}, `);
  });
  show(xs);
  const shrinking = xs.filter((x) => {
    xs = xs.slice(1);
    return x > 4;
  });
  show(shrinking);
  show(xs);
}

program.watch("watched", async (xs) => {
  log(`[start ${xs.length}]\n`);
  await sleep(ms(20));
  log(`[end ${xs.length} ${sum(xs)}]\n`);
});

program.watch("kept", (xs) => {
  if (xs.length === 3) program.state.kept = [1];
  log(`[kept ${xs.length} ${program.state.kept.length}]\n`);
});

program.spawn(async () => {
  assign();
  choose();
  grow();
  escape();
  points();
  loops();
  await sleep(ms(5));

  const old = program.state.watched;
  old[0] = 3;
  await sleep(ms(5));
  program.state.watched = [9];
  old[1] = 4;
  await sleep(ms(30));
  old[0] = 5;
  await sleep(ms(30));
  show(old);
  show(program.state.watched);
  program.state.watched = program.state.watched;
  await sleep(ms(30));

  log(`${replace(program.state.kept, [1, 2])} `);
  log(`${replace(program.state.kept, spare)}\n`);
  spare[0] = 9;
  await sleep(ms(5));
  show(program.state.kept);

  let chain = [0];
  for (let i = 0; i < 5; i++) {
    chain = await slow(chain, i);
    if (i === 3) continue;
    const { kept } = program.state;
    program.state.kept = chain;
    await sleep(ms(1));
    log(`${kept.length} ${chain.length} `);
  }
  show(chain);
});

program.every(ms(300), () => {
  program.state.round += 1;
  let scratch: i32[] = [];
  for (let i = 0; i < 6; i++) {
    scratch = i % 2 === 0 ? [...scratch, i] : scratch.concat(scratch);
  }
  if (program.state.round < 3) {
    later(scratch);
  } else if (program.state.round === 3) {
    program.state.watched = idle;
  } else {
    program.state.kept = spare;
  }
});
