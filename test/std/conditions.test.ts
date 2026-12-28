import { afterEach, describe, expect, expectTypeOf, test } from "bun:test";

import { Program, type Result, ms, sleep } from "@0xp/panio/std/core";
import { DigitalIn } from "@0xp/panio/std/gpio";
import { Led } from "@0xp/panio/std/led";

import { MockHal, createBoard } from "./mock-hal.ts";

function boot() {
  const mock = new MockHal();
  const board = createBoard(mock.hal, 2);
  const program = new Program(board, {
    state: { count: 0, go: false },
    devices: {
      led: new Led(board.pins.LED),
      limit: new DigitalIn(board.pins.GP15, { pull: "up" }),
    },
  });
  running.push(program);
  const seen: string[] = [];
  return { mock, board, program, seen, ...program.devices };
}

const running: { stop: () => void }[] = [];

afterEach(() => {
  for (const program of running.splice(0)) {
    program.stop();
  }
});

describe("when", () => {
  test("runs once each time that state and devices become true together", async () => {
    const { mock, program, seen, led } = boot();
    program.when(
      () => program.state.count === 1 && led.isOn(),
      () => {
        seen.push("both");
      },
    );
    const after = async (change: () => void): Promise<string[]> => {
      change();
      await mock.advance(5);
      return seen.splice(0);
    };
    expect(await after(() => (program.state.count = 1))).toEqual([]);
    expect(await after(() => led.on())).toEqual(["both"]);
    expect(await after(() => led.on())).toEqual([]);
    expect(await after(() => led.off())).toEqual([]);
    expect(await after(() => led.on())).toEqual(["both"]);
  });

  test("runs at the start if the condition already holds, and stops when it is removed", async () => {
    const { mock, program, seen } = boot();
    const remove = program.when(
      () => !program.state.go,
      () => {
        seen.push("idle");
      },
    );
    await mock.advance(5);
    expect(seen).toEqual(["idle"]);
    remove();
    program.state.go = true;
    await mock.advance(5);
    program.state.go = false;
    await mock.advance(5);
    expect(seen).toEqual(["idle"]);
  });

  test("runs of an async handler never overlap", async () => {
    const { mock, program, seen } = boot();
    program.when(
      () => program.state.go,
      async () => {
        seen.push("start");
        await sleep(ms(20));
        seen.push("end");
      },
    );
    program.state.go = true;
    await mock.advance(5);
    program.state.go = false;
    await mock.advance(5);
    program.state.go = true;
    await mock.advance(60);
    expect(seen).toEqual(["start", "end", "start", "end"]);
  });
});

describe("until", () => {
  test("waits for state that another task sets, and for a pin", async () => {
    const { mock, board, program, seen, limit } = boot();
    program.spawn(async () => {
      await program.until(() => program.state.go);
      seen.push("go");
      await program.until(() => !limit.read());
      seen.push("limit");
    });
    program.spawn(async () => {
      await sleep(ms(30));
      program.state.go = true;
    });
    await mock.advance(29);
    expect(seen).toEqual([]);
    await mock.advance(5);
    expect(seen).toEqual(["go"]);
    await mock.drive(board.pins.GP15, false);
    await mock.advance(5);
    expect(seen).toEqual(["go", "limit"]);
  });

  test("a timeout gives a result, which tells whether the condition was met", async () => {
    const { mock, program } = boot();
    const results: Result<void, "timeout">[] = [];
    program.spawn(async () => {
      results.push(await program.until(() => program.state.go, { timeout: ms(20) }));
      program.state.go = true;
      results.push(await program.until(() => program.state.go, { timeout: ms(20) }));
    });
    await mock.advance(19);
    expect(results).toEqual([]);
    await mock.advance(10);
    expect(results).toEqual([
      { ok: false, error: "timeout" },
      { ok: true, value: undefined },
    ]);
  });

  test("a loop of met conditions leaves other tasks their turn", async () => {
    const { mock, program } = boot();
    program.spawn(async () => {
      while (!program.state.go) {
        program.state.count += 1;
        await program.until(() => program.state.count >= 0);
      }
    });
    program.every(ms(5), () => {
      program.state.go = true;
    });
    await mock.advance(20);
    expect(program.state.go).toBe(true);
    await program.waitIdle();
  });

  test("only a timeout makes it a result", () => {
    const { program } = boot();
    const wait = () => program.until(() => true);
    const limited = () => program.until(() => true, { timeout: ms(1) });
    expectTypeOf(wait).returns.resolves.toEqualTypeOf<void>();
    expectTypeOf(limited).returns.resolves.toEqualTypeOf<Result<void, "timeout">>();
  });
});
