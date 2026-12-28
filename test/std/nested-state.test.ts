import { afterEach, expect, expectTypeOf, test } from "bun:test";

import { createSimBoard } from "@0xp/panio/hal-sim";
import { Camera, SdCard } from "@0xp/panio/std";
import { Program } from "@0xp/panio/std/core";

import { MockHal, createBoard } from "./mock-hal.ts";

const running: { stop: () => void }[] = [];

function boot() {
  const mock = new MockHal();
  const program = new Program(createBoard(mock.hal, 1), {
    state: {
      count: 0,
      led: { isOn: false, blink: { count: 0 } },
      xs: [1, 2],
      log: { xs: [3, 4] },
      rows: [[1, 2]],
      frame: new Uint8Array(2),
      words: new Uint16Array(3),
      other: new Date(0),
    },
  });
  running.push(program);
  const seen: string[] = [];
  /** What the program reports after `change` before the clock moves on. */
  const after = async (change: () => void): Promise<string[]> => {
    change();
    await mock.advance(0);
    return seen.splice(0);
  };
  return { mock, program, state: program.state, seen, after };
}

afterEach(() => {
  for (const program of running.splice(0)) {
    program.stop();
  }
});

test("a nested write wakes `when` in the same cycle, with all writes of that cycle", async () => {
  const { program, state, seen, after } = boot();
  const { blink } = state.led;
  program.when(
    () => state.led.isOn,
    () => {
      seen.push(`on ${blink.count}`);
    },
  );
  await after(() => undefined);
  const write = () => {
    state.led.isOn = true;
    state.led.blink.count += 2;
  };
  expect(await after(write)).toEqual(["on 2"]);
  expect(await after(() => (state.led.isOn = true))).toEqual([]);
  const flash = () => {
    state.led.isOn = false;
    state.led.isOn = true;
  };
  expect(await after(flash)).toEqual([]);
});

test("a write two levels down wakes `until`", async () => {
  const { mock, program, state, seen, after } = boot();
  program.spawn(async () => {
    await program.until(() => state.led.blink.count === 3);
    seen.push("three");
  });
  await mock.advance(5);
  expect(await after(() => (state.led.blink.count = 3))).toEqual(["three"]);
});

test("watchers of flat fields ignore nested ones with the same name", async () => {
  const { program, state, seen, after } = boot();
  program.watch("count", (count, prev) => {
    seen.push(`count ${prev}->${count}`);
  });
  program.watch("xs", (xs) => {
    seen.push(`xs ${xs.join()}`);
  });
  const nested = () => {
    state.led.blink.count = 7;
    state.log.xs[0] = 9;
  };
  expect(await after(nested)).toEqual([]);
  const flat = () => {
    state.count = 1;
    state.xs[0] = 8;
  };
  expect(await after(flat)).toEqual(["count 0->1", "xs 8,2"]);
});

test("a nested array wakes conditions, and is the same one in a flat field", async () => {
  const { program, state, seen, after } = boot();
  const { xs } = state.log;
  program.when(
    () => xs.length === 3,
    () => {
      seen.push("three");
    },
  );
  program.watch("xs", (values) => {
    seen.push(`xs ${values.join()}`);
  });
  await after(() => undefined);
  expect(await after(() => xs.push(5))).toEqual(["three"]);
  expect(await after(() => (state.xs = xs))).toEqual(["xs 3,4,5"]);
  expect(state.xs).toBe(state.log.xs);
  expect(await after(() => (state.log.xs[0] = 1))).toEqual(["xs 1,4,5"]);
});

test("a group is the same object on each read, and other objects are left alone", () => {
  const { state } = boot();
  expect(state.led).toBe(state.led);
  expect(state.led.blink).toBe(state.led.blink);
  expect(state.other).toBeInstanceOf(Date);
  expect(state.other.getTime()).toBe(0);
});

function createCamera(
  pin: (name: string) => ReturnType<ReturnType<typeof createSimBoard>["sim"]["pin"]>,
): Camera {
  const camPin = (name: string) => pin(`CAM_${name}`);
  return new Camera({
    width: 160,
    height: 120,
    usePsram: true,
    xclk: camPin("XCLK"),
    siod: camPin("SIOD"),
    sioc: camPin("SIOC"),
    vsync: camPin("VSYNC"),
    href: camPin("HREF"),
    pclk: camPin("PCLK"),
    data: [
      ...([camPin("Y2"), camPin("Y3"), camPin("Y4"), camPin("Y5")] as const),
      ...([camPin("Y6"), camPin("Y7"), camPin("Y8"), camPin("Y9")] as const),
    ],
  });
}

test("typed arrays in state fire `watch` with one argument and wake conditions", async () => {
  const { program, state, seen, after } = boot();
  program.watch("frame", (...args) => {
    expect(args).toHaveLength(1);
    seen.push(`frame ${[...args[0]].join()}`);
  });
  program.watch("words", (words) => {
    expectTypeOf(words).toEqualTypeOf<Uint16Array<ArrayBuffer>>();
    seen.push(`words ${[...words].join()}`);
  });
  program.when(
    () => state.frame[1] === 5,
    () => {
      seen.push("met");
    },
  );
  // @ts-expect-error a typed array is the same before and after a change
  program.watch("frame", (frame: Uint8Array, prev: Uint8Array) => void [frame, prev]);
  await after(() => undefined);
  expect(await after(() => (state.frame[1] = 5))).toEqual(["frame 0,5", "met"]);
  expect(await after(() => (state.frame[9] = 1))).toEqual([]);
  expect(await after(() => state.frame.set([]))).toEqual([]);
  expect(await after(() => state.frame.fill(3, 1, 1))).toEqual([]);
  expect(await after(() => state.frame.set([7, 8]))).toEqual(["frame 7,8"]);
  expect(await after(() => state.words.fill(4))).toEqual(["words 4,4,4"]);
  expect(await after(() => state.words.reverse())).toEqual(["words 4,4,4"]);
  expect(await after(() => state.words.sort())).toEqual(["words 4,4,4"]);
});

test("typed arrays in state work as Camera and SD buffers and fire `watch`", async () => {
  const { board, sim } = createSimBoard("esp32-s3-n16r8");
  const cam = createCamera((name) => sim.pin(name));
  const sd = new SdCard({ cmd: sim.pin("GPIO38"), clk: sim.pin("GPIO39"), d0: sim.pin("GPIO40") });
  const hw = new Program(board, {
    state: { frame: new Uint8Array(4), file: new Uint8Array(4) },
    devices: { cam, sd },
  });
  running.push(hw);
  const events: string[] = [];
  hw.watch("frame", (buf) => void events.push(`cam:${[...buf].join()}`));
  hw.watch("file", (buf) => void events.push(`sd:${[...buf].join()}`));
  cam.init();
  sim.camera.setNextFrame(Uint8Array.of(1, 2, 3), 3, 1);
  await cam.capture(hw.state.frame);
  await sd.mount();
  await sd.write("a.bin", hw.state.frame);
  await sd.read("a.bin", hw.state.file);
  await sim.advance(0);
  expect(events).toEqual(["cam:1,2,3,0", "sd:1,2,3,0"]);
  await sim.dispose();
});

test("a nested array wakes conditions at once without firing `watch` of the outer array", async () => {
  const { program, state, seen, after } = boot();
  program.watch("rows", (rows) => {
    seen.push(`rows:${rows.length}`);
  });
  program.watch("xs", (xs) => {
    seen.push(`xs:${xs.join()}`);
  });
  program.when(
    () => state.rows[0]!.length === 3,
    () => {
      seen.push("len3");
    },
  );
  program.spawn(async () => {
    await program.until(() => state.rows[0]!.includes(9));
    seen.push("has9");
  });
  await after(() => undefined);
  expect(await after(() => state.rows[0]!.push(9))).toEqual(["len3", "has9"]);
  expect(await after(() => state.rows.push([4]))).toEqual(["rows:2"]);
  expect(await after(() => (state.xs = state.rows[0]!))).toEqual(["xs:1,2,9"]);
  expect(await after(() => state.rows[0]!.push(10))).toEqual(["xs:1,2,9,10"]);
});
