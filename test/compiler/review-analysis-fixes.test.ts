import { describe, expect, test } from "bun:test";

import { doctor } from "#builder";

import { compile, compiledC, execute } from "./c11.ts";

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;

const PRELUDE = `import { board } from "@0xp/panio/board";
import type { u32 } from "@0xp/panio/hal";
import { Ble, Channel, Program, Pulse, SSD1306, Uart, Wifi, log, ms, now, sec, sleep } from "@0xp/panio/std";
`;

function codesOf(diagnostics: readonly { readonly code: string }[]): readonly string[] {
  return diagnostics.map(({ code }) => code);
}

describe("review analysis fixes", () => {
  test("1. comma in for-condition counts all rounds plus final failed test", async () => {
    const source = `${PRELUDE}
const program = new Program(board, { state: { xs: [] as number[] }, devices: {} });
program.spawn(async () => {
  for (let i = 0; (program.state.xs.push(i), i < 3); i++) {}
  log(\`\${program.state.xs.length}:\${program.state.xs.join(",")}\`);
});`;
    const out = await execute({
      board: "pico",
      source,
      harness: "test/compiler/arrays.c",
    });
    expect(out).toBe("4:0,1,2,3");

    const overflow = `${PRELUDE}
const program = new Program(board, { state: { xs: [] as number[] }, devices: {} });
program.spawn(async () => {
  for (let i = 0; (program.state.xs.push(i), i < 32767); i++) {}
});`;
    const checked = await compile({ board: "pico", source: overflow });
    expect(codesOf(checked.diagnostics)).toContain("LIMIT_EXCEEDED");
  });

  test("2. destructuring defaults are analyzed conditionally for lengths and iteration conflicts", async () => {
    const callbackPush = `${PRELUDE}
const program = new Program(board, { state: {}, devices: {} });
program.spawn(async () => {
  const b: number[] = [];
  const items: { x?: number }[] = [{}];
  items.findLast(({ x = b.push(1) }) => x > 0);
  log(\`\${b.length}:\${b[0] ?? 0}\`);
});`;
    const out = await execute({
      board: "pico",
      source: callbackPush,
      harness: "test/compiler/arrays.c",
    });
    expect(out).toBe("1:1");

    const callbackMutatesSelf = `${PRELUDE}
const program = new Program(board, { state: {}, devices: {} });
program.spawn(async () => {
  const a: { x?: number }[] = [{}];
  a.findLast(({ x = a.push({ x: 1 }) }) => x > 0);
});`;
    expect(
      codesOf((await compile({ board: "pico", source: callbackMutatesSelf })).diagnostics),
    ).toContain("ARRAY_ITERATION");

    const forOfMutatesSelf = `${PRELUDE}
const program = new Program(board, { state: {}, devices: {} });
program.spawn(async () => {
  const items: { n?: number }[] = [{}];
  for (const { n = items.push({ n: 1 }) } of items) {
    log(\`\${n}\`);
  }
});`;
    expect(
      codesOf((await compile({ board: "pico", source: forOfMutatesSelf })).diagnostics),
    ).toContain("ARRAY_ITERATION");

    const repeatedUnbounded = `${PRELUDE}
const program = new Program(board, { state: { xs: [] as number[] }, devices: {} });
function f({ x = program.state.xs.push(2) }: { x?: number }): number {
  return x;
}
program.every(sec(1), () => {
  log(\`\${f({})}\`);
});`;
    expect(
      codesOf((await compile({ board: "pico", source: repeatedUnbounded })).diagnostics),
    ).toContain("ARRAY_UNBOUNDED");

    const conditionalPop = `${PRELUDE}
const program = new Program(board, { state: {}, devices: {} });
program.spawn(async () => {
  const xs = [1, 2];
  const o: { x?: number } = { x: 4 };
  const { x = xs.pop() ?? 0 } = o;
  xs.push(3);
  log(\`\${x}:\${xs.length}:\${xs.join(",")}\`);
});`;
    const popOut = await execute({
      board: "pico",
      source: conditionalPop,
      harness: "test/compiler/arrays.c",
    });
    expect(popOut).toBe("4:3:1,2,3");
  });

  test("3. explicit undefined, void, and comma-undefined trigger default param analysis", async () => {
    for (const arg of ["undefined", "void 0", '(log("x"), undefined)']) {
      const borrowed = `${PRELUDE}
const program = new Program(board, {
  state: { last: "" },
  devices: { uart: new Uart(board.uart0, { tx: board.pins.GP0, rx: board.pins.GP1, baud: 115200 }) },
});
async function save(s = await program.devices.uart.readLine()): Promise<void> {
  program.state.last = s;
}
program.spawn(async () => {
  await save(${arg});
});`;
      expect(codesOf((await compile({ board: "pico", source: borrowed })).diagnostics)).toContain(
        "BORROWED_TEXT",
      );
    }

    const lengths = `${PRELUDE}
const program = new Program(board, {
  state: { xs: [] as number[] },
  devices: {},
});
function f(x = program.state.xs.push(1)): number {
  return x;
}
program.spawn(async () => {
  f(undefined);
  f(void 0);
  log(\`\${program.state.xs.length}:\${program.state.xs.join(",")}\`);
});`;
    const out = await execute({
      board: "pico",
      source: lengths,
      harness: "test/compiler/arrays.c",
    });
    expect(out).toBe("2:1,1");

    const impureVoidUnbounded = `${PRELUDE}
const program = new Program(board, {
  state: { xs: [] as number[], ys: [] as number[] },
  devices: {},
});
function f(x = program.state.xs.push(1)): number {
  return x;
}
program.every(sec(1), () => {
  f(void program.state.ys.push(9));
});`;
    const impureDiags = (await compile({ board: "pico", source: impureVoidUnbounded })).diagnostics
      .filter(({ code }) => code === "ARRAY_UNBOUNDED")
      .map(({ message }) => message);
    expect(impureDiags.some((m) => m.includes("xs"))).toBe(true);
    expect(impureDiags.some((m) => m.includes("ys"))).toBe(true);
  });

  test("4. destructuring defaults and explicit undefined args check ARRAY_REPLACED and BORROWED_TEXT", async () => {
    const staleArray = `${PRELUDE}
const program = new Program(board, { state: { xs: [1, 2] }, devices: {} });
program.spawn(async () => {
  const old = program.state.xs;
  program.state.xs = [9];
  const o: { x?: number } = {};
  const { x = old[0]! } = o;
  log(\`\${x}\`);
});`;
    expect(codesOf((await compile({ board: "pico", source: staleArray })).diagnostics)).toContain(
      "ARRAY_REPLACED",
    );

    const staleUart = `${PRELUDE}
const program = new Program(board, {
  state: {},
  devices: { uart: new Uart(board.uart0, { tx: board.pins.GP0, rx: board.pins.GP1, baud: 115200 }) },
});
program.spawn(async () => {
  const line = await program.devices.uart.readLine();
  await program.devices.uart.readLine();
  const o: { x?: string } = {};
  const { x = line } = o;
  log(x);
});`;
    expect(codesOf((await compile({ board: "pico", source: staleUart })).diagnostics)).toContain(
      "BORROWED_TEXT",
    );

    const forOfStale = `${PRELUDE}
const program = new Program(board, { state: { xs: [1, 2] }, devices: {} });
program.spawn(async () => {
  const old = program.state.xs;
  program.state.xs = [9];
  const items: { x?: number }[] = [{}];
  for (const { x = old[0]! } of items) {
    log(\`\${x}\`);
  }
});`;
    expect(codesOf((await compile({ board: "pico", source: forOfStale })).diagnostics)).toContain(
      "ARRAY_REPLACED",
    );

    const calleeDestruct = `${PRELUDE}
const program = new Program(board, { state: { xs: [1, 2] }, devices: {} });
function replaceInDefault({ x = (program.state.xs = [9], 1) }: { x?: number }): number {
  return x;
}
program.spawn(async () => {
  const old = program.state.xs;
  replaceInDefault({});
  log(\`\${old[0]!}\`);
});`;
    expect(
      codesOf((await compile({ board: "pico", source: calleeDestruct })).diagnostics),
    ).toContain("ARRAY_REPLACED");

    const explicitUndefReplace = `${PRELUDE}
const program = new Program(board, {
  state: {},
  devices: { uart: new Uart(board.uart0, { tx: board.pins.GP0, rx: board.pins.GP1, baud: 115200 }) },
});
async function readMore(x = await program.devices.uart.readLine()): Promise<void> {
  log(x);
}
program.spawn(async () => {
  const line = await program.devices.uart.readLine();
  await readMore(void 0);
  log(line);
});`;
    expect(
      codesOf((await compile({ board: "pico", source: explicitUndefReplace })).diagnostics),
    ).toContain("BORROWED_TEXT");
  });

  test("5. bracket method calls and numeric computed BLE keys check BORROWED_TEXT and PIN_CAPABILITY", async () => {
    const bracketUart = `${PRELUDE}
const program = new Program(board, {
  state: { last: "" },
  devices: { uart: new Uart(board.uart0, { tx: board.pins.GP0, rx: board.pins.GP1, baud: 115200 }) },
});
program.spawn(async () => {
  program.state.last = await program.devices.uart["readLine"]();
});`;
    expect(codesOf((await compile({ board: "pico", source: bracketUart })).diagnostics)).toContain(
      "BORROWED_TEXT",
    );

    const bracketWifi = `${PRELUDE}
const program = new Program(board, {
  state: { addr: "" },
  devices: { wifi: new Wifi(board.wifi) },
});
program.spawn(async () => {
  const joined = await program.devices.wifi.connect("net");
  if (joined.ok) {
    program.state.addr = program.devices.wifi["ip"]();
  }
});`;
    expect(codesOf((await compile({ board: "picow", source: bracketWifi })).diagnostics)).toContain(
      "BORROWED_TEXT",
    );

    const bracketChannel = `${PRELUDE}
const program = new Program(board, {
  state: {},
  devices: {
    uart: new Uart(board.uart0, { tx: board.pins.GP0, rx: board.pins.GP1, baud: 115200 }),
    ch: new Channel<string>(4),
  },
});
program.spawn(async () => {
  const line = await program.devices.uart.readLine();
  program.devices.ch["trySend"](line);
});`;
    expect(
      codesOf((await compile({ board: "pico", source: bracketChannel })).diagnostics),
    ).toContain("BORROWED_TEXT");

    const bracketPulse = `${PRELUDE}
const program = new Program(board, {
  state: {},
  devices: { pulse: new Pulse(board.pins.GPIO34) },
});
program.spawn(async () => {
  const data = new Uint16Array([100, 200]);
  await program.devices.pulse["tx"](data);
});`;
    expect(
      codesOf((await compile({ board: "esp32", source: bracketPulse })).diagnostics),
    ).toContain("PIN_CAPABILITY");

    const numericBle = `${PRELUDE}
const program = new Program(board, {
  state: { label: "" },
  devices: {
    ble: new Ble(board.ble, {
      name: "demo",
      service: "181a",
      characteristics: { [0]: { uuid: "ff01", type: "text", read: true } },
    }),
  },
});
program.spawn(async () => {
  const _ready = await program.devices.ble.startAdvertising();
  program.state.label = program.devices.ble.chars[0].get();
});`;
    expect(codesOf((await compile({ board: "picow", source: numericBle })).diagnostics)).toContain(
      "BORROWED_TEXT",
    );
  });

  test("6. read-only TypedArray tables stay in PROGMEM on AVR across read methods, destructuring, and Array.isArray", async () => {
    const entries = Array.from({ length: 400 }, (_, i) => i % 7).join(", ");
    const source = `${PRELUDE}
const T = new Uint32Array([${entries}]);
const S = new Uint32Array([10, 20, 30]);
const program = new Program(board, { state: {}, devices: {} });
program.spawn(async () => {
  const { byteLength, length } = T;
  const idx = T.lastIndexOf(1);
  const found = T.findLast((v) => v === 6) ?? 0;
  const sum = T.reduceRight((acc: u32, v) => acc + v, 0 as u32);
  const isArr = Array.isArray(T);
  const at0 = T.at(0) ?? 0;
  const has3 = T.includes(3);
  const firstIdx = T.indexOf(2);
  const some5 = T.some((v) => v === 5);
  const everySmall = T.every((v) => v < 10);
  const fIdx = T.findIndex((v) => v === 4);
  const flIdx = T.findLastIndex((v) => v === 4);
  const foundFirst = T.find((v) => v === 3) ?? 0;
  const sumFwd = T.reduce((acc: u32, v) => acc + v, 0 as u32);
  let eachTotal: u32 = 0;
  T.forEach((v) => { eachTotal += v; });
  const head = T.slice(0, 2);
  const mapped = S.map((v) => v + 1);
  const filtered = S.filter((v) => v > 15);
  log(\`\${byteLength},\${length},\${idx},\${found},\${sum},\${isArr},\${at0},\${has3},\${firstIdx},\${some5},\${everySmall},\${fIdx},\${flIdx},\${foundFirst},\${sumFwd},\${eachTotal},\${head.length},\${mapped.length},\${filtered.length},\${S.join(",")}\`);
});`;
    const checked = await compile({ board: "arduino-nano", source });
    expect(checked.diagnostics).toEqual([]);
    const c = checked.output?.source ?? "";
    expect(c).toContain("PANIO_PROGMEM");
    expect(c).toContain("PANIO_READ_FLASH");
    expect(c).toContain("panio_read_uint32_t");
    const decls = [...c.matchAll(/static const uint32_t (\w+)\[(\d+)\] PANIO_PROGMEM/gu)];
    const sizes = decls.map(([, , size]) => Number(size)).toSorted((a, b) => a - b);
    expect(sizes).toEqual([3, 400]);
    for (const [, name, size] of decls) {
      const bare = c.match(new RegExp(`(?<!&)\\b${name}\\[[^\\]]+\\]`, "gu"));
      expect(bare).toEqual([`${name}[${size}]`]);
    }

    if (avr !== undefined) {
      await compiledC({ board: "arduino-nano", source }, avr);
    }
  });

  test("7. void does not suppress IGNORED_RESULT", async () => {
    const source = `${PRELUDE}
const program = new Program(board, {
  state: {},
  devices: {
    oled: new SSD1306(board.i2c0, { sda: board.pins.GP4, scl: board.pins.GP5, width: 128, height: 64 }),
  },
});
program.spawn(async () => {
  void await program.devices.oled.init();
  await program.devices.oled.flush();
});`;
    expect(codesOf((await compile({ board: "pico", source })).diagnostics)).toContain(
      "IGNORED_RESULT",
    );
  });

  test("8. BLOCKING_LOOP detects pure globals, parenthesized string receivers, loop-local destructuring, and labeled inner blocks", async () => {
    const cases = [
      `while (Boolean(program.state.flag)) {}`,
      `while (!isNaN(Number(program.state.count))) {}`,
      `while ((program.state.s).startsWith("a")) {}`,
      `while (true) { const { done } = program.state; if (done) break; }`,
      `while (true) { blk: { if (program.state.go) break blk; break; } }`,
    ];
    for (const loop of cases) {
      const source = `${PRELUDE}
const program = new Program(board, {
  state: { flag: true, count: 1, s: "abc", done: false, go: true },
  devices: {},
});
program.spawn(async () => { ${loop} });`;
      expect(codesOf((await compile({ board: "pico", source })).diagnostics)).toContain(
        "BLOCKING_LOOP",
      );
    }

    const mutating = `${PRELUDE}
const program = new Program(board, { state: { done: false }, devices: {} });
program.spawn(async () => {
  while (true) {
    const { done } = program.state;
    program.state.done = true;
    if (done) break;
  }
});`;
    expect(codesOf((await compile({ board: "pico", source: mutating })).diagnostics)).not.toContain(
      "BLOCKING_LOOP",
    );
  });

  test("9. CLOCK_WRAP detects Number(now()), destructuring defaults, and comma-wrapped subtraction", async () => {
    const cases = [
      `const t = Number(now()); if (now() - t > 100) log("late");`,
      `const box: { t?: u32 } = {}; const { t = now() } = box; if (now() - t > 100) log("late");`,
      `const t = now(); if ((log("x"), now() - t) > 100) log("late");`,
    ];
    for (const body of cases) {
      const source = `${PRELUDE}
const program = new Program(board, { state: {}, devices: {} });
program.spawn(async () => { ${body} });`;
      expect(codesOf((await compile({ board: "pico", source })).diagnostics)).toContain(
        "CLOCK_WRAP",
      );
    }
  });
});
