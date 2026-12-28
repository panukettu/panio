import { expect, test } from "bun:test";

import { SimDeepSleepError, createSimBoard } from "@0xp/panio/hal-sim";
import { Program, deepSleep, ms, us, wakeReason } from "@0xp/panio/std";
import { deepSleep as sleep, wakeReason as reason } from "@0xp/panio/std/sleep";

test("deep sleep ends execution and wakes on the first whole millisecond after the deadline", async () => {
  const { board, sim } = createSimBoard("pico");
  const program = new Program(board);
  let ticks = 0;
  program.every(ms(1), () => {
    ticks++;
  });
  expect(wakeReason()).toBe("power_on");
  expect(() => deepSleep({ after: us(1500) })).toThrow(SimDeepSleepError);
  expect(sim.snapshot().sleep).toMatchObject({ sleeping: true, request: { timerMs: 2 } });
  await sim.advance(1);
  expect(sim.snapshot().sleep.sleeping).toBe(true);
  await sim.advance(1);
  expect(sim.snapshot().sleep).toMatchObject({ sleeping: false, wakeReason: "timer" });
  expect(reason()).toBe("timer");
  expect(ticks).toBe(0);
  program.stop();
  await sim.dispose();
});

test("pin wake wins over the timer and cancels its effect on the next boot", async () => {
  const { board, sim } = createSimBoard("esp32-c3");
  const pin = sim.pin("GPIO2");
  sim.setPin(pin, true);
  expect(() => sleep({ pin, level: "low", after: ms(10) })).toThrow(SimDeepSleepError);
  sim.setPin(pin, true);
  expect(sim.snapshot().sleep.sleeping).toBe(true);
  sim.setPin(pin, false);
  expect(board.hal.sleep.wakeReason()).toBe("pin");
  expect(() => sleep()).toThrow(SimDeepSleepError);
  await sim.advance(20);
  expect(sim.snapshot().sleep.sleeping).toBe(true);
  sim.wake("reset");
  expect(wakeReason()).toBe("reset");
  await sim.dispose();
});

test("a matching level wakes immediately and a zero timer stays disarmed", async () => {
  const { sim } = createSimBoard("arduino-nano");
  const pin = sim.pin("D2");
  sim.setPin(pin, true);
  expect(() => sleep({ pin, level: "high" })).toThrow(SimDeepSleepError);
  expect(sim.snapshot().sleep).toMatchObject({ sleeping: false, wakeReason: "pin" });
  expect(() => sleep({ after: ms(0) })).toThrow(SimDeepSleepError);
  await sim.advance(1000);
  expect(sim.snapshot().sleep.sleeping).toBe(true);
  await sim.dispose();
});
