// @ts-nocheck `@0xp/panio/board` only exists inside compiler.test.ts, which typechecks this file.
import { board } from "@0xp/panio/board";
import {
  type f32,
  type i32,
  type u16,
  type u32,
  type u8,
  asI16,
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
