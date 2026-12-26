// @ts-nocheck `@0xp/panio/board` only exists inside compiler.test.ts, which typechecks this file.
import { board } from "@0xp/panio/board";
import {
  type f32,
  type i32,
  type u16,
  type u32,
  type u8,
  asI16,
  asI32,
  asU32,
  asU8,
} from "@0xp/panio/hal";
import { type Result, err, isErr, isOk, log, ms, ok, sleep } from "@0xp/panio/std";
import { Channel, Program } from "@0xp/panio/std/core";
import { Button } from "@0xp/panio/std/input";

import { LIMITS, type Point, add } from "./shapes.ts";

type Mode = "idle" | "fast" | "slow";

const { low, high } = LIMITS;
const queue = new Channel<u16, 2>(2);
const points = new Channel<Point, 3>(3);

const program = new Program(board, {
  state: {
    count: 0 as u8,
    mode: "idle" as Mode,
    ratio: 0.5 as f32,
    total: 0,
  },
  devices: {
    btn: new Button(board.pins.GP15, { pull: "up", longPressMs: 300 }),
  },
});
const { btn } = program.devices;

function nameOf(mode: Mode): string {
  switch (mode) {
    case "idle":
      return "I";
    case "fast":
    case "slow": {
      return mode;
    }
  }
}

function factorial(n: u32): u32 {
  return n <= 1 ? 1 : n * factorial(n - 1);
}

async function half(n: i32): Promise<Result<i32, "odd" | "zero">> {
  await sleep(ms(5));
  if (n === 0) {
    return err("zero");
  }
  return n % 2 === 0 ? ok((n / 2) | 0) : err("odd");
}

async function sum(from: i32, to: i32, step = 1): Promise<i32> {
  let total = 0;
  for (let i = from; i <= to; i += step) {
    if (i === 3) {
      continue;
    }
    await sleep(ms(1));
    total += i;
  }
  return total;
}

const forwarded = async (n: i32): Promise<i32> => sum(1, n);

function clamped(n: i32): u8 | undefined {
  return n > high ? asU8(n * 100) : undefined;
}

function numbers(a: i32, b: i32, big: u32, x: f32): void {
  log(`${a + b * 2} ${a - b} ${a / b} ${(a / b) | 0} ${a % b} ${Math.floor(a / b)}\n`);
  log(`${a << 5} ${a >> 1} ${a >>> 28} ${a & 6} ${a | 8} ${a ^ 3} ${~a}\n`);
  log(`${a < big} ${big - 1} ${big % 1000} ${big >>> 4} ${a === -7 && big !== 0}\n`);
  log(`${Math.round(x)} ${Math.ceil(x)} ${Math.trunc(-x)} ${x.toFixed(2)} ${Math.max(a, b, x)}\n`);
  log(`${Math.abs(a)} ${Math.sqrt(16)} ${asI16(70_000)} ${asU8(x)} ${asU32(a)} ${-x}\n`);
}

function choose(value: u32, isChosen: boolean) {
  return isChosen ? value : -1;
}

function difference(a: u32, b: u32) {
  if (a === b) {
    return 0;
  }
  return a - b;
}

async function lowered(value: u32) {
  await sleep(ms(1));
  return value - 10;
}

/** Results between a `u32` and a negative number, which no 32-bit type holds. */
async function signs(small: u32, big: u32, n: i32): Promise<void> {
  const chosen = n > 0 ? small : n;
  log(`${chosen} ${chosen < 0} ${chosen === n} ${choose(big, true)} ${choose(big, false)}\n`);
  log(`${n > 0 ? big : -1} ${(n > 0 ? big : -1) < 0} ${n > 0 ? -1 : big}\n`);
  log(`${small - 10} ${small - 10 < 0} ${-small} ${-big} ${small - big} ${big - small}\n`);
  log(`${(small - big) >>> 0} ${(small - big) | 0} ${difference(small, big)} ${n - big}\n`);
  log(`${small + n} ${big + n} ${small * n} ${big * n} ${small / n} ${big - 1 + small * n}\n`);
  log(`${n % small} ${small % n} ${big % (n - 6)} ${(small - 12) % 4}\n`);
  log(`${Math.floor(big / n)} ${Math.floor((small - 12) / 2)} ${((small - 12) / 2) | 0}\n`);
  log(`${Math.min(big, n)} ${Math.min(n, small)} ${Math.min(small, -n)} ${Math.min(big, 7)}\n`);
  log(`${Math.max(big, n)} ${Math.max(n, small)} ${Math.max(small, -n * 9)} ${Math.max(0, n)}\n`);
  log(`${Math.max(0, small - 10)} ${Math.min(n, small - 10, big)} ${Math.abs(small - big)}\n`);
  log(`${asI32(small - 10)} ${asU32(small - 10)} ${asU8(big - small)} ${asI16(small - big)}\n`);
  log(`${asU32(4_294_967_295) + 1} ${5_000_000_000 - small} ${big > 5_000_000_000}\n`);
  const before = small - big;
  let left = small - 3;
  await sleep(ms(1));
  while (left > -3) {
    left -= 1;
  }
  const after = await lowered(small);
  log(`${before} ${left} ${after} ${big - small > small}\n`);
  switch (small - 6) {
    case -1:
      log("minus one\n");
      break;
    default:
      log("another\n");
  }
}

const counters: u32[] = [5, 4_294_967_295];
const nothing: i32[] = [];

function told(value: i32): i32 {
  log(`told ${value} `);
  return value;
}

async function later(value: i32): Promise<i32> {
  await sleep(ms(1));
  return told(value);
}

/** Results without a type in the source, which each need one that holds all of them. */
function halfIf(isHalf: boolean, n: i32) {
  return isHalf ? n / 2 : n;
}

function below(n: i32, big: u32): number {
  if (n === 0) {
    return -1;
  }
  return n === 1 ? big : below(n - 1, big);
}

function rising(n: i32): number {
  return n === 0 ? 0.5 : rising(n - 1) + 1;
}

function larger(a: number, b: number): number {
  return a > b ? a : b;
}

function scaled(value: number, by = 0.5): number {
  return value * by;
}

/** Integer division, shifts of constants, and numbers that are not finite. */
async function edges(n: i32, at: i32): Promise<void> {
  log(
    `${halfIf(false, n)} ${halfIf(true, n)} ${below(2, 4_000_000_000)} ${below(0, 1)} ${rising(3)}\n`,
  );
  log(`${Math.floor((await later(9)) / 2)} `);
  log(`${((await later(-9)) / 2) | 0} ${Math.floor((counters[told(1)] ?? 0) / 3)}\n`);
  log(
    `${5_000_000_000 >>> n} ${-5 >>> n} ${3_000_000_000 >> n} ${1000 >> (n + 17)} ${1000 << n}\n`,
  );
  log(`${larger(counters[at]!, -1)} ${larger(-3, n)} ${scaled(n)} ${scaled(-n, 2)}\n`);
  const ratio: f32 = n / 2;
  const unknown: f32 = 0 / 0;
  log(
    `${ratio < 1 / 0} ${ratio > -1 / 0} ${ratio === unknown} ${ratio < Infinity} ${asU32(0 / 0)}\n`,
  );
  const big = counters[at]!;
  log(`${Math.max(n, 9) + big} ${(n % 2) + big} ${Math.abs(n - big) + big} ${-n * big}\n`);
  const isSet = n > 1;
  const same = isSet ? big + 0 : undefined;
  const less = isSet ? n - big : undefined;
  const plain: number | undefined = counters[at];
  log(`${same ?? 1} ${less ?? 1} ${plain ?? 1} ${nothing[told(4)] ?? 8}\n`);
  nothing[told(5)] = told(6);
  log("\n");
}

function branches(): void {
  const none = clamped(low);
  const some = clamped(high + 1);
  if (none === undefined && some !== undefined) {
    log(`some ${some}\n`);
  }
  const corner = add({ x: 1, y: 2 }, { x: low, y: -high });
  log(`corner ${corner.x},${corner.y} ` + (corner.x > 2 ? "big\n" : "small\n"));
  const moving = { x: 1, y: 1 };
  moving.x += 41;
  const { x, y: height } = moving;
  log(`moved ${x},${height}\n`);
  let box = { size: { x: 1, y: 1 }, id: 7 };
  box.size.x += 1;
  box.size = { x: box.size.x * 10, y: 3 };
  box.size.y += 1;
  log(`box ${box.size.x},${box.size.y}`);
  box = { size: { x: 0, y: 0 }, id: 8 };
  box.id += 1;
  log(` ${box.id}\n`);
  let wraps = 0;
  for (let i: u8 = 250; i < 255; i++) {
    wraps += 1;
  }
  for (let i: u8 = 9; i > 0; i -= 3) {
    wraps += 1;
  }
  log(`loops ${wraps}\n`);
}

async function results(): Promise<void> {
  const even = await half(8);
  if (even.ok) {
    log(`half ${even.value}\n`);
  }
  const odd = await half(7);
  if (!odd.ok) {
    switch (odd.error) {
      case "odd":
        log(`error ${odd.error}\n`);
        break;
      default:
        log("other\n");
    }
  }
  if (isErr(await half(0)) && isOk(even)) {
    log(`sum ${await forwarded(6)}\n`);
  }
}

async function loops(): Promise<void> {
  let i = 0;
  while (true) {
    i++;
    if (i > 4) {
      break;
    }
    if (i === 2) {
      await sleep(ms(2));
      continue;
    }
    program.state.total += i;
  }
  do {
    i -= 1;
  } while (i > 0);
  while ((await sum(1, i)) < 5) {
    i += 1;
  }
  log(`loops ${program.state.total} ${i}\n`);
}

program.spawn(async () => {
  log(`${factorial(10)} ${nameOf(program.state.mode)} ${nameOf("fast")}\n`);
  numbers(-7, 2, 4_000_000_000, 2.5);
  await signs(5, 4_294_967_295, -1);
  await edges(3, 1);
  branches();
  await results();
  await loops();
  program.state.ratio *= 3;
  program.state.mode = program.state.ratio > 1 ? "fast" : "slow";
  program.state.count += 200;
  await sleep(ms(20));
  points.trySend({ x: 9, y: 8 });
  const point = points.tryRecv();
  if (point !== undefined && points.tryRecv() === undefined) {
    log(`point ${point.x + point.y} ${program.state.ratio}\n`);
  }
});

program.spawn(async () => {
  await sleep(ms(100));
  for (let n: u16 = 0; n < 5; n++) {
    await queue.send(n);
  }
  log("sent\n");
});

program.spawn(async () => {
  let seen = 0;
  await sleep(ms(150));
  while (seen < 5) {
    const n = await queue.recv();
    seen += 1;
    log(`received ${n}\n`);
    await sleep(ms(3));
  }
});

program.watch("mode", (mode, prev) => {
  log(`mode ${prev} -> ${mode}\n`);
});

program.watch("count", async (count, prev) => {
  await sleep(ms(10));
  log(`count ${prev} -> ${count}\n`);
});

program.on(btn.change, (pressed) => log(pressed ? "down\n" : "up\n"));
program.on(btn.longPress, () => log("held\n"));
program.on(btn.release, async () => {
  await sleep(ms(10));
  log("released\n");
});

program.every(ms(400), async () => {
  await sleep(ms(1));
  log(`tick ${program.state.count}\n`);
  program.state.count += 1;
});
