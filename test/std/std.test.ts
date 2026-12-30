import { describe, expect, expectTypeOf, test } from "bun:test";

import {
  type Hal,
  type Pin,
  asF32,
  asI32,
  asU8,
  type f32,
  type i32,
  type u8,
} from "@0xp/panio/hal";
import * as std from "@0xp/panio/std";
import { AnalogInput } from "@0xp/panio/std/analog";
import { Ble } from "@0xp/panio/std/ble";
import { Buzzer } from "@0xp/panio/std/buzzer";
import {
  Program,
  type Result,
  clamp,
  err,
  hz,
  log,
  mapRange,
  ms,
  now,
  nowUs,
  ok,
  sleep,
  timeout,
} from "@0xp/panio/std/core";
import { ADS1115 } from "@0xp/panio/std/drivers/ads1115";
import { BME280 } from "@0xp/panio/std/drivers/bme280";
import { DS3231 } from "@0xp/panio/std/drivers/ds3231";
import { INA219 } from "@0xp/panio/std/drivers/ina219";
import { MPU6050 } from "@0xp/panio/std/drivers/mpu6050";
import { PCA9685 } from "@0xp/panio/std/drivers/pca9685";
import { SSD1306 } from "@0xp/panio/std/drivers/ssd1306";
import { ST7789 } from "@0xp/panio/std/drivers/st7789";
import { Canvas, type PixelFormat, rgb565 } from "@0xp/panio/std/gfx";
import {
  HttpServer,
  type HttpServerOptions,
  type Request,
  Response,
  type RouteContext,
} from "@0xp/panio/std/http";
import { Button, type ButtonOptions } from "@0xp/panio/std/input";
import { Led, NeoPixel } from "@0xp/panio/std/led";
import { Motor, Servo } from "@0xp/panio/std/motor";
import { Uart } from "@0xp/panio/std/uart";
import { Ultrasonic } from "@0xp/panio/std/ultrasonic";
import { Wifi, type WifiOptions } from "@0xp/panio/std/wifi";

import { MockHal, createBoard } from "./mock-hal.ts";

function boot(bootMs = 0) {
  const mock = new MockHal(bootMs);
  const board = createBoard(mock.hal, 2);
  return { mock, board, pins: board.pins };
}

function render(canvas: Canvas<number, number, PixelFormat>): string[] {
  return Array.from({ length: canvas.height }, (_row, y) =>
    Array.from({ length: canvas.width }, (_column, x) =>
      canvas.getPixel(x, y) === 0 ? "." : "#",
    ).join(""),
  );
}

describe("Program", () => {
  test("runs the spec-v0 example app", async () => {
    const { mock, board } = boot();
    const program = new Program(board, {
      state: {
        ledOn: false,
        blinking: true,
      },
      devices: {
        oled: new SSD1306(board.i2c0, {
          sda: board.pins.GP4,
          scl: board.pins.GP5,
          width: 128,
          height: 64,
        }),
        btn: new Button(board.pins.GP15, { pull: "up", debounceMs: 25 }),
        led: new Led(board.pins.LED),
      },
    });
    program.on(program.devices.btn.press, () => {
      program.state.blinking = !program.state.blinking;
      log("toggled");
    });
    program.every(ms(500), () => {
      if (program.state.blinking) {
        program.state.ledOn = !program.state.ledOn;
      }
    });
    program.watch("ledOn", (ledOn) => {
      if (ledOn) program.devices.led.on();
      else program.devices.led.off();
    });
    program.spawn(async () => {
      const { oled } = program.devices;
      await oled.init();
      oled.canvas.clear();
      oled.canvas.text(8, 28, "Hello world!");
      await oled.flush();
      await sleep(ms(100));
      log("drawn");
    });

    const ledAfter = async (durationMs: number) => {
      await mock.advance(durationMs);
      return mock.level(board.pins.LED);
    };
    expect(await ledAfter(99)).toBe(false);
    expect(mock.logs).toEqual([]);
    expect(await ledAfter(401)).toBe(true);
    expect(mock.logs).toEqual(["drawn"]);
    expect(await ledAfter(500)).toBe(false);
    expect(await ledAfter(500)).toBe(true);

    await mock.drive(board.pins.GP15, false);
    expect(await ledAfter(5000)).toBe(true);
    expect(mock.logs).toEqual(["drawn", "toggled"]);

    const frame = mock.i2cWrites.filter(({ data }) => data[0] === 0x40);
    expect(frame.flatMap(({ data }) => data.slice(1))).toEqual([
      ...program.devices.oled.canvas.raw(),
    ]);
    program.stop();
  });

  test("watch reports changes once per cycle with the previous value", async () => {
    interface Climate {
      target: number;
      heating: boolean;
    }
    const { board } = boot();
    const state: Climate = { target: 20, heating: false };
    const program = new Program(board, { state });
    const seen: [number, number][] = [];
    const unwatch = program.watch("target", (value, prev) => {
      seen.push([value, prev]);
    });

    program.state.target = 21;
    program.state.target = 22;
    program.state.heating = true;
    await program.waitIdle();
    program.state.target = 22;
    await program.waitIdle();
    program.state.target = 19;
    await program.waitIdle();
    expect(seen).toEqual([
      [22, 20],
      [19, 22],
    ]);

    unwatch();
    program.state.target = 5;
    await program.waitIdle();
    expect(seen).toHaveLength(2);
    program.stop();
  });

  test("a watcher can trigger another watcher", async () => {
    const { board } = boot();
    const program = new Program(board, { state: { presses: 0, armed: false } });
    const armed: boolean[] = [];
    program.watch("armed", (value) => {
      armed.push(value);
    });
    program.watch("presses", (presses) => {
      program.state.armed = presses >= 2;
    });
    program.state.presses = 1;
    await program.waitIdle();
    program.state.presses = 2;
    await program.waitIdle();
    expect(armed).toEqual([true]);
    program.stop();
  });

  test("watch reports changes of an array once per cycle, also through other names", async () => {
    const { board } = boot();
    const program = new Program(board, { state: { xs: [3, 1, 2], empty: [] as number[], n: 0 } });
    const seen: string[] = [];
    program.watch("xs", (...args) => {
      seen.push(...args.map((xs) => xs.join()));
    });
    program.watch("empty", (empty) => {
      seen.push(`empty ${empty.length}`);
    });
    const after = async (change: () => void): Promise<string[]> => {
      change();
      await program.waitIdle();
      return seen.splice(0);
    };
    const { xs, empty } = program.state;
    expect(program.state.xs).toBe(xs);

    expect(
      await after(() => {
        xs[0] = 7;
        program.state.xs[1] = 8;
      }),
    ).toEqual(["7,8,2"]);
    expect(await after(() => (xs[0] = 7))).toEqual(["7,8,2"]);
    expect(await after(() => xs.push(4))).toEqual(["7,8,2,4"]);
    expect(await after(() => xs.sort())).toEqual(["2,4,7,8"]);
    expect(await after(() => xs.reverse())).toEqual(["8,7,4,2"]);
    expect(await after(() => xs.pop())).toEqual(["8,7,4"]);
    expect(await after(() => (program.state.n = 1))).toEqual([]);

    const unchanged = () => {
      xs.push();
      xs.length = 3;
      empty.pop();
      empty.reverse();
    };
    expect(await after(unchanged)).toEqual([]);
    expect(await after(() => empty.push(1))).toEqual(["empty 1"]);
    program.stop();
  });

  test("a caller that goes on after a helper is still in the same cycle", async () => {
    const { mock, board } = boot();
    const program = new Program(board, { state: { n: 0, xs: [0] } });
    const seen: string[] = [];
    const write = async (value: number): Promise<number> => {
      await sleep(ms(5));
      program.state.n = value;
      program.state.xs[0] = value;
      return value;
    };
    const twice = async (value: number): Promise<number> => (await write(value)) * 2;
    program.watch("n", (n, prev) => {
      seen.push(`n ${prev} ${n}`);
    });
    program.watch("xs", (xs) => {
      seen.push(`xs ${xs.join()}`);
    });
    program.spawn(async () => {
      const doubled = await twice(4);
      program.state.n = doubled;
      program.state.xs[0] = doubled;
    });
    await mock.advance(10);
    expect(seen).toEqual(["n 0 8", "xs 8"]);
    program.stop();
  });

  test("watch follows an array that replaces another", async () => {
    const { board } = boot();
    const program = new Program(board, { state: { xs: [1, 2] } });
    const seen: string[] = [];
    program.watch("xs", (xs) => {
      seen.push(xs.join());
    });
    const old = program.state.xs;
    program.state.xs = [3];
    await program.waitIdle();
    old[0] = 9;
    await program.waitIdle();
    program.state.xs[0] = 4;
    await program.waitIdle();
    expect(seen).toEqual(["3", "4"]);
    program.stop();
  });

  test("a field keeps its array when it is assigned to itself", async () => {
    const { board } = boot();
    const raw = [3, 1, 2];
    const program = new Program(board, { state: { xs: raw, ys: [0] } });
    const { state } = program;
    const seen: string[] = [];
    program.watch("xs", (xs) => {
      seen.push(`xs ${xs.join()}`);
    });
    program.watch("ys", (ys) => {
      seen.push(`ys ${ys.join()}`);
    });
    const after = async (change: () => void): Promise<string[]> => {
      change();
      await program.waitIdle();
      return seen.splice(0);
    };
    const alias = state.xs;

    expect(await after(() => (state.xs = alias))).toEqual([]);
    expect(await after(() => (state.xs = raw))).toEqual([]);
    expect(await after(() => (state.xs = state.xs.sort()))).toEqual(["xs 1,2,3"]);
    expect(await after(() => (state.xs = state.xs.reverse()))).toEqual(["xs 3,2,1"]);
    expect(state.xs).toBe(alias);
    expect(await after(() => (alias[0] = 9))).toEqual(["xs 9,2,1"]);
    expect(raw).toEqual([9, 2, 1]);

    expect(await after(() => (state.ys = state.xs))).toEqual(["ys 9,2,1"]);
    expect(await after(() => (state.ys[1] = 8))).toEqual(["xs 9,8,1", "ys 9,8,1"]);
    state.xs = [5];
    state.xs = alias;
    expect(state.xs).toBe(alias);
    program.stop();
  });

  test("only elements and a new length change an array", async () => {
    const { board } = boot();
    const program = new Program(board, { state: { xs: [1, 2] } });
    const { xs } = program.state;
    let changes = 0;
    program.watch("xs", () => {
      changes += 1;
    });
    for (const key of ["-1", "1.5", "01", "4294967295", "label", Symbol("tag")]) {
      Reflect.set(xs, key, 7);
    }
    xs.length = 2;
    await program.waitIdle();
    expect(changes).toBe(0);
    xs.length = 1;
    await program.waitIdle();
    xs[0] = 1;
    await program.waitIdle();
    expect(changes).toBe(2);
    program.stop();
  });

  test("a watcher that changes its array runs again in the next cycle", async () => {
    const { board } = boot();
    const program = new Program(board, { state: { xs: [0] } });
    const seen: number[] = [];
    program.watch("xs", (xs) => {
      const [first = 0] = xs;
      seen.push(first);
      if (first < 3) xs[0] = first + 1;
    });
    program.state.xs[0] = 1;
    await program.waitIdle();
    expect(seen).toEqual([1, 2, 3]);
    program.stop();
  });

  test("handlers of arrays get no previous value", () => {
    const { board } = boot();
    const program = new Program(board, { state: { xs: [1], on: false, readings: [1] as const } });
    program.watch("on", (on: boolean, prev: boolean) => void [on, prev]);
    program.watch("readings", (readings: readonly [1]) => void readings);
    // @ts-expect-error an array is the same before and after a change
    program.watch("xs", (xs: number[], prev: number[]) => void [xs, prev]);
    program.stop();
  });

  test("every keeps its period when the handler takes time, until cancelled", async () => {
    const { mock, board } = boot();
    const program = new Program(board);
    const ticks: number[] = [];
    const cancel = program.every(ms(10), async () => {
      ticks.push(mock.hal.clock.nowMs());
      await sleep(ms(3));
    });
    await mock.advance(35);
    expect(ticks).toEqual([10, 20, 30]);
    cancel();
    await mock.advance(50);
    expect(ticks).toHaveLength(3);
    program.stop();
  });

  test("every keeps its phase and queues one missed run after an overrun", async () => {
    const { mock, board } = boot();
    const program = new Program(board);
    const ticks: number[] = [];
    const cancel = program.every(ms(10), async () => {
      const at = mock.hal.clock.nowMs();
      ticks.push(at);
      if (at === 20) {
        await sleep(ms(35));
      }
    });
    await mock.advance(75);
    expect(ticks).toEqual([10, 20, 55, 60, 70]);
    cancel();
    await mock.advance(30);
    expect(ticks).toEqual([10, 20, 55, 60, 70]);
    program.stop();
  });

  test("on delivers events until that handler is cancelled", async () => {
    const { mock, board, pins } = boot();
    const program = new Program(board, { devices: { btn: new Button(pins.GP15) } });
    const seen: string[] = [];
    const cancel = program.on(program.devices.btn.press, () => void seen.push("cancelled"));
    program.on(program.devices.btn.press, () => void seen.push("kept"));
    cancel();
    await mock.drive(pins.GP15, true);
    expect(seen).toEqual(["kept"]);
    program.stop();
  });

  test("queues triggers while an async handler is still running, like the device", async () => {
    const { mock, board, pins } = boot();
    const program = new Program(board, {
      state: { count: 0 },
      devices: { btn: new Button(pins.GP15) },
    });
    const trace: string[] = [];
    program.on(program.devices.btn.press, async () => {
      program.state.count += 1;
      trace.push("start");
      await sleep(ms(500));
      trace.push("end");
    });
    program.watch("count", async (count, prev) => {
      await sleep(ms(1200));
      trace.push(`count ${prev}-${count}`);
    });
    for (let press = 0; press < 3; press += 1) {
      void mock.drive(pins.GP15, true);
      await mock.advance(50);
      void mock.drive(pins.GP15, false);
      await mock.advance(50);
    }
    expect(trace).toEqual(["start"]);
    await mock.advance(3000);
    expect(trace.join(" ")).toBe("start end start end start count 0-1 end count 1-3");
    program.stop();
  });

  test("stop halts tasks, timers, handlers, and devices", async () => {
    const { mock, board, pins } = boot();
    const program = new Program(board, {
      state: { count: 0 },
      devices: { btn: new Button(pins.GP15, { pull: "up" }), led: new Led(pins.LED) },
    });
    const trace: string[] = [];
    program.on(program.devices.btn.press, () => void trace.push("press"));
    program.watch("count", () => void trace.push("watch"));
    program.every(ms(10), () => void trace.push("tick"));
    program.spawn(async () => {
      for (;;) {
        await sleep(ms(4));
        trace.push("task");
      }
    });
    await mock.advance(10);
    expect(trace).toEqual(["task", "task", "tick"]);

    program.stop();
    program.state.count = 1;
    program.devices.led.on();
    log("ignored");
    await mock.drive(pins.GP15, false);
    await mock.advance(100);
    await program.waitIdle();
    expect(trace).toHaveLength(3);
    expect(mock.level(pins.LED)).toBe(false);
    expect(mock.logs).toEqual([]);
  });

  test("spawn1 exists only on dual-core boards", async () => {
    const { hal } = new MockHal();
    const ran: string[] = [];
    const dual = new Program(createBoard(hal, 2), { state: { level: 0 } });
    dual.spawn1(async () => void ran.push("core1"));
    await dual.waitIdle();
    dual.stop();
    expect(ran).toEqual(["core1"]);

    const single = new Program(createBoard(hal, 1));
    // @ts-expect-error single-core boards have no core 1
    single.spawn1(async () => {});
    // @ts-expect-error unknown state key
    single.watch("missing", () => {});
    single.stop();
  });
});

test("std and its subpaths expose the same helpers, peripherals and drivers", () => {
  expect(std).toMatchObject({
    now,
    nowUs,
    clamp,
    mapRange,
    AnalogInput,
    Buzzer,
    Motor,
    Servo,
    Uart,
    Ultrasonic,
    ADS1115,
    DS3231,
    INA219,
    MPU6050,
    PCA9685,
    HttpServer,
    Response,
  });
});

test("now and nowUs track the active clock across u32 wraparound and reset on stop", async () => {
  const { mock, board } = boot(2 ** 32 - 2);
  const program = new Program(board);
  const since = now();
  const sinceUs = nowUs();
  expect(since).toBe(2 ** 32 - 2);
  expect(sinceUs).toBe(2 ** 32 - 2000);
  await mock.advance(3.25);
  expect(now()).toBe(1);
  expect(nowUs()).toBe(1250);
  expect((now() - since) >>> 0).toBe(3);
  expect((nowUs() - sinceUs) >>> 0).toBe(3250);
  program.stop();
  expect(now()).toBe(0);
  expect(nowUs()).toBe(0);
});

test("clamp keeps sized types with sized or literal bounds", () => {
  const low = clamp(asI32(-5), -2, 2);
  const speed = clamp(asF32(0.75), -1, 1);
  const high = clamp(asU8(12), asU8(0), asU8(10));
  expectTypeOf(low).toEqualTypeOf<i32>();
  expectTypeOf(speed).toEqualTypeOf<f32>();
  expectTypeOf(high).toEqualTypeOf<u8>();
  expect(low).toBe(-2);
  expect(speed).toBe(0.75);
  expect(high).toBe(10);
  expect(clamp(1.75, 0, 1.5)).toBe(1.5);
});

test("clamp propagates NaN from any argument even when the other bound would apply", () => {
  expect(clamp(Number.NaN, 0, 1)).toBeNaN();
  expect(clamp(2, Number.NaN, 1)).toBeNaN();
  expect(clamp(-1, 0, Number.NaN)).toBeNaN();
});

test("mapRange scales to f32, supports reversed outputs and handles a zero input span", () => {
  expect(mapRange(11, 10, 13, 1, 2)).toBe(Math.fround(4 / 3));
  expect(mapRange(25, 0, 100, 1, -1)).toBe(0.5);
  expect(mapRange(7, 7, 7, 0.1, 1)).toBe(Math.fround(0.1));
});

test("timeout yields the task's value or a timeout error", async () => {
  const { mock, board } = boot();
  const program = new Program(board);
  const results: Result<string, "timeout">[] = [];
  const race = async (taskMs: number) => {
    const result = await timeout(ms(50), async () => {
      await sleep(ms(taskMs));
      return `took ${taskMs}`;
    });
    results.push(result);
  };
  program.spawn(async () => race(20));
  program.spawn(async () => race(80));
  await mock.advance(49);
  expect(results).toEqual([ok("took 20")]);
  await mock.advance(1);
  expect(results).toEqual([ok("took 20"), err("timeout")]);
  program.stop();
});

describe("Button", () => {
  function press(options: ButtonOptions, bootMs = 0) {
    const { mock, board, pins } = boot(bootMs);
    const program = new Program(board, { devices: { btn: new Button(pins.GP15, options) } });
    const { btn } = program.devices;
    const events: string[] = [];
    program.on(btn.press, () => void events.push("press"));
    program.on(btn.release, () => void events.push("release"));
    program.on(btn.change, (pressed) => void events.push(`change:${pressed}`));
    program.on(btn.longPress, () => void events.push("longPress"));
    return {
      mock,
      program,
      btn,
      events,
      set: async (high: boolean) => mock.drive(pins.GP15, high),
    };
  }

  test("reports a press at t = 0 and ignores the bounces around it", async () => {
    const { mock, btn, events, set } = press({ pull: "up", debounceMs: 25 });
    expect(btn.isPressed()).toBe(false);
    for (const level of [false, true, false]) {
      await set(level);
      await mock.advance(1);
    }
    await mock.advance(100);
    expect(events).toEqual(["press", "change:true"]);
    expect(btn.isPressed()).toBe(true);

    for (const level of [true, false, true]) {
      await set(level);
      await mock.advance(1);
    }
    await mock.advance(100);
    expect(events).toEqual(["press", "change:true", "release", "change:false"]);
    expect(btn.isPressed()).toBe(false);
  });

  test("still reports the release of a tap shorter than the debounce window", async () => {
    const { mock, btn, events, set } = press({ pull: "up", debounceMs: 25 });
    await set(false);
    await mock.advance(10);
    await set(true);
    expect(events).toEqual(["press", "change:true"]);
    await mock.advance(15);
    expect(events).toEqual(["press", "change:true", "release", "change:false"]);
    expect(btn.isPressed()).toBe(false);
  });

  test("fires longPress once per hold, and not after an early release", async () => {
    const { mock, program, events, set } = press({ pull: "down", longPressMs: 300 });
    await set(true);
    await mock.advance(299);
    await set(false);
    await mock.advance(1000);
    expect(events).not.toContain("longPress");

    await set(true);
    await mock.advance(300);
    expect(events.filter((event) => event === "longPress")).toHaveLength(1);
    await mock.advance(1000);
    await set(false);
    await mock.advance(1000);
    await set(true);
    program.stop();
    await mock.advance(1000);
    expect(events.filter((event) => event === "longPress")).toHaveLength(1);
  });

  test("detaching cancels a pending long press", async () => {
    const { mock, program, btn, set } = press({ pull: "up", longPressMs: 300 });
    let longPresses = 0;
    btn.longPress.subscribe(() => {
      longPresses += 1;
    });
    await set(false);
    program.stop();
    await mock.advance(1000);
    expect(longPresses).toBe(0);
  });

  test("debounces across the u32 millisecond wraparound", async () => {
    const { mock, events, set } = press({ pull: "up", debounceMs: 25 }, 2 ** 32 - 10);
    await set(false);
    await mock.advance(50);
    await set(true);
    expect(events).toEqual(["press", "change:true", "release", "change:false"]);
  });

  test("waits at least 1 ms in both phases, settles before longPress, and detaches on reattach", async () => {
    for (const longPressMs of [10, 25]) {
      const held = press({ pull: "down", debounceMs: 25, longPressMs });
      await held.set(true);
      await held.mock.advance(25);
      expect(held.events).not.toContain("longPress");
      await held.mock.advance(1);
      expect(held.events).toContain("longPress");
      held.program.stop();
    }

    const releasedAtDebounce = press({ pull: "down", debounceMs: 25, longPressMs: 10 });
    await releasedAtDebounce.set(true);
    await releasedAtDebounce.mock.advance(25);
    await releasedAtDebounce.set(false);
    await releasedAtDebounce.mock.advance(50);
    expect(releasedAtDebounce.events).toEqual(["press", "change:true", "release", "change:false"]);
    releasedAtDebounce.program.stop();

    const zeroDebounce = press({ pull: "down", debounceMs: 0, longPressMs: 1 });
    await zeroDebounce.set(true);
    await zeroDebounce.mock.advance(1);
    expect(zeroDebounce.events).not.toContain("longPress");
    await zeroDebounce.mock.advance(1);
    expect(zeroDebounce.events).toContain("longPress");
    zeroDebounce.program.stop();

    const bounced = press({ pull: "down", debounceMs: 25, longPressMs: 10 });
    await bounced.set(true);
    await bounced.mock.advance(10);
    await bounced.set(false);
    await bounced.mock.advance(50);
    expect(bounced.events).not.toContain("longPress");
    bounced.program.stop();

    const first = boot();
    const second = boot();
    const btn = new Button(first.pins.GP15, { pull: "down" });
    let presses = 0;
    btn.press.subscribe(() => {
      presses += 1;
    });
    btn.attachHal(first.mock.hal);
    btn.attachHal(second.mock.hal);
    await first.mock.drive(first.pins.GP15, true);
    expect(presses).toBe(0);
  });
});

describe("Led", () => {
  test("switches between digital output and PWM brightness", () => {
    const { mock, board, pins } = boot();
    const led = new Led(pins.LED, { pwmFrequency: hz(2000) });
    const program = new Program(board, { devices: { led } });
    led.toggle();
    expect([led.isOn(), mock.level(pins.LED)]).toEqual([true, true]);
    led.toggle();
    expect([led.isOn(), mock.level(pins.LED)]).toEqual([false, false]);

    led.setBrightness(0.25);
    expect(mock.pwmFrequencies.get(pins.LED.id)).toBe(2000);
    expect([led.isOn(), mock.pwmDuties.get(pins.LED.id)]).toEqual([true, 0.25]);
    led.setBrightness(7);
    expect(mock.pwmDuties.get(pins.LED.id)).toBe(1);

    mock.gpioModes.clear();
    led.on();
    expect(mock.pwmFrequencies.has(pins.LED.id)).toBe(false);
    expect(mock.pwmDuties.has(pins.LED.id)).toBe(false);
    expect(mock.gpioModes.get(pins.LED.id)).toBe("output");
    expect(mock.level(pins.LED)).toBe(true);
    program.stop();
  });

  test("inverts levels and duty when active low", () => {
    const { mock, board, pins } = boot();
    const led = new Led(pins.LED, { activeLow: true });
    const program = new Program(board, { devices: { led } });
    expect([led.isOn(), mock.level(pins.LED)]).toEqual([false, true]);
    led.on();
    expect(mock.level(pins.LED)).toBe(false);
    led.setBrightness(0.25);
    expect(mock.pwmDuties.get(pins.LED.id)).toBe(0.75);
    program.stop();
  });

  test("setBrightness needs a PWM pin", () => {
    const { pins } = boot();
    const led = new Led(pins.D13);
    led.on();
    // @ts-expect-error D13 has no pwm capability
    led.setBrightness(0.5);
    expect(led.pin.name).toBe("D13");
  });
});

describe("NeoPixel", () => {
  test("sends RGB pixels with the wire order alongside", async () => {
    const { mock, board, pins } = boot();
    const strip = new NeoPixel(pins.GP16, 3);
    const program = new Program(board, { devices: { strip } });
    strip.fill(1, 2, 3);
    strip.setPixel(1, 10, 20, 30);
    strip.setPixel(3, 99, 99, 99);
    strip.setPixel(-1, 99, 99, 99);
    await strip.show();
    strip.clear();
    await strip.show();
    expect(mock.neopixelWrites).toEqual([
      { pinId: 16, pixels: [1, 2, 3, 10, 20, 30, 1, 2, 3], order: "grb" },
      { pinId: 16, pixels: Array.from({ length: 9 }, () => 0), order: "grb" },
    ]);
    program.stop();
  });

  test("adds a white channel for RGBW strips", async () => {
    const { mock, board, pins } = boot();
    const strip = new NeoPixel(pins.GP16, 2, { rgbw: true });
    const program = new Program(board, { devices: { strip } });
    strip.setPixel(0, 1, 2, 3, 4);
    strip.setPixel(1, 5, 6, 7);
    await strip.show();
    expect(mock.neopixelWrites).toEqual([
      { pinId: 16, pixels: [1, 2, 3, 4, 5, 6, 7, 0], order: "grbw" },
    ]);
    program.stop();
  });

  test.each([
    [0, 1, 1, [255, 0, 0]],
    [60, 1, 1, [255, 255, 0]],
    [120, 1, 1, [0, 255, 0]],
    [210, 1, 1, [0, 128, 255]],
    [240, 1, 0.5, [0, 0, 128]],
    [-60, 1, 1, [255, 0, 255]],
    [360, 0.5, 1, [255, 128, 128]],
    [77, 0, 2, [255, 255, 255]],
  ])("converts hsv(%p, %p, %p)", (h, s, v, rgb) => {
    const strip = new NeoPixel(boot().pins.GP16, 1);
    strip.setHsv(0, h, s, v);
    expect([...strip.raw()]).toEqual(rgb);
  });
});

describe("Canvas", () => {
  test("lays out mono1 in SSD1306 pages and rgb565 in big-endian rows", () => {
    const mono = new Canvas(4, 16, "mono1");
    mono.pixel(1, 10);
    mono.pixel(3, 0);
    expect([...mono.raw()]).toEqual([0, 0, 0, 1, 0, 4, 0, 0]);
    mono.pixel(1, 10, 0);
    expect(mono.getPixel(1, 10)).toBe(0);

    const color = new Canvas(2, 2, "rgb565");
    color.clear(rgb565(255, 0, 0));
    color.pixel(1, 1, rgb565(0, 255, 0));
    color.pixel(0, 1);
    expect([...color.raw()]).toEqual([0xf8, 0, 0xf8, 0, 0xff, 0xff, 0x07, 0xe0]);
    expect(color.getPixel(1, 1)).toBe(0x07e0);
    expect(rgb565(0, 0, 255)).toBe(0x001f);
  });

  test("draws lines, rectangles, and circles", () => {
    const lines = new Canvas(7, 4, "mono1");
    lines.line(0, 0, 6, 3);
    expect(render(lines)).toEqual(["##.....", "..##...", "....##.", "......#"]);
    lines.clear();
    lines.line(1, 3, 1, 0);
    lines.line(6, 2, 3, 2);
    expect(render(lines)).toEqual([".#.....", ".#.....", ".#.####", ".#....."]);

    const boxes = new Canvas(9, 4, "rgb565");
    boxes.rect(0, 0, 4, 4);
    boxes.fillRect(5, 1, 3, 2);
    boxes.rect(8, 0, 0, 4);
    expect(render(boxes)).toEqual(["####.....", "#..#.###.", "#..#.###.", "####....."]);

    const round = new Canvas(7, 7, "mono1");
    round.circle(3, 3, 3);
    expect(render(round)).toEqual([
      "..###..",
      ".#...#.",
      "#.....#",
      "#.....#",
      "#.....#",
      ".#...#.",
      "..###..",
    ]);
  });

  test("renders text with a one-column gap and ? for unknown characters", () => {
    const canvas = new Canvas(17, 7, "mono1");
    canvas.text(0, 0, "Hié");
    expect(render(canvas)).toEqual([
      "#...#...#....###.",
      "#...#.......#...#",
      "#...#..##.......#",
      "#####...#......#.",
      "#...#...#.....#..",
      "#...#...#........",
      "#...#..###....#..",
    ]);
  });

  test("blits opaque sprites of the same format", () => {
    const sprite = new Canvas(2, 2, "mono1");
    sprite.pixel(0, 0);
    sprite.pixel(1, 1);
    const canvas = new Canvas(4, 3, "mono1");
    canvas.clear(1);
    canvas.blit(sprite, 1, 1);
    canvas.blit(sprite, 3, -1);
    expect(render(canvas)).toEqual(["###.", "##.#", "#.##"]);
    // @ts-expect-error formats must match
    new Canvas(4, 3, "rgb565").blit(sprite, 0, 0);
  });

  test.each(["mono1", "rgb565"] as const)("clips %s drawing at the edges", (format) => {
    const canvas = new Canvas(5, 5, format);
    canvas.pixel(-1, 0);
    canvas.pixel(5, 0);
    canvas.pixel(0, 5);
    canvas.fillRect(-10, -10, 5, 5);
    canvas.fillRect(0, 0, -3, 4);
    canvas.text(-20, 2, "abc");
    canvas.text(2, 40, "abc");
    expect(render(canvas).join("")).not.toContain("#");
    expect(canvas.getPixel(-1, 9)).toBe(0);

    canvas.line(-3, 2, Number.POSITIVE_INFINITY, 2);
    canvas.fillRect(3, 3, 100, 100);
    canvas.circle(0, 0, 1);
    canvas.fillRect(-2, 1, 3, 1);
    expect(render(canvas)).toEqual([".#...", "#....", "#####", "...##", "...##"]);
  });
});

describe("SSD1306", () => {
  function attach(width: number, height: number) {
    const { mock, board, pins } = boot();
    const options = { sda: pins.GP4, scl: pins.GP5, width, height };
    const program = new Program(board, { devices: { oled: new SSD1306(board.i2c0, options) } });
    return { mock, program, oled: program.devices.oled };
  }

  test("initializes the panel and flushes every page", async () => {
    const { mock, program, oled } = attach(128, 64);
    expect(mock.i2cConfigs.map(({ frequency }) => frequency)).toEqual([hz(400_000)]);
    expect(await oled.init()).toEqual(ok(undefined));
    const [init] = mock.i2cWrites.splice(0);
    expect(init?.address).toBe(0x3c);
    expect(init?.data.slice(0, 2)).toEqual([0x00, 0xae]);
    expect(init?.data.at(-1)).toBe(0xaf);
    expect(init?.data).toEqual(expect.arrayContaining([0xa8, 63, 0xda, 0x12]));

    oled.canvas.pixel(127, 63);
    expect(await oled.flush()).toEqual(ok(undefined));
    const [window, ...pages] = mock.i2cWrites.splice(0).map(({ data }) => data);
    expect(window).toEqual([0x00, 0x21, 0, 127, 0x22, 0, 7]);
    expect(pages.map((page) => [page.length, page[0]])).toEqual(
      Array.from({ length: 8 }, () => [129, 0x40]),
    );
    expect(pages.at(-1)?.at(-1)).toBe(0x80);

    await oled.setContrast(0x7f);
    await oled.setDisplayOn(false);
    await oled.setDisplayOn(true);
    expect(mock.i2cWrites.map(({ data }) => data)).toEqual([
      [0x00, 0x81, 0x7f],
      [0x00, 0xae],
      [0x00, 0xaf],
    ]);
    program.stop();
  });

  test("centers panels narrower than the controller", async () => {
    const { mock, program, oled } = attach(64, 48);
    await oled.flush();
    expect(mock.i2cWrites[0]?.data).toEqual([0x00, 0x21, 32, 95, 0x22, 0, 5]);
    program.stop();
  });

  test("returns bus errors instead of throwing", async () => {
    const { mock, program, oled } = attach(128, 32);
    mock.i2cFault = "nack";
    expect(await oled.init()).toEqual(err("nack"));
    expect(await oled.flush()).toEqual(err("nack"));
    mock.i2cFault = undefined;
    program.stop();
    expect(await oled.flush()).toEqual(err("bus_error"));
  });
});

describe("ST7789", () => {
  test("resets, initializes, and streams frames with DC framing", async () => {
    const { mock, board, pins } = boot();
    const tft = new ST7789(board.spi0, {
      sck: pins.GP2,
      mosi: pins.GP3,
      cs: pins.GP5,
      dc: pins.GP6,
      rst: pins.GP7,
      bl: pins.GP8,
      width: 4,
      height: 2,
      xOffset: 300,
      yOffset: 20,
    });
    const program = new Program(board, { devices: { tft } });
    const commands = () =>
      mock.spiWrites.splice(0).map(({ data, levels }) => [levels.get(6) ? "data" : "cmd", ...data]);

    const init = tft.init();
    expect(mock.level(pins.GP7)).toBe(false);
    await mock.advance(10);
    expect(mock.level(pins.GP7)).toBe(true);
    expect(mock.spiWrites).toEqual([]);
    await mock.advance(500);
    expect(await init).toEqual(ok(undefined));
    expect(mock.level(pins.GP8)).toBe(true);
    expect(commands()).toEqual([
      ["cmd", 0x01],
      ["cmd", 0x11],
      ["cmd", 0x3a],
      ["data", 0x55],
      ["cmd", 0x36],
      ["data", 0x00],
      ["cmd", 0x21],
      ["cmd", 0x13],
      ["cmd", 0x29],
    ]);

    tft.canvas.pixel(3, 1, 0x1234);
    expect(await tft.flush()).toEqual(ok(undefined));
    expect(commands()).toEqual([
      ["cmd", 0x2a],
      ["data", 0x01, 0x2c, 0x01, 0x2f],
      ["cmd", 0x2b],
      ["data", 0x00, 20, 0x00, 21],
      ["cmd", 0x2c],
      ["data", ...Array.from({ length: 14 }, () => 0), 0x12, 0x34],
    ]);
    tft.setBacklight(false);
    expect(mock.level(pins.GP8)).toBe(false);
    program.stop();
  });

  test("works without optional pins and returns bus errors", async () => {
    const { mock, board, pins } = boot();
    const options = { sck: pins.GP2, mosi: pins.GP3, dc: pins.GP6, width: 240, height: 240 };
    const tft = new ST7789(board.spi0, options);
    const program = new Program(board, { devices: { tft } });
    expect(mock.spiConfigs[0]).not.toHaveProperty("cs");
    expect(await tft.flush()).toEqual(ok(undefined));
    expect(mock.spiWrites.at(-1)?.data).toHaveLength(115_200);
    mock.spiFault = "timeout";
    expect(await tft.init()).toEqual(err("timeout"));
    program.stop();
  });
});

describe("BME280", () => {
  interface Vector {
    /** dig_T1..T3 followed by dig_P1..P9. */
    readonly words: readonly number[];
    /** Registers 0xa1 and 0xe1..0xe7. */
    readonly humidity: readonly number[];
    /** Registers 0xf7..0xfe. */
    readonly samples: readonly number[];
  }

  /** Worked example from the Bosch BMP280 datasheet, whose T/P formulas the BME280 shares. */
  const BOSCH: Vector = {
    words: [27504, 26435, -1000, 36477, -10685, 3024, 2855, 140, -7, 15500, -14600, 6000],
    humidity: [0, 0, 0, 0, 0, 0, 0, 0],
    samples: [0x65, 0x5a, 0xc0, 0x7e, 0xed, 0x00, 0x80, 0x00],
  };

  /** Device calibration and results from the pimoroni/bme280-python test suite. */
  const PIMORONI: Vector = {
    words: [28009, 25654, 50, 39145, -10750, 3024, 5667, -120, -7, 15500, -14600, 6000],
    humidity: [75, 0x78, 0x01, 0, 0x11, 0x2e, 0x03, 30],
    samples: [0x4f, 0xca, 0x00, 0x81, 0x32, 0x70, 0x76, 0x49],
  };

  function attach({ words, humidity, samples }: Vector) {
    const { mock, board, pins } = boot();
    const [h1 = 0, ...h2ToH6] = humidity;
    const registers = mock.i2cRegisters;
    registers[0xd0] = 0x60;
    registers.set(new Uint8Array(Int16Array.from(words).buffer), 0x88);
    registers[0xa1] = h1;
    registers.set(h2ToH6, 0xe1);
    registers.set(samples, 0xf7);
    const sensor = new BME280(board.i2c0, { sda: pins.GP4, scl: pins.GP5 });
    const program = new Program(board, { devices: { sensor } });
    return { mock, program, sensor };
  }

  async function measure(vector: Vector) {
    const { mock, program, sensor } = attach(vector);
    const init = sensor.init();
    await mock.advance(20);
    expect(await init).toEqual(ok(undefined));
    const reading = await sensor.read();
    program.stop();
    if (!reading.ok) {
      throw new Error(reading.error);
    }
    return { mock, reading: reading.value };
  }

  test("matches the Bosch datasheet example", async () => {
    const { mock, reading } = await measure(BOSCH);
    expect(reading.temperatureC).toBeCloseTo(25.08, 2);
    expect(reading.pressurePa).toBeCloseTo(100_653.27, 1);
    expect(mock.i2cWrites).toEqual([
      { address: 0x76, data: [0xf4, 0x00, 0xf2, 0x01, 0xf5, 0x40, 0xf4, 0x27] },
    ]);
  });

  test("matches a reference reading with humidity", async () => {
    const { reading } = await measure(PIMORONI);
    expect(reading.temperatureC).toBeCloseTo(24.7894877676, 4);
    expect(reading.pressurePa).toBeCloseTo(100_661.517564, 1);
    expect(reading.humidityPct).toBeCloseTo(68.66996648709039, 4);
  });

  test("returns errors for a missing init, a wrong chip, and bus faults", async () => {
    const { mock, program, sensor } = attach(BOSCH);
    expect(await sensor.read()).toEqual(err("not_initialized"));
    mock.i2cRegisters[0xd0] = 0x58;
    expect(await sensor.init()).toEqual(err("wrong_chip_id"));
    mock.i2cFault = "nack";
    expect(await sensor.init()).toEqual(err("nack"));
    program.stop();
  });

  test("keeps calibration across a failed reinit and resets it on attach, detach, or mid-init detach", async () => {
    const { mock, program, sensor } = attach(BOSCH);
    const first = sensor.init();
    await mock.advance(20);
    expect(await first).toEqual(ok(undefined));

    const second = sensor.init();
    expect((await sensor.read()).ok).toBe(true);
    await mock.advance(20);
    expect(await second).toEqual(ok(undefined));

    mock.i2cRegisters[0xd0] = 0x58;
    expect(await sensor.init()).toEqual(err("wrong_chip_id"));
    expect((await sensor.read()).ok).toBe(true);
    mock.i2cRegisters[0xd0] = 0x60;

    // Detach alone clears calibration.
    sensor.detachHal();
    expect(await sensor.read()).toEqual(err("not_initialized"));

    // Attach alone (without detach) clears calibration.
    sensor.attachHal(mock.hal);
    const reinit = sensor.init();
    await mock.advance(20);
    expect(await reinit).toEqual(ok(undefined));
    sensor.attachHal(mock.hal);
    expect(await sensor.read()).toEqual(err("not_initialized"));

    // Detach during the 10 ms wait fails init with bus_error and does not mark initialized.
    const duringDetach = sensor.init();
    await mock.advance(5);
    sensor.detachHal();
    await mock.advance(10);
    expect(await duringDetach).toEqual(err("bus_error"));
    expect(await sensor.read()).toEqual(err("not_initialized"));

    // Reattach during the 10 ms wait fails the stale init and leaves the new session uninitialized.
    sensor.attachHal(mock.hal);
    const duringReattach = sensor.init();
    await mock.advance(5);
    sensor.attachHal(boot().mock.hal);
    await mock.advance(10);
    expect(await duringReattach).toEqual(err("bus_error"));
    expect(await sensor.read()).toEqual(err("not_initialized"));
    program.stop();
  });
});

/** The same board without radios, like every wired board. */
function wiredHal({ wifi: _wifi, ble: _ble, httpServer: _httpServer, ...wired }: Hal): Hal {
  return wired;
}

describe("Wifi", () => {
  function attach(options?: WifiOptions) {
    const { mock, board } = boot();
    const program = new Program(board, { devices: { wifi: new Wifi(board.wifi, options) } });
    const { wifi } = program.devices;
    const events: string[] = [];
    program.on(wifi.connected, () => void events.push("connected"));
    program.on(wifi.disconnected, () => void events.push("disconnected"));
    return { mock, program, wifi, events };
  }

  test("joins, reports the link, and leaves", async () => {
    const { mock, program, wifi, events } = attach();
    expect([wifi.isConnected(), wifi.rssi(), wifi.ip()]).toEqual([false, 0, "0.0.0.0"]);

    expect(await wifi.connect("home", "secret")).toEqual(ok({ ip: "192.168.4.2", rssi: -50 }));
    expect([wifi.isConnected(), wifi.rssi(), wifi.ip()]).toEqual([true, -50, "192.168.4.2"]);
    await wifi.disconnect();
    expect(wifi.isConnected()).toBe(false);
    await wifi.connect("open");
    await mock.wifi.setLink(false);

    expect(mock.wifi.joins).toEqual([
      { ssid: "home", password: "secret" },
      { ssid: "open", password: "" },
    ]);
    expect(events).toEqual(["connected", "disconnected", "connected", "disconnected"]);
    program.stop();
    await mock.wifi.setLink(true);
    expect(events).toHaveLength(4);
  });

  test("sends GET and POST requests", async () => {
    const { mock, program, wifi } = attach({ rxBufferSize: 64 });
    mock.wifi.reply = { status: 404, body: "gone", length: 4 };
    expect(await wifi.httpGet("http://api.local/a")).toEqual(ok(mock.wifi.reply));
    await wifi.httpPost("http://api.local/b", "21.5");
    await wifi.httpPost("http://api.local/b", "{}", "application/json");
    const post = { method: "POST", url: "http://api.local/b", maxResponseBytes: 64 } as const;
    expect(mock.wifi.requests).toEqual([
      { method: "GET", url: "http://api.local/a", maxResponseBytes: 64 },
      { ...post, body: "21.5", contentType: "text/plain" },
      { ...post, body: "{}", contentType: "application/json" },
    ]);
    program.stop();
  });

  test("rejects texts that exceed the static buffers", async () => {
    const { mock, program, wifi } = attach({ urlBufferSize: 10, txBufferSize: 3, rxBufferSize: 2 });
    const overflow = err("buffer_overflow" as const);
    expect(await wifi.httpGet("http://a/bc")).toEqual(overflow);
    expect(await wifi.httpPost("http://a/b", "é€")).toEqual(overflow);
    expect(mock.wifi.requests).toEqual([]);
    expect(await wifi.httpPost("http://a/b", "abc")).toEqual(ok(mock.wifi.reply));
    mock.wifi.reply = { status: 200, body: "abc", length: 3 };
    expect(await wifi.httpGet("http://a/b")).toEqual(overflow);
    program.stop();
  });

  test("returns radio errors, also without a radio", async () => {
    const { mock, program, wifi, events } = attach();
    mock.wifi.fault = "auth_failed";
    expect(await wifi.connect("home", "wrong")).toEqual(err("auth_failed"));
    mock.wifi.fault = "dns_failed";
    expect(await wifi.httpGet("http://nowhere")).toEqual(err("dns_failed"));
    expect(events).toEqual([]);
    program.stop();

    wifi.attachHal(wiredHal(mock.hal));
    expect(await wifi.connect("home")).toEqual(err("io_error"));
    expect(await wifi.httpGet("http://a")).toEqual(err("io_error"));
    expect(await wifi.startAp("panio")).toEqual(err("io_error"));
    await wifi.stopAp();
    expect([wifi.isApActive(), wifi.apIp()]).toEqual([false, "0.0.0.0"]);
    await wifi.disconnect();
    expect([wifi.isConnected(), wifi.rssi(), wifi.ip()]).toEqual([false, 0, "0.0.0.0"]);
  });

  test("runs an access point next to the station link", async () => {
    const { mock, program, wifi } = attach();
    expect([wifi.isApActive(), wifi.apIp()]).toEqual([false, "0.0.0.0"]);
    await wifi.connect("home");
    expect(await wifi.startAp("panio", "12345678", { channel: 6 })).toEqual(
      ok({ ssid: "panio", ip: "192.168.4.1", channel: 6 }),
    );
    expect([wifi.isApActive(), wifi.apIp(), wifi.isConnected()]).toEqual([
      true,
      "192.168.4.1",
      true,
    ]);
    await wifi.stopAp();
    expect([wifi.isApActive(), wifi.apIp(), wifi.isConnected()]).toEqual([false, "0.0.0.0", true]);
    await wifi.startAp("open");
    expect(mock.wifi.apStarts).toEqual([
      { ssid: "panio", password: "12345678", channel: 6 },
      { ssid: "open", password: "", channel: 1 },
    ]);
    program.stop();
  });
});

describe("HttpServer", () => {
  function attach(options?: HttpServerOptions) {
    const { mock, board } = boot();
    const server = new HttpServer(board.wifi, options);
    const program = new Program(board, { devices: { server } });
    return { mock, program, server };
  }

  test.each([
    ["port", 0, 65_535],
    ["maxConnections", 1, 8],
    ["rxBufferSize", 256, 65_519],
    ["txBufferSize", 256, 65_525],
  ] as const)("requires %s to be an integer from %i to %i", (field, min, max) => {
    const { board } = boot();
    for (const value of [min - 1, min + 0.5, max + 1, Number.NaN]) {
      expect(() => new HttpServer(board.wifi, { [field]: value })).toThrow(RangeError);
    }
    for (const value of [min, max]) {
      expect(() => new HttpServer(board.wifi, { [field]: value })).not.toThrow();
    }
  });

  test("starts once with its defaults, and stops", async () => {
    const { mock, program, server } = attach();
    expect([server.isRunning(), server.port()]).toEqual([false, 0]);
    expect(await server.start()).toEqual(ok(undefined));
    expect(mock.httpServer.config).toEqual({
      port: 80,
      maxConnections: 4,
      rxBufferSize: 2048,
      txBufferSize: 1024,
    });
    expect([server.isRunning(), server.port()]).toEqual([true, 80]);
    expect(await server.start()).toEqual(err("already_running"));
    await server.stop();
    expect([server.isRunning(), server.port()]).toEqual([false, 0]);
    program.stop();
  });

  test("passes its options on and returns errors, also without a radio", async () => {
    const options = { port: 8080, maxConnections: 2, rxBufferSize: 512, txBufferSize: 256 };
    const { mock, program, server } = attach(options);
    mock.httpServer.fault = "bind_failed";
    expect(await server.start()).toEqual(err("bind_failed"));
    mock.httpServer.fault = undefined;
    await server.start();
    expect(mock.httpServer.config).toEqual(options);
    program.stop();

    server.attachHal(wiredHal(mock.hal));
    expect(await server.start()).toEqual(err("no_wifi"));
    await server.stop();
    expect([server.isRunning(), server.port()]).toEqual([false, 0]);
  });
});

describe("Response", () => {
  test("carries a status, lowercase headers and a body", () => {
    expect({ ...new Response() }).toEqual({ status: 200, headers: {}, body: "" });
    const created = new Response("done", { status: 201, headers: { "X-Id": "7" } });
    expect({ ...created }).toEqual({ status: 201, headers: { "x-id": "7" }, body: "done" });
  });

  test("sets the content type unless the program does", () => {
    const replies = [
      Response.text("hi"),
      Response.html("<p>hi</p>"),
      Response.json({ on: true, level: 3 }, { status: 202 }),
      Response.json("hi", { headers: { "Content-Type": "application/problem+json" } }),
    ];
    expect(replies.map(({ status, headers, body }) => [status, headers, body])).toEqual([
      [200, { "content-type": "text/plain; charset=utf-8" }, "hi"],
      [200, { "content-type": "text/html; charset=utf-8" }, "<p>hi</p>"],
      [202, { "content-type": "application/json" }, `{"on":true,"level":3}`],
      [200, { "content-type": "application/problem+json" }, `"hi"`],
    ]);
  });

  test("the last caller header wins regardless of the default content type", () => {
    const headers = { "Content-Type": "first", "content-type": "last" };
    expect(Response.text("ok", { headers }).headers).toEqual({ "content-type": "last" });
  });

  test("rejects a JSON response whose value serializes to undefined", () => {
    expect(() => Response.json({ toJSON: () => undefined })).toThrow(TypeError);
  });

  test("redirects with 302 by default", () => {
    const replies = [Response.redirect("/login"), Response.redirect("/new", 308)];
    expect(replies.map(({ status, headers }) => [status, headers])).toEqual([
      [302, { location: "/login" }],
      [308, { location: "/new" }],
    ]);
  });

  test("answers an error as text with 500 by default", () => {
    expect(Response.error("broken")).toEqual(Response.text("broken", { status: 500 }));
    expect(Response.error("missing", 404)).toEqual(Response.text("missing", { status: 404 }));
  });

  test("hands the writer of a stream or event source to the program", async () => {
    const sent: unknown[] = [];
    const isOpen = () => true;
    const stream = Response.stream(async (writer) => void (await writer.write("part")));
    const sse = Response.sse(async (writer) => void (await writer.send({ data: "1", id: "a" })));
    if (typeof stream.body === "string" || stream.body.kind !== "stream") throw new Error("body");
    if (typeof sse.body === "string" || sse.body.kind !== "sse") throw new Error("body");
    await stream.body.write({ isOpen, write: async (chunk) => ok(void sent.push(chunk)) });
    await sse.body.write({ isOpen, send: async (event) => ok(void sent.push(event)) });
    expect(sent).toEqual(["part", { data: "1", id: "a" }]);
    expect(sse.headers).toEqual({ "content-type": "text/event-stream" });
  });

  test("route handlers get typed parameters", () => {
    const handler = (_request: Request, { params }: RouteContext<"id">) => Response.text(params.id);
    expectTypeOf(handler).parameter(1).toEqualTypeOf<RouteContext<"id">>();
    expectTypeOf<RouteContext["params"]>().toEqualTypeOf<Readonly<Record<never, string>>>();
  });
});

describe("Ble", () => {
  function attach() {
    const { mock, board } = boot();
    const ble = new Ble(board.ble, {
      name: "panio",
      service: "181a",
      characteristics: {
        led: { uuid: "ff01", type: "bool", write: true },
        uptime: { uuid: "ff02", type: "u32" },
        offset: { uuid: "ff03", type: "i32", write: true, read: false },
        temp: { uuid: "2a6e", type: "f32", notify: true },
        label: { uuid: "ff04", type: "text", service: "180a", write: true, maxLength: 32 },
        note: { uuid: "ff05", type: "text" },
      },
    });
    const program = new Program(board, { devices: { ble } });
    return { mock, program, ble: program.devices.ble };
  }

  test("declares its characteristics to the radio", () => {
    const { mock, program } = attach();
    const base = { serviceUuid: "181a", read: true, write: false, notify: false };
    expect(mock.ble.configs).toEqual([
      {
        name: "panio",
        characteristics: [
          { ...base, id: 0, uuid: "ff01", type: "bool", maxLength: 1, write: true },
          { ...base, id: 1, uuid: "ff02", type: "u32", maxLength: 4 },
          { ...base, id: 2, uuid: "ff03", type: "i32", maxLength: 4, write: true, read: false },
          { ...base, id: 3, uuid: "2a6e", type: "f32", maxLength: 4, notify: true },
          {
            ...base,
            id: 4,
            uuid: "ff04",
            type: "text",
            maxLength: 32,
            write: true,
            serviceUuid: "180a",
          },
          { ...base, id: 5, uuid: "ff05", type: "text", maxLength: 20 },
        ],
      },
    ]);
    program.stop();
  });

  test("advertises and reports the link", async () => {
    const { mock, program, ble } = attach();
    const events: string[] = [];
    program.on(ble.connected, () => void events.push("connected"));
    program.on(ble.disconnected, () => void events.push("disconnected"));
    expect(await ble.startAdvertising()).toEqual(ok(undefined));
    expect(mock.ble.advertising).toBe(true);
    ble.stopAdvertising();
    expect(mock.ble.advertising).toBe(false);

    await mock.ble.setLink(true);
    expect(ble.isConnected()).toBe(true);
    await mock.ble.setLink(false);
    expect(ble.isConnected()).toBe(false);
    program.stop();
    await mock.ble.setLink(true);
    expect(events).toEqual(["connected", "disconnected"]);
  });

  test("stores typed values and notifies only where declared", async () => {
    const { mock, program, ble } = attach();
    const { led, uptime, offset, temp, label } = ble.chars;
    expect([led.get(), uptime.get(), label.get()]).toEqual([false, 0, ""]);

    await mock.ble.setLink(true);
    led.set(true);
    uptime.set(4_000_000_000);
    offset.set(-7);
    temp.set(24.5);
    label.set("desk");
    const on: boolean = led.get();
    const text: string = label.get();
    const numbers: number[] = [uptime.get(), offset.get(), temp.get()];
    expect([on, text, ...numbers]).toEqual([true, "desk", 4_000_000_000, -7, 24.5]);
    expect(mock.ble.notifications).toEqual([{ id: 3, value: 24.5 }]);
    program.stop();

    // @ts-expect-error a bool characteristic takes no number
    const setLed = (): void => led.set(1);
    // @ts-expect-error unknown characteristic
    expect(ble.chars.missing).toBeUndefined();
    expect(setLed).not.toThrow();
  });

  test("delivers writes by the central to that characteristic only", async () => {
    const { mock, program, ble } = attach();
    const { led, offset, label } = ble.chars;
    const seen: [boolean, boolean][] = [];
    const offsets: number[] = [];
    const labels: string[] = [];
    program.on(led.write, (on) => void seen.push([on, led.get()]));
    program.on(offset.write, (value) => void offsets.push(value));
    program.on(label.write, (value) => void labels.push(value));
    await mock.ble.write(0, true);
    await mock.ble.write(0, false);
    await mock.ble.write(2, -40);
    await mock.ble.write(4, "shelf");
    expect(seen).toEqual([
      [true, true],
      [false, false],
    ]);
    expect([offsets, labels]).toEqual([[-40], ["shelf"]]);
    program.stop();
    await mock.ble.write(0, true);
    expect(seen).toHaveLength(2);
  });

  test("returns radio errors, also without a radio", async () => {
    const { mock, program, ble } = attach();
    mock.ble.fault = "invalid_uuid";
    expect(await ble.startAdvertising()).toEqual(err("invalid_uuid"));
    program.stop();

    ble.attachHal(wiredHal(mock.hal));
    expect(await ble.startAdvertising()).toEqual(err("init_failed"));
    ble.stopAdvertising();
    ble.chars.temp.set(1);
    expect([ble.isConnected(), ble.chars.temp.get()]).toEqual([false, 0]);
  });
});

test("the radio devices take only their own radio", () => {
  const { board } = boot();
  const gatt = { name: "panio", service: "181a", characteristics: {} };
  // @ts-expect-error a BLE radio is not a Wi-Fi radio
  expect(new Wifi(board.ble)).toBeInstanceOf(Wifi);
  // @ts-expect-error a Wi-Fi radio is not a BLE radio
  expect(new Ble(board.wifi, gatt)).toBeInstanceOf(Ble);
});

test("drivers reject pins without the required capability", () => {
  const { board, pins } = boot();
  const size = { width: 128, height: 64 } as const;
  const spi = { sck: pins.GP2, mosi: pins.GP3, dc: pins.GP6 };
  const rejected = [
    // @ts-expect-error GP15 has no i2c_sda capability
    new SSD1306(board.i2c0, { sda: pins.GP15, scl: pins.GP5, ...size }),
    // @ts-expect-error GP15 has no i2c_scl capability
    new BME280(board.i2c0, { sda: pins.GP4, scl: pins.GP15 }),
    // @ts-expect-error GP15 has no spi_sck capability
    new ST7789(board.spi0, { ...spi, sck: pins.GP15, ...size }),
    // @ts-expect-error GP15 has no spi_cs capability
    new ST7789(board.spi0, { ...spi, cs: pins.GP15, ...size }),
    // @ts-expect-error an SPI bus is not an I2C bus
    new SSD1306(board.spi0, { sda: pins.GP4, scl: pins.GP5, ...size }),
    // @ts-expect-error GP15 has no neopixel capability
    new NeoPixel(pins.GP15, 8),
  ];
  expect(rejected).toHaveLength(6);
});

test("custom devices attach without a detach hook", () => {
  const { mock, board, pins } = boot();
  class Relay {
    readonly #pin: Pin<number, "gpio"> = pins.GP6;
    attachHal(hal: Hal): void {
      hal.gpio.write(this.#pin, true);
    }
  }
  const program = new Program(board, { devices: { relay: new Relay(), label: "pump" } });
  expect(mock.level(pins.GP6)).toBe(true);
  program.stop();
  expect(program.devices.label).toBe("pump");
});
