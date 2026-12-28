// @ts-nocheck `@0xp/panio/board` only exists inside compiler.test.ts, which typechecks this file.
import { board } from "@0xp/panio/board";
import type { f32, i32, u16, u32, u8 } from "@0xp/panio/hal";
import { Channel, Program, clamp, log, mapRange, ms, nowUs, sleep } from "@0xp/panio/std";

const program = new Program(board, {
  state: {
    byte: 200 as u8,
    big: 4_000_000_000 as u32,
    low: -5 as i32,
    half: 0.5 as f32,
    none: NaN as f32,
    top: 20,
    bottom: 10,
  },
});
const queue = new Channel<u16, 3>(3);

function clamps(): void {
  const { byte, big, low, half, none, top, bottom } = program.state;
  log(`${clamp(low, 0, 10)} ${clamp(low, -9, -7)} ${clamp(byte, 0, 100)} ${clamp(byte, 0, 255)}\n`);
  log(`${clamp(big, 0, 3_000_000_000)} ${clamp(big, low - 1, 7)} ${clamp(low - 1, 0, big)}\n`);
  log(`${clamp(half, 0.75, 1)} ${clamp(half, 0, 0.25)} ${clamp(half, 0, 1)}\n`);
  log(`${clamp(none, 0, 1)} ${clamp(half, none, 1)} ${clamp(half, 0, none)}\n`);
  log(`${clamp(low, top, bottom)} ${clamp(byte, top, bottom)}\n`);
}

function ranges(): void {
  const { byte, low, half } = program.state;
  log(`${mapRange(byte, 0, 255, -1, 1).toFixed(4)} ${mapRange(half, 0, 1, 100, 0)}\n`);
  log(`${mapRange(low, 0, 10, 0, 100)} ${mapRange(low, 5, 5, 7, 9)}\n`);
}

function functions(): void {
  const { byte, low, half, none } = program.state;
  log(`${Math.exp(half).toFixed(4)} ${Math.log(byte).toFixed(4)} ${Math.log10(byte).toFixed(4)}\n`);
  log(`${Math.log(0)} ${Math.log(low)} ${Math.exp(none)}\n`);
  log(`${Math.asin(half).toFixed(4)} ${Math.acos(half).toFixed(4)} ${Math.atan(low).toFixed(4)}\n`);
  log(`${Math.hypot()} ${Math.hypot(low)} ${Math.hypot(3, 4)} ${Math.hypot(2, low, 14)}\n`);
  log(`${Math.hypot(none, low)} ${Math.hypot(none, 1, Infinity)}\n`);
}

function signs(): void {
  const { byte, big, low, half, none } = program.state;
  log(`${Math.sign(low)} ${Math.sign(byte)} ${Math.sign(big)} ${Math.sign(low - big)}\n`);
  log(`${Math.sign(byte - 200)} ${Math.sign(half)} ${Math.sign(-half)} ${Math.sign(none)}\n`);
}

function randoms(): void {
  let isInRange = true;
  let changes = 0;
  let last = Math.random();
  for (let i = 0; i < 200; i += 1) {
    const next = Math.random();
    isInRange = isInRange && next >= 0 && next < 1;
    changes += next === last ? 0 : 1;
    last = next;
  }
  log(`${isInRange} ${changes > 190}\n`);
}

function showQueue(): void {
  log(`${queue.length} ${queue.isEmpty()} ${queue.isFull()}\n`);
}

program.spawn(async () => {
  clamps();
  ranges();
  functions();
  signs();
  randoms();
  const start = nowUs();
  await sleep(ms(5));
  log(`${nowUs() - start}\n`);
  showQueue();
  await queue.send(1);
  showQueue();
  await queue.send(2);
  await queue.send(3);
  showQueue();
  await queue.recv();
  while (!queue.isEmpty()) {
    log(`${await queue.recv()} of ${queue.length + 1}\n`);
  }
  showQueue();
});
