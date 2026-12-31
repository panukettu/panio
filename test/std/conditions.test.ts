import { afterEach, describe, expect, expectTypeOf, test } from "bun:test";

import { asU8, type u8 } from "@0xp/panio/hal";
import { Program, type Result, ms, now, sleep } from "@0xp/panio/std/core";
import { HIGH, In, LOW } from "@0xp/panio/std/gpio";
import { Led } from "@0xp/panio/std/led";

import { MockHal, createBoard } from "./mock-hal.ts";

function boot() {
  const mock = new MockHal();
  const board = createBoard(mock.hal, 2);
  const program = new Program(board, {
    state: { count: 0, go: false },
    devices: {
      led: new Led(board.pins.LED),
      limit: new In(board.pins.GP15, HIGH),
      trigger: new In(board.pins.GP16, LOW),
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
    const { mock, board, program, seen, limit, trigger } = boot();
    program.when(
      () => trigger.active(),
      () => void seen.push("trigger-active"),
    );
    program.spawn(async () => {
      await program.until(() => program.state.go);
      seen.push("go");
      await program.until(() => limit.active());
      seen.push("limit");
      await program.until(() => trigger.active());
      seen.push("trigger");
    });
    program.spawn(async () => {
      await sleep(ms(30));
      program.state.go = true;
    });
    await mock.advance(29);
    expect(seen).toEqual([]);
    await mock.advance(5);
    expect(seen).toEqual(["go"]);
    await mock.drive(board.pins.GP15, LOW);
    await mock.advance(5);
    expect(seen).toEqual(["go", "limit"]);
    await mock.drive(board.pins.GP16, HIGH);
    await mock.advance(5);
    expect(seen).toEqual(["go", "limit", "trigger-active", "trigger"]);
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

  test("conditions wait for tasks that go on through many promises", async () => {
    const { mock, program, seen } = boot();
    const pass = async (): Promise<void> => undefined;
    program.when(
      () => program.state.go,
      () => {
        seen.push("seen halfway");
      },
    );
    program.spawn(async () => {
      program.state.go = true;
      for (let i = 0; i < 200; i += 1) {
        await pass();
      }
      program.state.go = false;
    });
    await mock.advance(5);
    expect(seen).toEqual([]);
  });

  test("conditions hold at the moment of the change, also far into the program", async () => {
    const { mock, program, seen } = boot();
    program.when(
      () => program.state.go,
      () => {
        seen.push(`go@${now()}`);
        program.state.count = 1;
      },
    );
    program.watch(
      () => program.state.count,
      (count, prev) => {
        seen.push(`${prev}->${count}@${now()}`);
      },
    );
    program.spawn(async () => {
      await sleep(ms(31));
      program.state.go = true;
    });
    await mock.advance(31);
    expect(seen).toEqual(["go@31", "0->1@31"]);
  });

  test("nothing checks conditions after the program has stopped", async () => {
    const { mock, program } = boot();
    let checks = 0;
    program.spawn(async () => {
      await program.until(() => program.state.go);
      program.stop();
      await program.until(() => {
        checks += 1;
        return false;
      });
    });
    program.state.go = true;
    await mock.advance(20);
    expect(checks).toBe(0);
  });

  test("stopping the program ends `waitIdle` while a task still waits", async () => {
    const { mock, program, seen } = boot();
    program.spawn(async () => {
      await program.until(() => program.state.go, { timeout: ms(10) });
      seen.push("went on");
    });
    await mock.advance(1);
    const idle = program.waitIdle();
    program.stop();
    await idle;
    await mock.advance(20);
    expect(seen).toEqual([]);
  });

  test("stopping during `settled` or a handler wait ends `waitIdle` without checking again", async () => {
    const { mock, program, seen } = boot();
    let checks = 0;
    program.when(
      () => {
        checks += 1;
        return program.state.go;
      },
      async () => {
        seen.push("ran");
        program.stop();
        await program.until(() => false);
        seen.push("after");
      },
    );
    program.state.go = true;
    await mock.advance(0);
    await program.waitIdle();
    const afterStop = checks;
    program.state.count = 1;
    await mock.advance(20);
    expect(seen).toEqual(["ran"]);
    expect(checks).toBe(afterStop);
  });

  test("stopping before `settled` finishes prevents pending condition checks", async () => {
    const { mock, program } = boot();
    let checks = 0;
    program.when(
      () => {
        checks += 1;
        return program.state.go;
      },
      () => undefined,
    );
    program.state.go = true;
    const idle = program.waitIdle();
    program.stop();
    await idle;
    await mock.advance(20);
    expect(checks).toBe(0);
  });

  test("a cycling watched function gives later conditions, `until` and timers their turn", async () => {
    const { mock, program, seen } = boot();
    let flips = 0;
    let stop = false;
    program.watch(
      () => program.state.go,
      (go) => {
        if (!stop) {
          flips += 1;
          program.state.go = !go;
        }
      },
    );
    program.watch(
      () => program.state.count,
      (count) => void seen.push(`count:${count}`),
    );
    program.spawn(async () => {
      await program.until(() => program.state.count === 1);
      seen.push(`until:${flips}`);
    });
    program.every(ms(5), () => {
      stop = true;
      seen.push(`tick@${now()}`);
    });
    program.state.go = true;
    program.state.count = 1;
    await mock.advance(10);
    expect(seen.slice(0, 3)).toEqual(["count:1", "until:1", "tick@5"]);
    expect(flips).toBeGreaterThan(2);
  });

  test("only a timeout makes it a result", () => {
    const { program } = boot();
    const wait = () => program.until(() => true);
    const limited = () => program.until(() => true, { timeout: ms(1) });
    expectTypeOf(wait).returns.resolves.toEqualTypeOf<void>();
    expectTypeOf(limited).returns.resolves.toEqualTypeOf<Result<void, "timeout">>();
  });
});

describe("watch with a function", () => {
  test("runs for each new value with the one before it, until it is removed", async () => {
    const { mock, program, seen, led } = boot();
    const note = (value: unknown, prev: unknown): void => {
      seen.push(`${prev} -> ${value}`);
    };
    const removers = [
      program.watch(() => program.state.count > 3, note),
      program.watch(() => led.isOn(), note),
      program.watch(() => (program.state.go ? "going" : "idle"), note),
    ];
    const after = async (change: () => void): Promise<string[]> => {
      change();
      await mock.advance(5);
      return seen.splice(0);
    };
    expect(await after(() => (program.state.count = 2))).toEqual([]);
    expect(await after(() => (program.state.count = 4))).toEqual(["false -> true"]);
    expect(await after(() => (program.state.count = 9))).toEqual([]);
    expect(await after(() => led.on())).toEqual(["false -> true"]);
    expect(await after(() => (program.state.go = true))).toEqual(["idle -> going"]);
    for (const remove of removers) {
      remove();
    }
    expect(await after(() => led.off())).toEqual([]);
  });

  test("starts with the value at the call, like a watcher of a key", async () => {
    const { mock, program, seen, led } = boot();
    program.state.count = 5;
    led.on();
    program.watch("count", (count, prev) => void seen.push(`key ${prev} -> ${count}`));
    program.watch(
      () => program.state.count * 2,
      (count, prev) => void seen.push(`double ${prev} -> ${count}`),
    );
    program.watch(
      () => led.isOn(),
      () => void seen.push("led"),
    );
    program.state.count = 6;
    await mock.advance(5);
    expect(seen).toEqual(["key 5 -> 6", "double 10 -> 12"]);
  });

  test("only sees state that the watchers of keys are done with", async () => {
    const { mock, program, seen } = boot();
    program.watch(
      () => program.state.count,
      (count, prev) => void seen.push(`${prev} -> ${count}`),
    );
    program.watch(
      () => program.state.go,
      () => void seen.push("go"),
    );
    program.watch("count", (count) => {
      program.state.count = Math.min(count, 10);
    });
    program.watch("go", () => {
      program.state.go = false;
    });
    program.state.count = 20;
    program.state.go = true;
    await mock.advance(5);
    expect(seen).toEqual(["0 -> 10"]);
  });

  test("runs of an async handler never overlap and get the value of the run before", async () => {
    const { mock, program, seen } = boot();
    program.watch(
      () => program.state.count * 10,
      async (value, prev) => {
        seen.push(`${prev} -> ${value}`);
        await sleep(ms(20));
        seen.push("end");
      },
    );
    for (const count of [1, 2, 3]) {
      program.state.count = count;
      await mock.advance(5);
    }
    await mock.advance(60);
    expect(seen).toEqual(["0 -> 10", "end", "10 -> 30", "end"]);
  });

  test("takes keys of values and arrays, and functions that give a value", () => {
    const { mock } = boot();
    const nested = new Program(createBoard(mock.hal, 2), {
      state: { led: { isOn: true }, xs: [1], level: asU8(3) },
    });
    running.push(nested);
    nested.watch("xs", (xs) => void expectTypeOf(xs).toEqualTypeOf<number[]>());
    nested.watch("level", (level) => void expectTypeOf(level).toEqualTypeOf<u8>());
    nested.watch(
      () => nested.state.level,
      (level) => void expectTypeOf(level).toEqualTypeOf<u8>(),
    );
    nested.watch(
      () => `${nested.state.level}%`,
      (text, prev) => void expectTypeOf([text, prev]).toEqualTypeOf<string[]>(),
    );
    const ignore = (): void => undefined;
    // @ts-expect-error nothing changes the object itself
    nested.watch("led", ignore);
    // @ts-expect-error an array is the same before and after a change
    nested.watch(() => nested.state.xs, ignore);
  });
});

describe("async functions", () => {
  test("watch starts from the first value and runs for each new one, until it is removed", async () => {
    const { mock, program, seen } = boot();
    const read = async (): Promise<number> => {
      await sleep(ms(5));
      return program.state.count;
    };
    program.state.count = 1;
    const remove = program.watch(
      () => read(),
      (count, prev) => void seen.push(`${prev} -> ${count}@${now()}`),
    );
    await mock.advance(50);
    program.state.count = 2;
    await mock.advance(300);
    program.state.count = 3;
    await mock.advance(100);
    expect(seen).toEqual(["1 -> 2@110", "2 -> 3@425"]);
    remove();
    program.state.count = 4;
    await mock.advance(300);
    expect(seen).toHaveLength(2);
  });

  test("when runs each time that the result becomes true, also the first one", async () => {
    const { mock, program, seen } = boot();
    program.state.go = true;
    program.when(
      async () => program.state.go,
      () => void seen.push(`go@${now()}`),
      { interval: ms(10) },
    );
    await mock.advance(25);
    program.state.go = false;
    await mock.advance(10);
    program.state.go = true;
    await mock.advance(30);
    expect(seen).toEqual(["go@0", "go@40"]);
  });

  test("pause after each run, next to each other and to a timer", async () => {
    const { mock, program, seen } = boot();
    program.watch(
      async () => {
        seen.push(`slow@${now()}`);
        await sleep(ms(25));
        return 0;
      },
      () => undefined,
      { interval: ms(10) },
    );
    program.when(
      async () => {
        seen.push(`quick@${now()}`);
        return false;
      },
      () => undefined,
      { interval: ms(45) },
    );
    program.every(ms(20), () => void seen.push(`tick@${now()}`));
    await mock.advance(75);
    expect(seen).toEqual([
      "slow@0",
      "quick@0",
      "tick@20",
      "slow@35",
      "tick@40",
      "quick@45",
      "tick@60",
      "slow@70",
    ]);
  });

  test("runs of an async handler never overlap and get the value of the run before", async () => {
    const { mock, program, seen } = boot();
    program.watch(
      async () => program.state.count,
      async (count, prev) => {
        seen.push(`${prev} -> ${count}`);
        await sleep(ms(50));
        seen.push("end");
      },
      { interval: ms(5) },
    );
    for (const count of [0, 1, 2, 3]) {
      program.state.count = count;
      await mock.advance(10);
    }
    await mock.advance(200);
    expect(seen).toEqual(["0 -> 1", "end", "1 -> 3", "end"]);
  });

  test("removing it drops the value of a running read and a waiting run of the handler", async () => {
    const { mock, program, seen } = boot();
    const options = { interval: ms(5) };
    const removeReading = program.watch(
      async () => {
        const { count } = program.state;
        await sleep(ms(20));
        return count;
      },
      () => void seen.push("read"),
      options,
    );
    const removeWaiting = program.watch(
      async () => program.state.count,
      async (count) => {
        seen.push(`handle ${count}`);
        await sleep(ms(20));
      },
      options,
    );
    await mock.advance(22);
    program.state.count = 1;
    await mock.advance(5);
    program.state.count = 2;
    await mock.advance(8);
    removeReading();
    removeWaiting();
    await mock.advance(100);
    expect(seen).toEqual(["handle 1"]);
  });

  test("a running read and handler are work, the pause between runs is not", async () => {
    const { mock, program, seen } = boot();
    program.watch(
      async () => {
        await sleep(ms(10));
        return now();
      },
      async () => {
        await sleep(ms(30));
        seen.push("handled");
      },
    );
    const idle = async (): Promise<void> => {
      await program.waitIdle();
      seen.push(`idle@${now()}`);
    };
    const first = idle();
    await mock.advance(20);
    await first;
    await mock.advance(95);
    const second = idle();
    await mock.advance(40);
    await second;
    expect(seen).toEqual(["idle@10", "handled", "idle@150"]);
  });

  test("stopping the program ends them", async () => {
    const { mock, program, seen } = boot();
    program.watch(
      async () => {
        seen.push("read");
        await mock.hal.clock.sleep(ms(10));
        return now();
      },
      () => void seen.push("changed"),
    );
    program.when(
      async () => {
        await mock.hal.clock.sleep(ms(10));
        return true;
      },
      () => void seen.push("met"),
    );
    await mock.advance(5);
    program.stop();
    await program.waitIdle();
    await mock.advance(300);
    expect(seen).toEqual(["read"]);
  });

  test("give booleans, numbers and strings, and take an interval", () => {
    const { program } = boot();
    const { state } = program;
    const ignore = (): void => undefined;
    const interval = ms(20);
    program.watch(
      async () => asU8(3),
      (level, prev) => {
        expectTypeOf(level).toEqualTypeOf<u8>();
        expectTypeOf(prev).toEqualTypeOf<u8>();
      },
      { interval },
    );
    program.watch(
      async () => `${state.count}%`,
      (text, prev) => void expectTypeOf([text, prev]).toEqualTypeOf<string[]>(),
    );
    // @ts-expect-error a new object differs each time
    program.watch(async () => ({ count: state.count }), ignore);
    // @ts-expect-error an array is the same before and after a change
    program.watch(async () => [state.count], ignore);
    // @ts-expect-error nothing to compare
    program.watch(async () => undefined, ignore);
    // @ts-expect-error a condition is true or false
    program.when(async () => state.count, ignore);
    // @ts-expect-error functions that do not wait are checked in each cycle
    program.watch(() => state.count, ignore, { interval });
    // @ts-expect-error conditions that do not wait are checked in each cycle
    program.when(() => state.go, ignore, { interval });
    // @ts-expect-error `until` does not wait for a promise
    void (() => program.until(async () => state.go));
  });
});
