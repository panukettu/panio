import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SimDeepSleepError, createSimBoard, startSimProject } from "@0xp/panio/hal-sim";
import { Program, deepSleep, ms, sec } from "@0xp/panio/std";

test("reusing the boot configuration isolates settings and keeps other state references", async () => {
  const { board, sim } = createSimBoard("pico");
  const state = { led: { on: false }, cache: new Map(), bytes: new Uint8Array(1), read: () => 1 };
  const config = { state, persist: ["led"] as const };
  const first = new Program(board, config);
  expect(first.state.cache).toBe(state.cache);
  expect(first.state.read).toBe(state.read);
  first.state.bytes[0] = 7;
  expect(state.bytes[0]).toBe(7);
  first.state.led.on = true;
  first.stop();
  const next = new Program(board, config);
  expect(next.state.led.on).toBe(false);
  next.stop();
  await sim.dispose();
});

test("a save waits until the changes stop, and a new boot drops later edits", async () => {
  const { board, sim } = createSimBoard("pico");
  const first = new Program(board, {
    state: { led: { isOn: false }, level: 1, ticks: 0 },
    persist: ["led", "level"],
  });
  first.state.led.isOn = true;
  await sim.advance(1999);
  first.state.level = 8;
  await sim.advance(1999);
  expect(board.hal.persist?.values.size).toBe(0);
  await sim.advance(1);
  first.state.level = 9;
  first.state.ticks++;
  first.stop();
  const initial = { level: 2, ticks: 0, led: { color: 3, isOn: false } };
  const next = new Program(board, {
    state: initial,
    persist: ["level", "led"],
  });
  expect(initial.level).toBe(2);
  expect(initial.led.isOn).toBe(false);
  expect(next.state).toEqual({ level: 8, ticks: 0, led: { color: 3, isOn: true } });
  const changes: number[] = [];
  next.watch("level", (_, prev) => {
    changes.push(prev);
  });
  await sim.advance(2100);
  expect(changes).toEqual([]);
  next.state.level = 2;
  await sim.advance(1);
  expect(changes).toEqual([8]);
  next.stop();
  await sim.dispose();
});

test("a save includes timer changes due at the same instant", async () => {
  const { board, sim } = createSimBoard("pico");
  const persist = { keys: ["level"], limit: sec(2) } as const;
  const config = { state: { level: 0 }, persist };
  const first = new Program(board, config);
  first.every(ms(500), () => {
    first.state.level++;
  });
  await sim.advance(5300);
  first.stop();
  const next = new Program(board, config);
  expect(next.state.level).toBe(10);
  next.stop();
  await sim.dispose();
});

test("deep sleep commits settings and a changed field type starts fresh", async () => {
  const { board, sim } = createSimBoard("arduino-nano");
  const first = new Program(board, {
    state: { mode: "auto" as "auto" | "manual", x: 1 },
    persist: ["mode", "x"],
  });
  first.state.mode = "manual";
  first.state.x = 2;
  expect(() => deepSleep({ after: ms(5) })).toThrow(SimDeepSleepError);
  await sim.advance(5);
  const next = new Program(board, {
    state: { x: false, mode: "auto" as "auto" | "manual" },
    persist: ["mode", "x"],
  });
  expect(next.state).toEqual({ x: false, mode: "manual" });
  next.stop();
  await sim.dispose();
});

test("reloading a running project reads the last save for that board", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "panio-persist-"));
  await Bun.write(join(projectRoot, "panio.config.json"), '{"board":"pico"}');
  await Bun.write(
    join(projectRoot, "src/main.ts"),
    `
    import { board } from "@0xp/panio/board";
    import { Program, log } from "@0xp/panio/std/core";
    const p = new Program(board, { state: { level: 1 }, persist: ["level"] });
    log(String(p.state.level));
    p.state.level++;
  `,
  );
  const runner = await startSimProject({ projectRoot, clock: "stepped", watch: false });
  try {
    await runner.send({ type: "step", ms: 1999 });
    await runner.snapshot();
    await runner.reload();
    expect((await runner.snapshot()).logs[0]?.message).toBe("1");
    await runner.send({ type: "step", ms: 2000 });
    await runner.snapshot();
    await runner.reload();
    expect((await runner.snapshot()).logs[0]?.message).toBe("2");
    await runner.switchBoard("pico2");
    expect((await runner.snapshot()).logs[0]?.message).toBe("1");
  } finally {
    await runner.stop();
    await rm(projectRoot, { recursive: true });
  }
});
