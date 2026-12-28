// @ts-nocheck `@0xp/panio/board` only exists inside nested-state.test.ts, which typechecks this file.
import { board } from "@0xp/panio/board";
import type { u8 } from "@0xp/panio/hal";
import { Led, Program, log, ms, sleep } from "@0xp/panio/std";

type Speed = "slow" | "fast";

const initial = {
  count: 0,
  led_isOn: 7,
  led: { isOn: false, blink: { count: 250 as u8, speed: "slow" as Speed, ratio: 0.5 } },
  led_isOn_2: 9,
  xs: [1, 2],
  log: { xs: [3, 4], names: ["a", "b"] },
};
const program = new Program(board, {
  state: initial,
  devices: { lamp: new Led(board.pins.LED) },
});
const { state } = program;
const { blink } = state.led;

function sum(xs: readonly number[]): number {
  let total = 0;
  for (const x of xs) total += x;
  return total;
}

function describe(): void {
  const { led, count } = state;
  const {
    isOn,
    blink: { count: blinks, ratio },
  } = led;
  led.isOn = !isOn;
  log(`${count} ${isOn} ${led.isOn} ${blinks} ${ratio}\n`);
}

function copies(): void {
  let { count } = program.state;
  let {
    led: {
      isOn,
      blink: { count: blinks },
    },
  } = state;
  const {
    devices: { lamp },
  } = program;
  count -= 1;
  isOn = !isOn;
  blinks += 1;
  if (isOn !== state.led.isOn) lamp.toggle();
  log(
    `${count} ${isOn} ${blinks} ${state.count} ${state.led.isOn} ${blink.count} ${lamp.isOn()}\n`,
  );
}

program.watch("count", (count, prev) => log(`count ${prev}->${count}\n`));
program.watch("xs", (xs) => log(`xs ${sum(xs)}\n`));

program.when(
  () => state.led.isOn,
  () => log(`on at ${blink.count}\n`),
);

program.when(
  () => sum(state.log.xs) > 100,
  () => log("full\n"),
);

program.spawn(async () => {
  await program.until(() => blink.count >= 252 && blink.speed === "fast");
  log("fast\n");
  const missed = await program.until(() => !state.led.isOn, { timeout: ms(3) });
  log(`${missed.ok}\n`);
});

program.spawn(async () => {
  await sleep(ms(5));
  state.led.isOn = !state.led.isOn;
  log(`${state.led.isOn} ${state.led_isOn} ${state.led_isOn_2}\n`);
  await sleep(ms(5));
  blink.count += 1;
  blink.count++;
  blink.ratio *= 3;
  await sleep(ms(5));
  blink.speed = "fast";
  await sleep(ms(15));
  describe();
  copies();
  const {
    state: {
      led: { isOn },
    },
  } = program;
  state.led.isOn = true;
  log(`${isOn} ${state.led.isOn}\n`);

  const { xs, names } = state.log;
  xs[1] = 90;
  state.log.xs.push(8);
  names[0] = "c";
  log(`${sum(xs)} ${xs.length} ${state.log.names.join()}\n`);
  await sleep(ms(5));
  state.log.xs = [5, 6];
  log(`${sum(state.log.xs)} ${sum(state.xs)}\n`);
  state.xs[0] = 4;
  state.count += 1;
});
