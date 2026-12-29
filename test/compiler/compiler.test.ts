import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { API, ModuleKind, ModuleResolutionKind, ScriptTarget } from "typescript/async";
import { createFileSystemLayer } from "typescript/fs";

import { type BoardId, getBoard } from "#boards";
import { type CompileResult, checkProject, compileProject, generateBoardDts } from "#compiler";

import { MockHal, createBoard } from "../std/mock-hal.ts";

const ROOT = join(import.meta.dir, "../..");
const PROJECT = join(ROOT, "test/compiler/virtual");

/* ---- .panio/board.d.ts ---- */

async function typecheck(board: BoardId, source: string): Promise<string[]> {
  const main = join(PROJECT, "main.ts");
  const boardDts = join(PROJECT, ".panio/board.d.ts");
  const api = new API();
  try {
    const snapshot = await api.createSnapshot({
      fileSystem: createFileSystemLayer([
        [main, source],
        [boardDts, generateBoardDts(getBoard(board))],
      ]),
      createPrograms: [
        {
          rootFiles: [main, boardDts],
          compilerOptions: {
            lib: ["lib.esnext.d.ts"],
            target: ScriptTarget.ESNext,
            module: ModuleKind.Preserve,
            moduleResolution: ModuleResolutionKind.Bundler,
            allowImportingTsExtensions: true,
            types: [],
            noEmit: true,
            strict: true,
          },
        },
      ],
    });
    try {
      const [program] = snapshot.operation.createdPrograms;
      const diagnostics = await program.getSemanticDiagnostics([main, boardDts]);
      const lines = source.split("\n");
      return diagnostics.map(({ startPosition }) => lines[startPosition?.line ?? 0]?.trim() ?? "");
    } finally {
      await snapshot.dispose();
    }
  } finally {
    await api.close();
  }
}

describe("generateBoardDts", () => {
  const dualCoreApp = `
    import { board } from "@0xp/panio/board";
    import { Led, Program } from "@0xp/panio/std";
    const program = new Program(board, { devices: { led: new Led(board.pins.LED) } });
    program.spawn1(async () => program.devices.led.on());
  `;
  const spawn1 = "program.spawn1(async () => program.devices.led.on());";

  test.each<[BoardId, string[]]>([
    ["pico", []],
    ["esp32-s3", []],
    ["arduino-nano", [spawn1]],
    ["esp32-c3", [spawn1]],
  ])("gates spawn1 by core count: %s", async (board, errors) => {
    expect(await typecheck(board, dualCoreApp)).toEqual(errors);
  });

  const radioApp = `
    import { board } from "@0xp/panio/board";
    import type { BleRef, WifiRef } from "@0xp/panio/hal";
    const wifi: WifiRef = board.wifi;
    const ble: BleRef = board.ble;
  `;
  const radioLines = ["const wifi: WifiRef = board.wifi;", "const ble: BleRef = board.ble;"];

  test.each<[BoardId, string[]]>([
    ["esp32-c3", []],
    ["esp32-s3", []],
    ["picow", []],
    ["pico2w", []],
    ["pico", radioLines],
    ["pico2", radioLines],
    ["arduino-nano", radioLines],
  ])("gates the radios by board: %s", async (board, errors) => {
    expect(await typecheck(board, radioApp)).toEqual(errors);
  });

  test("types pins, aliases, buses and the board id", async () => {
    const source = `
      import { board } from "@0xp/panio/board";
      import type { Pin } from "@0xp/panio/hal";
      const analog: Pin<number, "adc"> = board.pins.GP26;
      const digital: Pin<number, "adc"> = board.pins.GP15;
      const led: Pin<25, "gpio"> = board.pins.LED;
      const id: "pico" = board.id;
      const second: 1 = board.i2c1.id;
      const missing = board.i2c2;
      const cores: 1 = board.cores;
    `;
    expect(await typecheck("pico", source)).toEqual([
      'const digital: Pin<number, "adc"> = board.pins.GP15;',
      "const missing = board.i2c2;",
      "const cores: 1 = board.cores;",
    ]);
  });
});

test("tells in the docs of a pin what its pad cannot do", () => {
  const docs = generateBoardDts(getBoard("m5stickc-plus2")).split("\n");
  const docOf = (name: string) =>
    docs[docs.findIndex((line) => line.includes(` ${name}: Pin<`)) - 1]?.trim();
  expect(docOf("GPIO36")).toEndWith(" · input-only, no internal pull */");
  expect(docOf("BTN_A")).toEndWith(" · input-only, no internal pull */");
  expect(docOf("GPIO4")).toEndWith(" · reserved for battery power hold */");
  expect(docOf("POWER_HOLD")).toEndWith(" · reserved for battery power hold */");
  expect(docOf("GPIO32")).not.toMatch(/input-only|pull|reserved/u);
});

/* ---- Compiling ---- */

type Files = Readonly<Record<string, string>>;

const PRELUDE = `import { board } from "@0xp/panio/board";
import { BME280, Ble, Button, Channel, Led, NeoPixel, Program, SSD1306, ST7789, Wifi, err, isErr, isOk, log, ms, ok, rgb565, sec, sleep, type Result } from "@0xp/panio/std";
import { ADS1115, AnalogInput, Buzzer, DS3231, DigitalIn, DigitalOut, HX711, INA219, IP2363, IP2368, MPU6050, Motor, PCA9685, RotaryEncoder, Servo, Uart, Ultrasonic, XPT2046, hz } from "@0xp/panio/std";
import { asI16, asU8, type f32, type i32, type u8, type u16, type u32 } from "@0xp/panio/hal";
`;

/** A `new Ble(...)` with the given entries of `characteristics`. */
function bleDevice(characteristics: string, name = "panio", service = "181a"): string {
  return `new Ble(board.ble, { name: "${name}", service: "${service}", characteristics: { ${characteristics} } })`;
}

async function compile(board: BoardId, files: Files, heapBytes?: number): Promise<CompileResult> {
  return compileProject({
    board: getBoard(board),
    entry: "main.ts",
    projectRoot: PROJECT,
    virtualFiles: files,
    ...(heapBytes !== undefined && { heapBytes }),
  });
}

describe("Static Panio TS", () => {
  interface Rejection {
    readonly name: string;
    readonly code: string;
    readonly board?: BoardId;
    readonly heapBytes?: number;
    /** The line that ends with \`//!\` is the one to be reported. */
    readonly source: string;
  }

  const i2c = "sda: board.pins.GP4, scl: board.pins.GP5";
  const ESP32_I2C = "sda: board.pins.GPIO21, scl: board.pins.GPIO22";
  const oled = `new SSD1306(board.i2c0, { ${i2c}, width: 128, height: 64 })`;

  const servos = (count: number): string =>
    Array.from({ length: count }, (_, id) => `s${id}: new Servo(board.pins.GPIO${id})`).join(", ");
  const encoders = (count: number): string =>
    Array.from({ length: count }, (_, id) => {
      const [a, b] = [2 * id, 2 * id + 1];
      return `knob${id}: new RotaryEncoder(board.pins.GP${a}, board.pins.GP${b})`;
    }).join(", ");
  const EIGHT_EDGES = `
    a: new RotaryEncoder(board.pins.D2, board.pins.D3),
    b: new RotaryEncoder(board.pins.D4, board.pins.D5),
    c: new RotaryEncoder(board.pins.D6, board.pins.D7),
    d: new Ultrasonic(board.pins.D8, board.pins.D9),
    e: new Ultrasonic(board.pins.D10, board.pins.D11)`.replaceAll("\n", "");

  const led = `led: { uuid: "ff01", type: "bool" }`;
  const seventeen = Array.from({ length: 17 }, (_, id) => `c${id}: { uuid: "ff01", type: "u32" }`);
  const texts = [244, 244, 244, 244, 49].map(
    (maxLength, id) => `t${id}: { uuid: "ff01", type: "text", maxLength: ${maxLength} }`,
  );
  const writable = seventeen.slice(1).map((entry) => entry.replace("}", ", write: true }"));

  /** A field that is replaced on every tick, and a helper that replaces it too. */
  const REPLACED_STATE = `const p = new Program(board, { state: { xs: [1, 2] } });
      const one = [1];
      function bump(): number { p.state.xs = [3, 4, 5]; return 0; }
      async function later(): Promise<number> { await sleep(ms(1)); return 0; }
      function both(all: readonly number[], n: number): number { return all.length + n; }
      function get(): number[] { return p.state.xs; }
      p.every(ms(10), () => { bump(); });\n`;

  /** Every way to hold the array of a state field while it is replaced. */
  const HOLDS: Readonly<Record<string, string>> = {
    "in a variable": `p.every(ms(5), () => {
        const xs = p.state.xs;
        p.state.xs = [9];
        log(\`\${xs[0]!}\`); //!
      });`,
    "in a destructured variable": `p.every(ms(5), () => {
        const { xs } = p.state;
        bump();
        log(\`\${xs.length}\`); //!
      });`,
    "in a variable that comes from a helper": `p.every(ms(5), () => {
        const xs = get().reverse();
        bump();
        log(\`\${xs.length}\`); //!
      });`,
    "until the next round of a loop": `p.every(ms(5), () => {
        const xs = p.state.xs;
        for (let i = 0; i < 2; i++) {
          log(\`\${xs[0]!}\`); //!
          if (i === 0) bump();
        }
      });`,
    "in a variable of the module": `const all = p.state.xs;
      p.every(ms(5), () => log(\`\${all.length}\`)); //!`,
    "in a property of a module object": `const box = { arr: p.state.xs };
      p.state.xs = [9];
      log(\`\${box.arr[0]!}\`); //!`,
    "in the increment after continue": `p.every(ms(5), () => {
        const xs = p.state.xs;
        for (let i = 0; i < 2; i += xs[0]!) { //!
          bump();
          continue;
        }
      });`,
    "in the do condition after continue": `p.every(ms(5), () => {
        const xs = p.state.xs;
        do {
          bump();
          continue;
        } while (xs[0]! === 1); //!
      });`,
    "after a failed case test": `p.every(ms(5), () => {
        const xs = p.state.xs;
        switch (xs.length) {
          case bump(): break;
          case 2: log(\`\${xs.length}\`); break; //!
        }
      });`,
    "in a default before a case test": `p.every(ms(5), () => {
        const xs = p.state.xs;
        switch (xs.length) {
          default: log(\`\${xs.length}\`); break; //!
          case bump(): break;
        }
      });`,
    "in a watcher that waits": `p.watch("xs", async (xs) => {
        await sleep(ms(1));
        log(\`\${xs.length}\`); //!
      });`,
    "in a parameter of a helper that waits": `async function show(all: number[]): Promise<void> {
        await sleep(ms(1));
        log(\`\${all.length}\`); //!
      }
      p.spawn(async () => { await show(p.state.xs); });`,
    "in a parameter of a helper that replaces it": `function show(all: number[]): void {
        bump();
        log(\`\${all.length}\`); //!
      }
      p.every(ms(5), () => show(p.state.xs));`,
    "in a loop with a helper that replaces it": `p.every(ms(5), () => {
        for (const x of p.state.xs) {
          log(\`\${x + bump()}\`); //!
        }
      });`,
    "in a loop that waits": `p.spawn(async () => {
        for (const x of p.state.xs) {
          await sleep(ms(x)); //!
        }
      });`,
    "during a callback": `p.every(ms(5), () => {
        p.state.xs.forEach(() => {
          bump(); //!
        });
      });`,
    "during a named callback": `p.every(ms(5), () => {
        p.state.xs.forEach(bump); //!
      });`,
    "as the target of an awaited value": `p.spawn(async () => {
        p.state.xs[0] = await later(); //!
      });`,
    "as the target of a value": `p.every(ms(5), () => {
        p.state.xs[0] = bump(); //!
      });`,
    "until its index is known": `p.every(ms(5), () => {
        log(\`\${p.state.xs[bump()] ?? 0}\`); //!
      });`,
    "until the argument of a method is known": `p.every(ms(5), () => {
        if (p.state.xs.length < 4) p.state.xs.push(bump()); //!
      });`,
    "until the end of a slice is known": `p.every(ms(5), () => {
        log(\`\${p.state.xs.slice(0, bump()).length}\`); //!
      });`,
    "until a later argument is known": `p.every(ms(5), () => {
        log(\`\${both(p.state.xs, bump())}\`); //!
      });`,
    "until a default argument is known": `function pair(a: readonly number[], b = bump()): number { //!
        return a.length + b;
      }
      p.every(ms(5), () => log(\`\${pair(p.state.xs)}\`));`,
    "in a spread before a replacement": `p.spawn(async () => {
        one.push(...p.state.xs, bump()); //!
      });`,
  };

  const REJECTIONS: readonly Rejection[] = [
    { name: "any", code: "ANY_TYPE", source: "let x: any = 1; //!" },
    {
      name: "try/catch",
      code: "EXCEPTION",
      source: `program.spawn(async () => {
        try { log("x"); } catch { log("y"); } //!
      });`,
    },
    {
      name: "throw",
      code: "EXCEPTION",
      source: `function f(): void { throw new Error("x"); } //!`,
    },
    { name: "eval", code: "DYNAMIC_CODE", source: `eval("1"); //!` },
    { name: "new Function", code: "DYNAMIC_CODE", source: `new Function("return 1"); //!` },
    {
      name: "delete",
      code: "DYNAMIC_DELETE",
      source: "const o: { a?: number } = { a: 1 };\ndelete o.a; //!",
    },
    { name: "new Map", code: "DYNAMIC_ALLOC", source: "const m = new Map<string, number>(); //!" },
    {
      name: "mutable capture",
      code: "MUTABLE_CAPTURE",
      source: `let count = 0;
      program.every(ms(5), () => {
        count += 1; //!
      });`,
    },
    {
      name: "change of a struct whose part was read",
      code: "UNSUPPORTED",
      source: `program.every(ms(5), () => {
        const a = { size: { w: 1 } };
        const size = a.size;
        a.size.w = 2; //!
        log(\`\${size.w}\`);
      });`,
    },
    {
      name: "change of a struct whose part was destructured",
      code: "UNSUPPORTED",
      source: `program.every(ms(5), () => {
        const a = { size: { w: 1 } };
        const { size } = a;
        a.size.w = 2; //!
        log(\`\${size.w}\`);
      });`,
    },
    {
      name: "change of a struct inside another",
      code: "UNSUPPORTED",
      source: `program.every(ms(5), () => {
        const size = { w: 1 };
        const a = { size };
        a.size.w = 2; //!
        log(\`\${size.w}\`);
      });`,
    },
    {
      name: "counter that wraps before its limit",
      code: "NUMBER_RANGE",
      source: `program.every(ms(5), () => {
        for (let i: u8 = 0; i < 256; i++) log("x"); //!
      });`,
    },
    {
      name: "unsigned counter that counts down past zero",
      code: "NUMBER_RANGE",
      source: `program.every(ms(5), () => {
        for (let i: u8 = 3; i >= 0; i--) log("x"); //!
      });`,
    },
    {
      name: "counter on the right that wraps",
      code: "NUMBER_RANGE",
      source: `program.every(ms(5), () => {
        for (let i: u8 = 0; 256 > i; i++) log("x"); //!
      });`,
    },
    {
      name: "counter that wraps with a plain assignment",
      code: "NUMBER_RANGE",
      source: `program.every(ms(5), () => {
        for (let i: u8 = 0; i < 256; i = i + 1) log("x"); //!
      });`,
    },
    {
      name: "counter that steps over its limit",
      code: "NUMBER_RANGE",
      source: `program.every(ms(5), () => {
        for (let i: u8 = 0; i < 251; i += 10) log("x"); //!
      });`,
    },
    {
      name: "counter that can be undefined and wraps",
      code: "NUMBER_RANGE",
      source: `program.every(ms(5), () => {
        for (let i: u8 | undefined = 0; i < 256; i++) log("x"); //!
      });`,
    },
    {
      name: "constant index past the end",
      code: "ARRAY_INDEX",
      source: `const xs: u8[] = [1, 2];
      program.every(ms(5), () => {
        xs[2] = 1; //!
      });`,
    },
    {
      name: "negative constant index",
      code: "ARRAY_INDEX",
      source: `const xs: u8[] = [1, 2];
      program.every(ms(5), () => {
        if (xs[-1] === 1) log("x"); //!
      });`,
    },
    {
      name: "fractional index",
      code: "LOSSY_NUMBER",
      source: `const xs: u8[] = [1, 2];
      program.every(ms(5), () => {
        for (let i = 0; i < 4; i++) xs[i / 2] = 1; //!
      });`,
    },
    {
      name: "element that may be undefined in a template",
      code: "UNSUPPORTED",
      source: `const xs: u8[] = [1, 2];
      program.every(ms(5), () => {
        for (let i = 0; i < 4; i++) log(\`\${xs[i]}\`); //!
      });`,
    },
    {
      name: "optional in a template",
      code: "UNSUPPORTED",
      source: `function pick(n: i32): u8 | undefined { return n > 1 ? 1 : undefined; }
      program.every(ms(5), () => {
        const value = pick(1);
        log(\`\${value}\`); //!
      });`,
    },
    {
      name: "write through a cast to a readonly array",
      code: "UNSUPPORTED",
      source: `const xs: readonly u8[] = [1, 2];
      program.every(ms(5), () => {
        (xs as u8[])[0] = 1; //!
      });`,
    },
    {
      name: "change of a field inside an element",
      code: "UNSUPPORTED",
      source: `const xs = [{ x: 1 }];
      program.every(ms(5), () => {
        xs[0]!.x = 2; //!
      });`,
    },
    {
      name: "change of a struct that is in an array",
      code: "UNSUPPORTED",
      source: `program.every(ms(5), () => {
        const p = { x: 1 };
        const xs = [p];
        p.x = 2; //!
        log(\`\${xs[0]!.x}\`);
      });`,
    },
    {
      name: "index computed before an await",
      code: "AWAIT_POSITION",
      source: `const xs: i32[] = [1, 2];
      async function one(): Promise<i32> { await sleep(ms(1)); return 1; }
      program.spawn(async () => {
        for (let i = 0; i < 2; i++) xs[i] = await one(); //!
      });`,
    },
    {
      name: "element read in one expression with a call that may change it",
      code: "EVALUATION_ORDER",
      source: `const xs: i32[] = [1, 2];
      function bump(): i32 { xs[0] = 5; return 1; }
      program.every(ms(5), () => {
        log(\`\${xs[0]! + bump()}\`); //!
      });`,
    },
    {
      name: "array changed on both cores",
      code: "CROSS_CORE_ARRAY",
      source: `const xs: i32[] = [1, 2];
      program.every(ms(5), () => { xs[0] = 2; });
      program.spawn1(async () => { log(\`\${xs[0]!}\`); }); //!`,
    },
    {
      name: "function with an array used by both cores",
      code: "CROSS_CORE_ARRAY",
      source: `function sum(n: i32): i32 {
        const xs = [n, 1]; //!
        return xs[0]! + xs[1]!;
      }
      program.every(ms(5), () => log(\`\${sum(1)}\`));
      program.spawn1(async () => { log(\`\${sum(2)}\`); });`,
    },
    {
      name: "recursive function with an array",
      code: "ARRAY_RECURSION",
      source: `function sum(n: i32): i32 {
        const xs = [n, 1]; //!
        return n === 0 ? 0 : xs[0]! + sum(n - 1);
      }
      program.every(ms(5), () => log(\`\${sum(3)}\`));`,
    },
    {
      name: "array inside an object that starts with a value from the device",
      code: "NOT_CONSTANT",
      source: `function read(): i32 { return 3; }
      const config = { steps: [1, read()] }; //!
      program.every(ms(5), () => log(\`\${config.steps[1]!}\`));`,
    },
    {
      name: "write to an array without a name",
      code: "UNSUPPORTED",
      source: `program.every(ms(5), () => {
        [1, 2, 3][0] = 5; //!
      });`,
    },
    {
      name: "array in a let",
      code: "UNSUPPORTED",
      source: `program.every(ms(5), () => {
        let xs = [1, 2]; //!
        log(\`\${xs[0]!}\`);
      });`,
    },
    {
      name: "readonly array passed where it could change",
      code: "UNSUPPORTED",
      source: `const xs: readonly u8[] = [1, 2];
      function clear(all: number[]): void { all[0] = 0; }
      program.every(ms(5), () => {
        clear(xs as unknown as number[]); //!
      });`,
    },
    {
      name: "array chosen at run time as argument",
      code: "UNSUPPORTED",
      source: `const xs = [1, 2];
      const ys = [3];
      function first(all: number[]): number { return all[0] ?? 0; }
      program.every(ms(5), () => {
        for (let i = 0; i < 2; i++) log(\`\${first(i > 0 ? xs : ys)}\`); //!
      });`,
    },
    {
      name: "state array that is a variable",
      code: "STATE_TYPE",
      source: `const xs = [1, 2];
      const p = new Program(board, { state: { xs } }); //!`,
    },
    {
      name: "state array replaced by an array with a name",
      code: "UNSUPPORTED",
      source: `const p = new Program(board, { state: { xs: [1, 2] } });
      const other = [3];
      p.every(ms(5), () => {
        p.state.xs = other; //!
      });`,
    },
    {
      name: "state array replaced by an array that was only reversed",
      code: "UNSUPPORTED",
      source: `const p = new Program(board, { state: { xs: [1, 2] } });
      const other = [3];
      p.every(ms(5), () => {
        p.state.xs = other.reverse(); //!
      });`,
    },
    {
      name: "state array replaced by an array that a helper passes through",
      code: "UNSUPPORTED",
      source: `const p = new Program(board, { state: { xs: [1, 2] } });
      const other = [3];
      function same(all: number[]): number[] { return all; }
      p.every(ms(5), () => {
        p.state.xs = same(other); //!
      });`,
    },
    {
      name: "function that returns a new array or an existing one",
      code: "UNSUPPORTED",
      source: `const xs = [1, 2];
      function get(isNew: boolean): number[] {
        if (isNew) return [3];
        return xs; //!
      }
      program.every(ms(5), () => log(\`\${get(true).length}\`));`,
    },
    {
      name: "function that returns one of two arrays",
      code: "UNSUPPORTED",
      source: `const xs = [1, 2];
      const ys = [3];
      function get(isFirst: boolean): number[] {
        return isFirst ? xs : ys; //!
      }
      program.every(ms(5), () => log(\`\${get(true).length}\`));`,
    },
    {
      name: "functions that return the array of each other",
      code: "UNSUPPORTED",
      source: `const xs = [1, 2];
      function odd(n: number): number[] { return n === 0 ? xs : even(n - 1); } //!
      function even(n: number): number[] { return odd(n - 1); }
      program.every(ms(5), () => log(\`\${odd(1).length}\`));`,
    },
    {
      name: "recursive function with an array that has no name",
      code: "ARRAY_RECURSION",
      source: `const xs = [1, 2];
      function count(n: number): number {
        return n === 0 ? 0 : count(n - 1) + xs.splice(0, n).length; //!
      }
      program.every(ms(5), () => log(\`\${count(2)}\`));`,
    },
    {
      name: "function whose array without a name is used by both cores",
      code: "CROSS_CORE_ARRAY",
      source: `const xs = [1, 2];
      function count(): number {
        return xs.filter((x) => x > 1)[0] ?? 0; //!
      }
      program.every(ms(5), () => log(\`\${count()}\`));
      program.spawn1(async () => { log(\`\${count()}\`); });`,
    },
    {
      name: "array sorted on another core",
      code: "CROSS_CORE_ARRAY",
      source: `const xs = [2, 1];
      program.every(ms(5), () => log(\`\${xs[0]!}\`));
      program.spawn1(async () => { xs.sort((a, b) => a - b); }); //!`,
    },
    {
      name: "readonly array that is reversed through a cast",
      code: "UNSUPPORTED",
      source: `const xs: readonly u8[] = [1, 2];
      program.every(ms(5), () => {
        (xs as u8[]).reverse(); //!
      });`,
    },
    {
      name: "fractional start of a slice",
      code: "LOSSY_NUMBER",
      source: `const xs = [1, 2, 3];
      program.every(ms(5), () => {
        for (let i = 0; i < 4; i++) log(\`\${xs.slice(i / 2).length}\`); //!
      });`,
    },
    {
      name: "sort without a comparator",
      code: "UNSUPPORTED",
      source: `const xs = [10, 9];
      program.every(ms(5), () => {
        xs.sort(); //!
      });`,
    },
    {
      name: "comparator that adds to an array",
      code: "UNSUPPORTED",
      source: `const xs = [2, 1];
      const seen: number[] = [];
      program.every(ms(5), () => {
        xs.sort((a, b) => {
          if (seen.length < 4) seen.push(a); //!
          return a - b;
        });
      });`,
    },
    {
      name: "comparator whose helper writes to an array",
      code: "UNSUPPORTED",
      source: `const xs = [2, 1];
      const count = [0];
      function tick(): void { count[0]! += 1; } //!
      function compare(a: number, b: number): number { tick(); return a - b; }
      program.every(ms(5), () => { xs.sort(compare); });`,
    },
    {
      name: "comparator that looks at the array while it is sorted",
      code: "UNSUPPORTED",
      source: `const xs = [2, 1];
      program.every(ms(5), () => {
        xs.sort((a, b) => a - b + xs[0]!); //!
      });`,
    },
    {
      name: "splice that inserts its own array",
      code: "UNSUPPORTED",
      source: `const xs = [2, 1];
      program.spawn(async () => {
        xs.splice(1, 0, ...xs); //!
      });`,
    },
    {
      name: "counter that never reaches a huge limit",
      code: "NUMBER_RANGE",
      source: `program.spawn(async () => {
        for (let i: u8 = 0; i < 1e20; i++) await sleep(ms(5)); //!
      });`,
    },
    ...Object.entries(HOLDS).map(([name, source]) => ({
      name: `array of a state field ${name}`,
      code: "ARRAY_REPLACED",
      source: `${REPLACED_STATE}${source}`,
    })),
    {
      name: "state array in a let",
      code: "UNSUPPORTED",
      source: `const p = new Program(board, { state: { xs: [1, 2] } });
      p.every(ms(5), () => {
        let { xs } = p.state; //!
        log(\`\${xs[0]!}\`);
      });`,
    },
    {
      name: "async callback",
      code: "UNSUPPORTED",
      source: `const xs = [1, 2];
      program.every(ms(5), () => {
        xs.forEach(async () => sleep(ms(1))); //!
      });`,
    },
    {
      name: "callback that takes the array",
      code: "UNSUPPORTED",
      source: `const xs = [1, 2];
      program.every(ms(5), () => {
        xs.forEach((x, i, all) => log(\`\${x + i + all.length}\`)); //!
      });`,
    },
    {
      name: "callback with a `this`",
      code: "UNSUPPORTED",
      source: `const xs = [1, 2];
      program.every(ms(5), () => {
        if (xs.some((x) => x > 1, xs)) log("x"); //!
      });`,
    },
    {
      name: "reduce without an initial value",
      code: "UNSUPPORTED",
      source: `const xs = [1, 2];
      program.every(ms(5), () => {
        log(\`\${xs.reduce((a, b) => a + b)}\`); //!
      });`,
    },
    {
      name: "reduce to an array",
      code: "UNSUPPORTED",
      source: `const xs = [1, 2];
      program.every(ms(5), () => {
        xs.reduce((all: number[], x) => [x], []); //!
      });`,
    },
    {
      name: "search for an object",
      code: "UNSUPPORTED",
      source: `const xs = [{ x: 1 }];
      program.every(ms(5), () => {
        if (xs.includes({ x: 1 })) log("x"); //!
      });`,
    },
    {
      name: "fractional position",
      code: "LOSSY_NUMBER",
      source: `const xs: u8[] = [1, 2];
      program.every(ms(5), () => {
        for (let i = 0; i < 4; i++) log(\`\${xs.at(i / 2) ?? 0}\`); //!
      });`,
    },
    {
      name: "constant position that is not an integer",
      code: "LOSSY_NUMBER",
      source: `const xs: u8[] = [1, 2];
      program.every(ms(5), () => {
        log(\`\${xs.at(1.5) ?? 0}\`); //!
      });`,
    },
    {
      name: "element added through a parameter",
      code: "ARRAY_INDEX",
      source: `const xs = [1, 2];
      function add(all: number[], x: number): void {
        const alias = all;
        all[alias.length] = x; //!
      }
      program.every(ms(5), () => add(xs, 3));`,
    },
    {
      name: "new array that is filled in part",
      code: "UNSUPPORTED",
      source: `const xs = new Array<number>(4).fill(7, 2); //!
      program.every(ms(5), () => log(\`\${xs[0] ?? 0}\`));`,
    },
    {
      name: "readonly name of an array passed where it could change",
      code: "UNSUPPORTED",
      source: `const xs = [1, 2];
      const view: readonly number[] = xs;
      const alias = view;
      function clear(all: number[]): void { all[0] = 0; }
      program.every(ms(5), () => {
        clear(alias as number[]); //!
      });`,
    },
    {
      name: "watcher that could change a readonly array",
      code: "UNSUPPORTED",
      source: `const p = new Program(board, { state: { xs: [1, 2] as readonly number[] } });
      function clear(all: number[]): void { all[0] = 0; }
      p.watch("xs", clear as unknown as (xs: readonly number[]) => void); //!`,
    },
    {
      name: "task with an array that nothing passes",
      code: "UNSUPPORTED",
      source: `async function blink(steps = [1, 2]): Promise<void> {
        await sleep(ms(steps[0]!));
      }
      program.spawn(blink); //!`,
    },
    {
      name: "array watcher with a second parameter",
      code: "UNSUPPORTED",
      source: `const p = new Program(board, { state: { xs: [1, 2] } });
      p.watch("xs", (xs, prev = 4) => log(\`\${xs.length + prev}\`)); //!`,
    },
    {
      name: "found element that may be undefined in a template",
      code: "UNSUPPORTED",
      source: `const xs = [1, 2];
      program.every(ms(5), () => {
        log(\`\${xs.find((x) => x > 1)}\`); //!
      });`,
    },
    {
      name: "array changed on both cores through a helper",
      code: "CROSS_CORE_ARRAY",
      source: `const xs = [1, 2];
      function clear(all: number[]): void { all[0] = 0; }
      program.every(ms(5), () => clear(xs));
      program.spawn1(async () => clear(xs)); //!`,
    },
    {
      name: "array read on another core by a named callback",
      code: "CROSS_CORE_ARRAY",
      source: `const xs = [1, 2];
      const limits = [1];
      const isOver = (x: number): boolean => x > limits[0]!; //!
      program.every(ms(5), () => { limits[0]!++; });
      program.spawn1(async () => { if (xs.some(isOver)) log("x"); });`,
    },
    {
      name: "watched array changed on core 1",
      code: "CROSS_CORE_ARRAY",
      source: `const p = new Program(board, { state: { xs: [1, 2] } });
      p.watch("xs", () => log("x"));
      p.spawn1(async () => { p.state.xs[0] = 2; }); //!`,
    },
    {
      name: "callback that changes what the same expression reads",
      code: "EVALUATION_ORDER",
      source: `const xs = [1, 2];
      program.every(ms(5), () => {
        let sum = 0;
        log(\`\${sum + xs.reduce((a, x) => { sum += x; return a + sum; }, 0)}\`); //!
      });`,
    },
    {
      name: "push through a cast to a readonly array",
      code: "UNSUPPORTED",
      source: `const xs: readonly u8[] = [1, 2];
      program.spawn(async () => {
        (xs as u8[]).push(3); //!
      });`,
    },
    {
      name: "pop from an array without a name",
      code: "UNSUPPORTED",
      source: `program.spawn(async () => {
        [1, 2].pop(); //!
      });`,
    },
    {
      name: "clearing a parameter that is readonly",
      code: "UNSUPPORTED",
      source: `const xs = [1];
      function clear(all: readonly number[]): void { (all as number[]).length = 0; } //!
      program.spawn(async () => clear(xs));`,
    },
    {
      name: "spread array that a later argument can change",
      code: "EVALUATION_ORDER",
      source: `const xs = [1];
      const ys = [2];
      function clear(): number { ys.length = 0; return 2; }
      program.spawn(async () => {
        xs.push(...ys, clear()); //!
      });`,
    },
    {
      name: "concat spread changed by a later argument",
      code: "EVALUATION_ORDER",
      source: `const xs = [1];
      const ys = [2];
      program.spawn(async () => {
        const all = xs.concat(...ys, ys.pop()!); //!
        log(\`\${all.length}\`);
      });`,
    },
    {
      name: "length other than 0",
      code: "UNSUPPORTED",
      source: `const xs = [1, 2, 3];
      program.spawn(async () => {
        xs.length = 1; //!
      });`,
    },
    {
      name: "length that is multiplied by 0",
      code: "UNSUPPORTED",
      source: `const xs = [1, 2, 3];
      program.spawn(async () => {
        xs.length *= 0; //!
      });`,
    },
    {
      name: "length that is counted down",
      code: "UNSUPPORTED",
      source: `const xs = [1, 2, 3];
      program.spawn(async () => {
        xs.length--; //!
      });`,
    },
    {
      name: "element added through an alias of a growing array",
      code: "ARRAY_INDEX",
      source: `const xs: number[] = [];
      const alias = xs;
      program.spawn(async () => {
        xs.push(1);
        alias[xs.length] = 2; //!
      });`,
    },
    {
      name: "index that a growing array never reaches",
      code: "ARRAY_INDEX",
      source: `const xs: number[] = [];
      program.spawn(async () => {
        xs.push(1, 2);
        log(\`\${xs[2] ?? 0}\`); //!
      });`,
    },
    {
      name: "push without a check",
      code: "ARRAY_UNBOUNDED",
      source: `const xs: number[] = [];
      program.every(ms(5), () => {
        xs.push(1); //!
      });`,
    },
    {
      name: "push to the array of a for...of loop",
      code: "ARRAY_ITERATION",
      source: `const xs = [1];
      const alias = xs;
      program.spawn(async () => {
        for (const x of xs) {
          alias.push(x); //!
        }
      });`,
    },
    {
      name: "callback whose helper clears the array",
      code: "ARRAY_ITERATION",
      source: `const xs = [1];
      function clear(all: number[]): void { all.length = 0; }
      program.spawn(async () => {
        xs.forEach(() => {
          clear(xs); //!
        });
      });`,
    },
    {
      name: "loop that waits while another handler changes the length",
      code: "ARRAY_ITERATION",
      source: `const xs = [1];
      program.every(ms(5), () => { xs.pop(); });
      program.spawn(async () => {
        for (const x of xs) { //!
          await sleep(ms(x));
        }
      });`,
    },
    {
      name: "array that shrinks on another core",
      code: "CROSS_CORE_ARRAY",
      source: `const xs = [1];
      program.every(ms(5), () => log(\`\${xs.length}\`));
      program.spawn1(async () => { xs.pop(); }); //!`,
    },
    {
      name: "pushed element that a later argument can remove",
      code: "EVALUATION_ORDER",
      source: `const xs = [1];
      function clear(): number { xs.length = 0; return 2; }
      program.spawn(async () => {
        xs.push(xs[0]!, clear()); //!
      });`,
    },
    {
      name: "length read in one expression with a push",
      code: "EVALUATION_ORDER",
      source: `const xs = [1];
      program.spawn(async () => {
        log(\`\${xs.length * xs.push(2)}\`); //!
      });`,
    },
    {
      name: "push to a readonly parameter through an object",
      code: "UNSUPPORTED",
      source: `const xs: readonly u8[] = [1, 2];
      function add(all: readonly u8[]): void {
        ({ all }.all as u8[]).push(9); //!
      }
      program.spawn(async () => add(xs));`,
    },
    {
      name: "constant field of a new object that also removes an element",
      code: "UNSUPPORTED",
      source: `const xs: u8[] = [1, 2];
      program.spawn(async () => {
        log(\`\${{ a: 4, b: xs.pop()! }.a}\`); //!
      });`,
    },
    {
      name: "array out of a new object that also removes an element",
      code: "UNSUPPORTED",
      source: `const xs: u8[] = [1, 2];
      const ys: u8[] = [3];
      program.spawn(async () => {
        log(\`\${{ all: ys, b: xs.pop()! }.all.length}\`); //!
      });`,
    },
    {
      name: "color whose channels change the same array",
      code: "EVALUATION_ORDER",
      source: `const xs: u8[] = [1, 2, 3];
      program.spawn(async () => {
        log(\`\${rgb565(xs.pop()!, xs.pop()!, xs.pop()!)}\`); //!
      });`,
    },
    {
      name: "array literal with more elements than a length can count",
      code: "LIMIT_EXCEEDED",
      source: `const xs: u8[] = [${"0,".repeat(32_768)}]; //!
      program.spawn(async () => { xs.pop(); });`,
    },
    {
      name: "local array literal with 65,536 elements",
      code: "LIMIT_EXCEEDED",
      source: `program.spawn(async () => {
        const xs: u8[] = [${"0,".repeat(65_536)}]; //!
        xs.pop();
      });`,
    },
    {
      name: "loop that awaits a helper without an await while another handler changes the length",
      code: "ARRAY_ITERATION",
      source: `const xs = [1];
      async function show(x: number): Promise<void> { log(\`\${x}\`); }
      program.every(ms(5), () => { xs.pop(); });
      program.spawn(async () => {
        for (const x of xs) { //!
          await show(x);
        }
      });`,
    },
    {
      name: "element added through two parameters for the same array",
      code: "ARRAY_INDEX",
      source: `const xs = [1];
      function add(a: number[], b: number[]): void {
        a[b.length] = 2; //!
      }
      function both(a: number[], b: number[]): void { add(b, a); }
      program.spawn(async () => both(xs, xs));`,
    },
    {
      name: "element added through a parameter and the name of the array",
      code: "ARRAY_INDEX",
      source: `const p = new Program(board, { state: { xs: [1] } });
      p.watch("xs", (all) => {
        all[p.state.xs.length] = 2; //!
      });`,
    },
    {
      name: "async recursion through another function",
      code: "ASYNC_RECURSION",
      source: `async function a(): Promise<void> {
        await b();
      }
      async function b(): Promise<void> {
        await c(); //!
      }
      const c = async (): Promise<void> => {
        await b();
      };
      program.spawn(async () => a());`,
    },
    {
      name: "pin collision through an alias",
      code: "PIN_CONFLICT",
      source: `new Program(board, { devices: {
        a: new Led(board.pins.LED),
        b: new Button(board.pins.GP25), //!
      } });`,
    },
    {
      name: "two UARTs on one bus",
      code: "PIN_CONFLICT",
      source: `new Program(board, { devices: {
        a: new Uart(board.uart0, { tx: board.pins.GP0, rx: board.pins.GP1 }),
        b: new Uart(board.uart0, { tx: board.pins.GP12, rx: board.pins.GP13 }), //!
      } });`,
    },
    {
      name: "a servo on a pin whose PWM frequency is fixed",
      code: "PWM_CONFLICT",
      board: "arduino-nano",
      source: `new Program(board, { devices: { servo: new Servo(board.pins.D3) } }); //!`,
    },
    {
      name: "a buzzer on the pin of an RMT channel",
      code: "PWM_CONFLICT",
      board: "esp32-c3",
      source: `new Program(board, { devices: { buzzer: new Buzzer(board.pins.GPIO8) } }); //!`,
    },
    {
      name: "a dimmed LED on a pin without PWM",
      code: "PWM_CONFLICT",
      board: "arduino-nano",
      source: `const p = new Program(board, { devices: { led: new Led(board.pins.LED) } }); //!
      p.spawn(async () => p.devices.led.setBrightness(0.5));`,
    },
    {
      name: "a servo and a motor of another frequency on one timer",
      code: "PWM_CONFLICT",
      board: "arduino-nano",
      source: `new Program(board, { devices: {
        servo: new Servo(board.pins.D9),
        motor: new Motor(board.pins.D10, { in1: board.pins.D7, in2: board.pins.D8 }), //!
      } });`,
    },
    {
      name: "a motor too fast for the timer of a dimmed LED",
      code: "PWM_CONFLICT",
      board: "arduino-uno-v2",
      source: `const p = new Program(board, { devices: {
        led: new Led(board.pins.D6),
        motor: new Motor(board.pins.D9, { in1: board.pins.D7, in2: board.pins.D8, pwmFrequency: hz(8000) }), //!
      } });
      p.spawn(async () => p.devices.led.setBrightness(0.5));`,
    },
    {
      name: "a buzzer on the timer that drives the one of a dimmed LED",
      code: "PWM_CONFLICT",
      board: "arduino-uno-v2",
      source: `const p = new Program(board, { devices: {
        buzzer: new Buzzer(board.pins.D5), //!
        led: new Led(board.pins.D3),
      } });
      p.spawn(async () => p.devices.led.setBrightness(0.5));`,
    },
    {
      name: "two servos on one PWM channel",
      code: "PWM_CONFLICT",
      source: `new Program(board, { devices: {
        a: new Servo(board.pins.GP0),
        b: new Servo(board.pins.GP16), //!
      } });`,
    },
    {
      name: "a servo that shares a PWM slice with a buzzer",
      code: "PWM_CONFLICT",
      source: `new Program(board, { devices: {
        buzzer: new Buzzer(board.pins.GP0),
        servo: new Servo(board.pins.GP1), //!
      } });`,
    },
    {
      name: "more PWM frequencies than there are LEDC timers",
      code: "PWM_CONFLICT",
      board: "esp32-c3",
      source: `const p = new Program(board, { devices: {
        servo: new Servo(board.pins.GPIO0),
        led: new Led(board.pins.GPIO1),
        same: new Led(board.pins.GPIO2),
        buzzer: new Buzzer(board.pins.GPIO3),
        other: new Buzzer(board.pins.GPIO4),
        motor: new Motor(board.pins.GPIO5, { in1: board.pins.GPIO6, in2: board.pins.GPIO7, pwmFrequency: hz(2000) }), //!
      } });
      p.spawn(async () => { p.devices.led.setBrightness(0.5); p.devices.same.setBrightness(1); });`,
    },
    {
      name: "more PWM outputs than there are LEDC channels",
      code: "PWM_CONFLICT",
      board: "esp32-c3",
      source: `new Program(board, { devices: {
        ${servos(6)},
        extra: new Servo(board.pins.GPIO6), //!
      } });`,
    },
    ...[
      "new Buzzer(board.pins.GP0, { volume: 1.5 })",
      "new Servo(board.pins.GP0, { rangeDeg: 0 })",
      "new AnalogInput(board.pins.GP26, { samples: 65 })",
      "new RotaryEncoder(board.pins.GP0, board.pins.GP1, { stepsPerDetent: 256 })",
      "new Ultrasonic(board.pins.GP0, board.pins.GP1, { maxDistanceCm: 1130 })",
      `new INA219(board.i2c0, { ${i2c}, shuntOhms: 0 })`,
    ].map((device) => ({
      name: `an option out of range in ${device}`,
      code: "DEVICE_OPTION",
      source: `new Program(board, { devices: { device: ${device} } }); //!`,
    })),
    {
      name: "more edges than the executor of an arduino-nano can listen to",
      code: "LIMIT_EXCEEDED",
      board: "arduino-nano",
      source: `new Program(board, { devices: { ${EIGHT_EDGES}, btn: new Button(board.pins.D13) } }); //!`,
    },
    {
      name: "more edges than the executor of core 1 can listen to",
      code: "LIMIT_EXCEEDED",
      source: `const p = new Program(board, { devices: { ${encoders(9)} } }); //!
      p.spawn1(async () => {
        const { ${Array.from({ length: 9 }, (_, id) => `knob${id}`).join(", ")} } = p.devices;
        ${Array.from({ length: 9 }, (_, id) => `knob${id}.reset();`).join(" ")}
      });`,
    },
    {
      name: "a line of a UART kept on the heap by core 1",
      code: "DYNAMIC_ALLOC",
      heapBytes: 512,
      source: `const p = new Program(board, { devices: {
        port: new Uart(board.uart0, { tx: board.pins.GP0, rx: board.pins.GP1 }),
      } });
      p.spawn(async () => {
        const text = [1, 2].join("-");
        await sleep(ms(1));
        log(text);
      });
      p.spawn1(async () => {
        const line = await p.devices.port.readLine(); //!
        if (line.ok) log(line.value);
      });`,
    },
    {
      name: "pin of another I2C bus",
      code: "BUS_PIN",
      source: `new Program(board, { devices: {
        oled: new SSD1306(board.i2c0, {
          sda: board.pins.GP2, //!
          scl: board.pins.GP5, width: 128, height: 64,
        }),
      } });`,
    },
    {
      name: "same I2C address twice",
      code: "I2C_ADDRESS_CONFLICT",
      source: `new Program(board, { devices: {
        a: ${oled},
        b: ${oled}, //!
      } });`,
    },
    {
      name: "input on the radio LED",
      code: "INPUT_UNSUPPORTED",
      board: "picow",
      source: `new Program(board, { devices: { btn: new Button(board.pins.WL_LED) } }); //!`,
    },
    ...[
      "new DigitalOut(board.pins.GPIO34)",
      "new Led(board.pins.GPIO39)",
      "new Servo(board.pins.GPIO34)",
      "new Buzzer(board.pins.GPIO34)",
      "new NeoPixel(board.pins.GPIO34, 3)",
      "new Motor(board.pins.GPIO25, { in1: board.pins.GPIO26, in2: board.pins.GPIO35 })",
      "new Ultrasonic(board.pins.GPIO34, board.pins.GPIO35)",
      `new IP2368(board.i2c0, { ${ESP32_I2C}, intPin: board.pins.GPIO34 })`,
      'new DigitalIn(board.pins.GPIO36, { pull: "down" })',
      'new Button(board.pins.GPIO34, { pull: "up" })',
      "new RotaryEncoder(board.pins.GPIO32, board.pins.GPIO34)",
      "new HX711(board.pins.GPIO34, board.pins.GPIO25)",
      "new XPT2046(board.spi0, { sck: board.pins.GPIO18, mosi: board.pins.GPIO23, miso: board.pins.GPIO19, cs: board.pins.GPIO5, irq: board.pins.GPIO36 })",
    ].map((device) => ({
      name: `a pad of an esp32 that cannot do what ${device} needs`,
      code: "PIN_CAPABILITY",
      board: "esp32" as const,
      source: `new Program(board, { devices: { device: ${device} } }); //!`,
    })),
    {
      name: "a dimmed LED on an input of an esp32",
      code: "PIN_CAPABILITY",
      board: "esp32",
      source: `const p = new Program(board, { devices: { led: new Led(board.pins.GPIO34) } }); //!
      p.spawn(async () => p.devices.led.setBrightness(0.5));`,
    },
    {
      name: "a pull-up on a button of an m5stickc-plus2",
      code: "PIN_CAPABILITY",
      board: "m5stickc-plus2",
      source: `new Program(board, { devices: { a: new Button(board.pins.BTN_A, { pull: "up" }) } }); //!`,
    },
    ...[
      "new SSD1306(board.i2c0, { sda: board.pins.GPIO34, scl: board.pins.GPIO22, width: 8, height: 8 })",
      "new Uart(board.uart1, { tx: board.pins.GPIO34, rx: board.pins.GPIO35 })",
      "new ST7789(board.spi0, { sck: board.pins.GPIO34, mosi: board.pins.GPIO23, dc: board.pins.GPIO21, width: 8, height: 8 })",
      "new ST7789(board.spi0, { sck: board.pins.GPIO18, mosi: board.pins.GPIO34, dc: board.pins.GPIO21, width: 8, height: 8 })",
      "new ST7789(board.spi0, { sck: board.pins.GPIO18, mosi: board.pins.GPIO23, cs: board.pins.GPIO34, dc: board.pins.GPIO21, width: 8, height: 8 })",
    ].map((device) => ({
      name: `a bus signal on an input of an esp32 in ${device}`,
      code: "BUS_PIN",
      board: "esp32" as const,
      source: `new Program(board, { devices: { device: ${device} } }); //!`,
    })),
    ...[
      "new Led(board.pins.GPIO4)",
      "new DigitalIn(board.pins.POWER_HOLD)",
      "new Servo(board.pins.GPIO4)",
      "new SSD1306(board.i2c0, { sda: board.pins.GPIO4, scl: board.pins.GPIO22, width: 8, height: 8 })",
    ].map((device) => ({
      name: `the battery power of an m5stickc-plus2 as a pin of ${device}`,
      code: "PIN_CONFLICT",
      board: "m5stickc-plus2" as const,
      source: `new Program(board, { devices: { device: ${device} } }); //!`,
    })),
    {
      name: "spawn1 on a single core",
      code: "SINGLE_CORE",
      board: "arduino-nano",
      source: `program.spawn1(async () => { log("x"); }); //!`,
    },
    {
      name: "device used on both cores",
      code: "CROSS_CORE_DEVICE",
      source: `const p = new Program(board, { devices: { led: new Led(board.pins.LED) } });
      p.every(ms(5), () => p.devices.led.toggle());
      p.spawn1(async () => p.devices.led.on()); //!`,
    },
    ...["ch.trySend(1)", "(ch.tryRecv() !== undefined)"].map((change) => ({
      name: `a channel query combined with ${change}`,
      code: "EVALUATION_ORDER",
      source: `const ch = new Channel<u8, 2>(2);
      program.spawn(async () => {
        if (ch.isEmpty() === ${change}) log("changed"); //!
      });`,
    })),
    {
      name: "framebuffer larger than SRAM",
      code: "SRAM_OVERFLOW",
      board: "arduino-nano",
      source: "new Program(board, { devices: { strip: new NeoPixel(board.pins.D6, 600) } }); //!",
    },
    {
      name: "zero interval",
      code: "DURATION_RANGE",
      source: `program.every(ms(0), () => log("x")); //!`,
    },
    ...["-5", "0.5", "3_000_000_000", "NaN", "Infinity"].map((duration) => ({
      name: `a buzzer duration of ${duration} ms`,
      code: "DURATION_RANGE",
      source: `const p = new Program(board, { devices: { bz: new Buzzer(board.pins.GP12) } });
      p.spawn(async () => {
        await p.devices.bz.beep(440, ms(${duration})); //!
      });`,
    })),
    {
      name: "more timers than the executor has",
      code: "LIMIT_EXCEEDED",
      board: "arduino-nano",
      source: `const p = new Program(board); //!
      ${`p.every(ms(5), () => log("x"));\n`.repeat(5)}`,
    },
    {
      name: "forgotten await",
      code: "FLOATING_PROMISE",
      source: `program.spawn(async () => {
        sleep(ms(5)); //!
      });`,
    },
    {
      name: "await after other operands",
      code: "AWAIT_POSITION",
      source: `const p = new Program(board, { state: { n: 1 } });
      async function one(): Promise<number> { await sleep(ms(1)); return 1; }
      p.spawn(async () => {
        p.state.n = p.state.n + (await one()); //!
      });`,
    },
    {
      name: "Wi-Fi on a board without a radio",
      code: "NO_RADIO",
      source: "new Program(board, { devices: { wifi: new Wifi(board.wifi) } }); //!",
    },
    {
      name: "BLE on a board without a radio",
      code: "NO_RADIO",
      board: "arduino-nano",
      source: `new Program(board, { devices: { ble: ${bleDevice(led)} } }); //!`,
    },
    {
      name: "a second Wi-Fi device",
      code: "PROGRAM_SHAPE",
      board: "picow",
      source: `new Program(board, { devices: {
        a: new Wifi(board.wifi),
        b: new Wifi(board.wifi), //!
      } });`,
    },
    {
      name: "a second BLE device",
      code: "PROGRAM_SHAPE",
      board: "esp32-c3",
      source: `new Program(board, { devices: {
        a: ${bleDevice(led)},
        b: ${bleDevice(led)}, //!
      } });`,
    },
    {
      name: "a Wi-Fi buffer without room for its NUL",
      code: "DEVICE_OPTION",
      board: "picow",
      source: `new Program(board, { devices: {
        wifi: new Wifi(board.wifi, { rxBufferSize: 65_535 }), //!
      } });`,
    },
    {
      name: "Wi-Fi options that are not a literal",
      code: "NOT_CONSTANT",
      board: "picow",
      source: `let options = { urlBufferSize: 64 };
      new Program(board, { devices: { wifi: new Wifi(board.wifi, options) } }); //!`,
    },
    {
      name: "an invalid characteristic UUID",
      code: "DEVICE_OPTION",
      board: "picow",
      source: `new Program(board, { devices: {
        ble: ${bleDevice(`led: { uuid: "0xff01", type: "bool" }`)}, //!
      } });`,
    },
    {
      name: "an invalid service UUID",
      code: "DEVICE_OPTION",
      board: "picow",
      source: `new Program(board, { devices: { ble: ${bleDevice(led, "panio", "18")} } }); //!`,
    },
    {
      name: "an empty BLE name",
      code: "DEVICE_OPTION",
      board: "picow",
      source: `new Program(board, { devices: { ble: ${bleDevice(led, "")} } }); //!`,
    },
    {
      name: "a BLE name of 30 bytes in 15 characters",
      code: "DEVICE_OPTION",
      board: "picow",
      source: `new Program(board, { devices: { ble: ${bleDevice(led, "ä".repeat(15))} } }); //!`,
    },
    {
      name: "a text longer than one BLE write",
      code: "DEVICE_OPTION",
      board: "picow",
      source: `new Program(board, { devices: {
        ble: ${bleDevice(`msg: { uuid: "ff01", type: "text", maxLength: 245 }`)}, //!
      } });`,
    },
    {
      name: "spread characteristics",
      code: "NOT_CONSTANT",
      board: "picow",
      source: `const shared = { led: { uuid: "ff01", type: "bool" } } as const;
      new Program(board, { devices: { ble: ${bleDevice("...shared")} } }); //!`,
    },
    {
      name: "more than 16 characteristics",
      code: "LIMIT_EXCEEDED",
      board: "picow",
      source: `new Program(board, { devices: { ble: ${bleDevice(seventeen.join(", "))} } }); //!`,
    },
    {
      name: "characteristics of 1025 bytes together",
      code: "LIMIT_EXCEEDED",
      board: "picow",
      source: `new Program(board, { devices: { ble: ${bleDevice(texts.join(", "))} } }); //!`,
    },
    {
      name: "more radio events than the executor has",
      code: "LIMIT_EXCEEDED",
      board: "picow",
      source: `const p = new Program(board, { devices: { ble: ${bleDevice(writable.join(", "))} } }); //!
      p.on(p.devices.ble.connected, () => log("up"));
      p.on(p.devices.ble.disconnected, () => log("down"));
      ${writable.map((_, id) => `p.on(p.devices.ble.chars.c${id + 1}.write, () => log("w"));`).join("\n")}`,
    },
    {
      name: "a write handler on a characteristic the central cannot write",
      code: "DEVICE_OPTION",
      board: "picow",
      source: `const p = new Program(board, { devices: { ble: ${bleDevice(led)} } });
      p.on(p.devices.ble.chars.led.write, () => log("x")); //!`,
    },
    {
      name: "Wi-Fi on core 1",
      code: "CROSS_CORE_DEVICE",
      board: "picow",
      source: `const p = new Program(board, { devices: { wifi: new Wifi(board.wifi) } });
      p.spawn1(async () => log(p.devices.wifi.ip())); //!`,
    },
    {
      name: "strips on both cores, which share the output of the HAL",
      code: "CROSS_CORE_DEVICE",
      board: "pico",
      source: `const p = new Program(board, { devices: {
        left: new NeoPixel(board.pins.GP2, 4), right: new NeoPixel(board.pins.GP3, 4),
      } });
      p.spawn(async () => { await p.devices.left.show(); });
      p.spawn1(async () => { await p.devices.right.show(); }); //!`,
    },
    {
      name: "an aliased characteristic on core 1",
      code: "CROSS_CORE_DEVICE",
      board: "picow",
      source: `const p = new Program(board, { devices: { ble: ${bleDevice(led)} } });
      const ch = p.devices.ble.chars.led;
      p.spawn1(async () => ch.set(true)); //!`,
    },
    {
      name: "heap array created on core 1",
      code: "CROSS_CORE_ARRAY",
      heapBytes: 256,
      source: `program.spawn1(async () => {
        const xs: i32[] = []; //!
        while (true) { xs.push(1); await sleep(ms(5)); }
      });`,
    },
    {
      name: "unbounded array returned to a core 1 registration",
      code: "CROSS_CORE_ARRAY",
      heapBytes: 256,
      source: `const program = new Program(board, { state: { n: 3 } });
      async function make(): Promise<i32[]> {
        const xs: i32[] = [];
        while (xs.length < program.state.n) xs.push(1);
        return xs;
      }
      program.spawn1(make as unknown as () => Promise<void>); //!`,
    },
    {
      name: "heap array of the module body read on core 1",
      code: "CROSS_CORE_ARRAY",
      heapBytes: 256,
      source: `const xs: i32[] = [];
      program.every(ms(5), () => xs.push(1));
      const last = () => xs[0] ?? 0; //!
      program.spawn1(async () => { log(\`\${last()}\`); });`,
    },
    {
      name: "heap state array read on core 1",
      code: "CROSS_CORE_ARRAY",
      heapBytes: 256,
      source: `const p = new Program(board, { state: { xs: [1] } });
      p.every(ms(5), () => { const next = [p.state.xs.length]; p.state.xs = next; });
      p.spawn1(async () => { log(\`\${p.state.xs.length}\`); }); //!`,
    },
    {
      name: "array in two watched state fields",
      code: "UNSUPPORTED",
      heapBytes: 256,
      source: `const p = new Program(board, { state: { xs: [1], ys: [2] } });
      p.watch("xs", () => log("xs"));
      p.watch("ys", () => log("ys"));
      p.every(ms(5), () => { p.state.xs = p.state.ys; }); //!`,
    },
    {
      name: "arrays with elements of two sizes in one let",
      code: "UNSUPPORTED",
      heapBytes: 256,
      source: `const bytes: u8[] = [1];
      const words: i32[] = [2];
      program.every(ms(5), () => {
        let xs = bytes;
        xs[0] = 1;
        xs = words; //!
        log(\`\${xs[0] ?? 0}\`);
      });`,
    },
    {
      name: "arrays with elements of two sizes in one choice",
      code: "UNSUPPORTED",
      heapBytes: 256,
      source: `const bytes: u8[] = [1];
      const words: i32[] = [2];
      const pick = (isByte: boolean) => (isByte ? bytes : words); //!
      program.every(ms(5), () => log(\`\${pick(true)[0] ?? 0}\`));`,
    },
    {
      name: "a let annotation that conflicts with the original array",
      code: "UNSUPPORTED",
      heapBytes: 256,
      source: `const words: i32[] = [1];
      program.spawn(async () => {
        let bytes: u8[] = words as number[]; //!
        log(\`\${bytes.length}\`);
      });`,
    },
    {
      name: "a runtime number narrowed by a byte array alias",
      code: "UNSUPPORTED",
      heapBytes: 256,
      source: `const program = new Program(board, { state: { n: 300 as i32 } });
      const bytes: u8[] = [1];
      program.spawn(async () => {
        const values: number[] = [program.state.n]; //!
        let xs = bytes;
        xs = values;
        log(\`\${xs[0]!}\`);
      });`,
    },
    {
      name: "a runtime number narrowed by the inferred target of a list assignment",
      code: "UNSUPPORTED",
      heapBytes: 256,
      source: `const program = new Program(board, { state: { n: 300 } });
      const bytes: u8[] = [1];
      program.spawn(async () => {
        let xs = bytes;
        xs = [program.state.n]; //!
        log(\`\${xs[0]!}\`);
      });`,
    },
    {
      name: "a runtime u32 narrowed by a signed array choice",
      code: "UNSUPPORTED",
      heapBytes: 256,
      source: `const program = new Program(board, { state: { n: 4_000_000_000 as u32 } });
      const signed: i32[] = [-1];
      function put(xs: number[], n: u32) { xs[0] = n; }
      program.spawn(async () => {
        const values: number[] = [0]; //!
        put(values, program.state.n);
        const xs = program.state.n > 0 ? values : signed;
        log(\`\${xs[0]!}\`);
      });`,
    },
    {
      name: "comparator that reassigns a let array",
      code: "UNSUPPORTED",
      heapBytes: 256,
      source: `program.spawn(async () => {
        const xs = [2, 1];
        let other = [3];
        xs.sort((a, b) => {
          other = [a]; //!
          return a - b;
        });
        log(\`\${other.length}\`);
      });`,
    },
    {
      name: "comparator whose helper replaces a dynamic state array",
      code: "UNSUPPORTED",
      heapBytes: 256,
      source: `const program = new Program(board, { state: { other: [1] } });
      const next = [3];
      function replace() {
        program.state.other = next; //!
      }
      const xs = [2, 1];
      program.spawn(async () => { xs.sort((a, b) => { replace(); return a - b; }); });`,
    },
    {
      name: "array with more elements than any array can have",
      code: "LIMIT_EXCEEDED",
      heapBytes: 256,
      source: `const xs: u8[] = [];
      for (let i = 0; i < 40_000; i++) xs.push(1); //!`,
    },
    {
      name: "array of arrays without a heap",
      code: "DYNAMIC_ALLOC",
      source: `program.spawn(async () => {
        const rows = [[1], [2]]; //!
        log(\`\${rows.length}\`);
      });`,
    },
    {
      name: "array inside an object without a heap",
      code: "DYNAMIC_ALLOC",
      source: `interface Sensor { name: string; readings: i32[] }
      const all: Sensor[] = [];
      program.spawn(async () => {
        all.push({ name: "a", readings: [1] }); //!
      });`,
    },
    {
      name: "string that is built and kept without a heap",
      code: "DYNAMIC_ALLOC",
      source: `program.spawn(async () => {
        const text = [1, 2].join("-"); //!
        log(text);
      });`,
    },
    {
      name: "array of arrays on core 1",
      code: "CROSS_CORE_ARRAY",
      heapBytes: 256,
      source: `program.spawn1(async () => {
        const rows = [[1], [2]]; //!
        log(\`\${rows.length}\`);
      });`,
    },
    {
      name: "string that is built and kept on core 1",
      code: "DYNAMIC_ALLOC",
      heapBytes: 256,
      source: `program.spawn1(async () => {
        const text = [1, 2].join("-"); //!
        log(text);
      });`,
    },
    {
      name: "nested arrays with conflicting element sizes",
      code: "UNSUPPORTED",
      heapBytes: 512,
      source: `program.spawn(async () => {
        const a = [1], b = [2];
        const bytes: u8[][] = [a];
        const ints: i32[][] = [b]; //!
        const both = [a, b];
        log(\`\${bytes.length} \${ints.length} \${both.length}\`);
      });`,
    },
    {
      name: "an array returned in ok without a heap",
      code: "DYNAMIC_ALLOC",
      source: `function make(): Result<i32[], "empty"> {
        return ok([1, 2]); //!
      }
      program.spawn(async () => { make(); });`,
    },
    {
      name: "an optional array argument without a heap",
      code: "DYNAMIC_ALLOC",
      source: `function show(xs: i32[] | undefined): void { log(\`\${xs?.length ?? 0}\`); }
      program.spawn(async () => { show([1]); }); //!`,
    },
    {
      name: "assigning a union discriminant",
      code: "UNSUPPORTED",
      heapBytes: 512,
      source: `type U = { kind: "a"; xs: i32[] } | { kind: "b"; y: i32 };
      program.spawn(async () => {
        let u: U = { kind: "a", xs: [1] } as U;
        u.kind = "b"; //!
      });`,
    },
    {
      name: "a union field with different types before narrowing",
      code: "UNSUPPORTED",
      source: `type U = { kind: "a"; v: i32 } | { kind: "b"; v: f32 };
      function show(u: U): void { log(\`\${u.v}\`); } //!
      program.spawn(async () => show({ kind: "b", v: 1.5 }));`,
    },
    {
      name: "string compound assignment in a log",
      code: "UNSUPPORTED",
      heapBytes: 512,
      source: `program.spawn(async () => {
        let s = "hello";
        log(s += "!"); //!
      });`,
    },
    {
      name: "string compound assignment in an initializer",
      code: "UNSUPPORTED",
      heapBytes: 512,
      source: `program.spawn(async () => {
        let s = "hello";
        const t = (s += "!"); //!
        log(t);
      });`,
    },
    {
      name: "string compound assignment logged on core 1",
      code: "DYNAMIC_ALLOC",
      heapBytes: 512,
      source: `program.spawn1(async () => {
        let s = "hello";
        log(s += "!"); //!
      });`,
    },
    {
      name: "array of a type that contains itself",
      code: "UNSUPPORTED",
      heapBytes: 256,
      source: `type Tree = (Tree | number)[];
      const tree: Tree = [1, [2]]; //!
      program.spawn(async () => log(\`\${tree.length}\`));`,
    },
    ...[
      "i32[][]",
      "{ name: string; readings: i32[] }",
      "string",
      '{ kind: "text"; text: string } | { kind: "none" }',
      '{ kind: "rows"; rows: i32[][] } | { kind: "none" }',
    ].map((type) => ({
      name: `channel of ${type}`,
      code: "UNSUPPORTED",
      heapBytes: 256,
      source: `const channel = new Channel<${type}, 2>(2); //!
      program.spawn(async () => {
        const text = [1, 2].join("-");
        log(text);
        await channel.recv();
      });`,
    })),
  ];

  test.each(REJECTIONS.map((entry) => [entry.name, entry] as const))(
    "rejects %s",
    async (_, { code, board = "pico", source, heapBytes }) => {
      const program = /new Program/u.test(source) ? "" : "const program = new Program(board);\n";
      const main = `${PRELUDE}${program}${source}\n`;
      const line = main.split("\n").findIndex((text) => text.endsWith("//!")) + 1;
      const { diagnostics, output } = await compile(board, { "main.ts": main }, heapBytes);
      const errors = diagnostics.filter(({ severity }) => severity === "error");
      const own = errors.filter((entry) => !entry.code.startsWith("TS"));
      expect(new Set(own.map((entry) => entry.code as string))).toEqual(new Set([code]));
      expect(own[0]).toMatchObject({ file: "main.ts", line });
      expect(output).toBeUndefined();
    },
  );

  test("accepts devices that share an I2C bus", async () => {
    const source = `${PRELUDE}
      new Program(board, { devices: {
        oled: ${oled},
        sensor: new BME280(board.i2c0, { ${i2c} }),
      } });`;
    expect((await compile("pico", { "main.ts": source })).diagnostics).toEqual([]);
  });

  test("configures each I2C bus on its owning core at the slowest declared frequency", async () => {
    const app = `${PRELUDE}
      const p = new Program(board, { devices: {
        idle: new BME280(board.i2c0, { ${i2c}, frequency: hz(100_000) }),
        oled: ${oled},
        clock: new DS3231(board.i2c1, { sda: board.pins.GP6, scl: board.pins.GP7 }),
      } });
      p.spawn1(async () => { log((await p.devices.oled.init()).ok ? "up" : "down"); });`;
    const { diagnostics, output } = await compile("pico", { "main.ts": app });
    expect(diagnostics).toEqual([]);
    const cores = output?.source.split("void panio_app_core1_init(void)");
    expect(cores?.map((source) => source.match(/panio_hal_i2c_configure\(.*\);/gu))).toEqual([
      ["panio_hal_i2c_configure(1, 6, 7, 400000u);"],
      ["panio_hal_i2c_configure(0, 4, 5, 100000u);"],
    ]);
  });

  test("rejects analog inputs on different cores that share the ADC", async () => {
    const app = `${PRELUDE}
      const p = new Program(board, { devices: {
        left: new AnalogInput(board.pins.GP26),
        right: new AnalogInput(board.pins.GP27),
      } });
      p.spawn(async () => { await p.devices.left.read(); });
      p.spawn1(async () => { await p.devices.right.readRatio(); });`;
    const { diagnostics } = await compile("pico", { "main.ts": app });
    expect(diagnostics).toMatchObject([
      {
        code: "CROSS_CORE_DEVICE",
        severity: "error",
        message: expect.stringContaining(
          "`right` shares the ADC with `left`, which is also used on core 0",
        ),
      },
    ]);
  });

  const outputs = (devices: string): string =>
    `const p = new Program(board, { devices: { ${devices} } });`;

  test.each<readonly [string, BoardId, string]>([
    [
      "LEDs that are only switched, on pins without PWM or of one channel",
      "pico",
      `${outputs(`
        servo: new Servo(board.pins.GP0),
        a: new Led(board.pins.GP16),
        b: new Led(board.pins.GP1, { pwmFrequency: hz(700) }),
      `)}
      p.spawn(async () => { p.devices.a.on(); p.devices.b.toggle(); });`,
    ],
    [
      "PWM outputs of equal frequency on one timer",
      "pico",
      outputs("a: new Servo(board.pins.GP0), b: new Servo(board.pins.GP1)"),
    ],
    [
      "a motor at the fastest clock that a dimmed LED allows",
      "arduino-uno-v2",
      `${outputs(`
        led: new Led(board.pins.D6),
        motor: new Motor(board.pins.D9, { in1: board.pins.D7, in2: board.pins.D8, pwmFrequency: hz(7812) }),
      `)}
      p.spawn(async () => p.devices.led.setBrightness(0.5));`,
    ],
    ["as many PWM outputs as there are LEDC channels", "esp32-s3", outputs(servos(8))],
    [
      "PCA9685 outputs next to a servo",
      "pico",
      outputs(`
        a: new PCA9685(board.i2c0, { ${i2c}, pwmFrequency: hz(1000) }), b: new Servo(board.pins.GP0),
      `),
    ],
    ["as many edges as the executor can listen to", "arduino-nano", outputs(EIGHT_EDGES)],
    [
      "read-only channel queries in the same expression",
      "pico",
      `const p = new Program(board);
      const ch = new Channel<u8, 2>(2);
      p.spawn(async () => { if (ch.isEmpty() === ch.isFull()) log("partly full"); });`,
    ],
    [
      "inputs without pull resistors on an esp32, and GPIO4 of a board without a battery",
      "esp32",
      `new Program(board, { devices: {
        btn: new Button(board.pins.GPIO34, { pull: "none" }),
        knob: new RotaryEncoder(board.pins.GPIO35, board.pins.GPIO36, { pull: "none" }),
        level: new AnalogInput(board.pins.GPIO39),
        port: new Uart(board.uart1, { tx: board.pins.GPIO4, rx: board.pins.GPIO33 }),
        echo: new Ultrasonic(board.pins.GPIO25, board.pins.GPIO32),
      } });`,
    ],
    [
      "a received signal and an unused interrupt on inputs of an esp32",
      "esp32",
      `new Program(board, { devices: {
        port: new Uart(board.uart1, { tx: board.pins.GPIO4, rx: board.pins.GPIO34 }),
        charger: new IP2363(board.i2c0, { ${ESP32_I2C}, intPin: board.pins.GPIO35 }),
        btn: new Button(board.pins.GPIO33, { pull: "up" }),
      } });`,
    ],
    [
      "the buttons and the light of an m5stickc-plus2",
      "m5stickc-plus2",
      `new Program(board, { devices: {
        a: new Button(board.pins.BTN_A, { activeLow: true }),
        b: new Button(board.pins.BTN_B, { activeLow: true }),
        led: new Led(board.pins.LED),
      } });`,
    ],
    [
      "questions about a channel from either core",
      "pico",
      `const p = new Program(board);
      const queue = new Channel<u8, 2>(2);
      p.spawn1(async () => { while (true) if (!queue.isFull()) await queue.send(1); });
      p.spawn(async () => { while (true) { log(\`\${queue.length}\`); await queue.recv(); } });
      p.every(ms(5), () => log(queue.isEmpty() ? "empty" : "busy"));`,
    ],
  ])("accepts %s", async (_, board, source) => {
    const { diagnostics } = await compile(board, { "main.ts": `${PRELUDE}${source}` });
    expect(diagnostics).toEqual([]);
  });

  test("warns when `log` and a UART share the USART of an arduino-nano", async () => {
    const source = `${PRELUDE}${outputs(
      "port: new Uart(board.uart0, { tx: board.pins.D1, rx: board.pins.D0 })",
    )}
      p.spawn(async () => log("ready"));`;
    const { diagnostics, output } = await compile("arduino-nano", { "main.ts": source });
    expect(diagnostics).toMatchObject([{ code: "PIN_CONFLICT", severity: "warning" }]);
    expect(output).toBeDefined();
  });

  test("lets code use a state array before and after it is replaced", async () => {
    const source = `${REPLACED_STATE}
      p.watch("xs", async (xs) => { log(\`\${xs.length}\`); await sleep(ms(1)); log(\`\${p.state.xs.length}\`); });
      p.every(ms(5), () => {
        const { xs } = p.state;
        const { length } = p.state.xs;
        if (xs.length > 3) { p.state.xs = xs.slice(1); return; }
        for (const x of xs.slice()) p.state.xs = [x, ...p.state.xs];
        const again = p.state.xs;
        log(\`\${again[0]!} \${both(again, one[0]!)}\`);
        p.state.xs = again.map((x) => x + again[0]!).reverse();
        log(\`\${length}\`);
      });
      p.spawn(async () => {
        for (const x of p.state.xs.slice()) await sleep(ms(x));
        const n = await later();
        p.state.xs[0] = n;
      });`;
    const { diagnostics } = await compile("pico", { "main.ts": `${PRELUDE}${source}` });
    expect(diagnostics.map(({ line, message }) => [line, message])).toEqual([]);
  });

  test("keeps a module property captured after a state replacement", async () => {
    const source = `${PRELUDE}${REPLACED_STATE}
      bump();
      const box = { arr: p.state.xs };
      log(\`\${box.arr[0]!}\`);`;
    expect((await compile("pico", { "main.ts": source })).diagnostics).toEqual([]);
  });

  test("skips a default that replaces a state array when the argument is supplied", async () => {
    const source = `${PRELUDE}${REPLACED_STATE}
      function pair(a: readonly number[], b = bump()): number { return a.length + b; }
      p.spawn(async () => {
        const xs = p.state.xs;
        log(\`\${pair(xs, 2)}\`);
        log(\`\${xs.length}\`);
      });`;
    expect((await compile("pico", { "main.ts": source })).diagnostics).toEqual([]);
  });

  test("accepts an index that is the length of another array", async () => {
    const source = `const program = new Program(board);
      const xs = [1, 2];
      const ys = [3];
      function copy(a: number[], b: number[]): void { a[b.length] = b[0]!; }
      program.spawn(async () => { copy(xs, ys); copy(ys, xs); });`;
    const { diagnostics } = await compile("pico", { "main.ts": `${PRELUDE}${source}` });
    expect(diagnostics).toEqual([]);
  });

  test("lets core 1 have an array that the module body fills", async () => {
    const source = `const program = new Program(board, { state: { n: 5 } });
      const xs: i32[] = [program.state.n, 2];
      xs[1] = 3;
      program.spawn1(async () => { xs[0] = 9; log(\`\${xs[0]!} \${xs[1]!}\`); });`;
    const { diagnostics } = await compile("pico", { "main.ts": `${PRELUDE}${source}` });
    expect(diagnostics).toEqual([]);
  });

  test("lets both cores run a function with an array in its frame", async () => {
    const source = `const program = new Program(board);
      async function sum(n: i32): Promise<i32> {
        const xs = [n, 1];
        await sleep(ms(1));
        xs[0]! += 1;
        return xs[0]! + xs[1]!;
      }
      program.spawn(async () => { log(\`\${await sum(1)}\`); });
      program.spawn1(async () => { log(\`\${await sum(2)}\`); });`;
    const { diagnostics } = await compile("pico", { "main.ts": `${PRELUDE}${source}` });
    expect(diagnostics).toEqual([]);
  });

  test("lets both cores discard splice results in guards and for loops", async () => {
    const source = `${PRELUDE}
      const program = new Program(board);
      const left = [1, 2, 3];
      const right = [4, 5, 6];
      function trim(xs: number[]): void {
        xs.length > 3 && (xs.splice(0, 1));
        xs.length < 3 || xs.splice(-1);
        for (xs.splice(0, 1); xs.length > 1; xs.splice(0, 1)) log("trim");
      }
      program.spawn(async () => trim(left));
      program.spawn1(async () => trim(right));`;
    expect((await compile("pico", { "main.ts": source })).diagnostics).toEqual([]);
  });

  test("lets recursive functions discard splice results in forEach callbacks", async () => {
    const source = `${PRELUDE}
      const program = new Program(board);
      const xs = [1, 2, 3];
      const steps: readonly i32[] = [1];
      function trim(n: i32): void {
        if (n <= 0) return;
        steps.forEach((step) => xs.splice(0, step));
        steps.forEach((step) => { return xs.splice(-step); });
        trim(n - 1);
      }
      program.spawn(async () => trim(2));`;
    expect((await compile("pico", { "main.ts": source })).diagnostics).toEqual([]);
  });

  test("lets core 1 use state and fields named like a characteristic", async () => {
    const source = `${PRELUDE}
      const program = new Program(board, {
        state: { led: false },
        devices: { ble: ${bleDevice(led)} },
      });
      const { led } = program.devices.ble.chars;
      program.every(ms(5), () => led.set(program.state.led));
      program.spawn1(async () => { program.state.led = true; });
      program.spawn(async () => { log((await program.devices.ble.startAdvertising()).ok ? "up" : "down"); });`;
    expect((await compile("picow", { "main.ts": source })).diagnostics).toEqual([]);
  });

  test("lets core 1 use a type named like an array on core 0", async () => {
    const source = `${PRELUDE}
      const program = new Program(board);
      type samples = u8;
      const samples: u8[] = [1, 2];
      program.every(ms(5), () => { samples[0] = 2; });
      program.spawn1(async () => { const n: samples = 1; log(\`\${n}\`); });`;
    expect((await compile("pico", { "main.ts": source })).diagnostics).toEqual([]);
  });

  test("adds the SRAM of a radio only when the program uses it", async () => {
    const tft = `tft: new ST7789(board.spi0, {
      sck: board.pins.GP18, mosi: board.pins.GP19, dc: board.pins.GP20, width: 240, height: 320,
    })`;
    const wifi = "wifi: new Wifi(board.wifi, { rxBufferSize: 24_000 })";
    const fetching = `const { wifi } = program.devices;
      if (!(await wifi.connect("home")).ok) return;
      await wifi.httpGet("http://a");`;
    const advertising = `if (!(await program.devices.ble.startAdvertising()).ok) log("no radio");`;
    const build = async (devices: string[], task = "") => {
      const main = `${PRELUDE}const program = new Program(board, { devices: { ${devices.join(", ")} } });
        program.spawn(async () => { ${task} });`;
      const { diagnostics, memory, output } = await compile("picow", { "main.ts": main });
      const codes = diagnostics.map(({ code }) => code);
      return { codes, hal: memory?.halOverheadBytes, features: output?.features };
    };
    expect(await build([tft])).toEqual({
      codes: [],
      hal: 12_288,
      features: { wifi: false, ble: false, http: false, ws: false, udp: false },
    });
    expect(await build([tft, wifi], fetching)).toEqual({
      codes: [],
      hal: 12_288 + 49_152,
      features: { wifi: true, ble: false, http: false, ws: false, udp: false },
    });
    const ble = `ble: ${bleDevice(led)}`;
    expect(await build([tft, wifi, ble], `${advertising} ${fetching}`)).toEqual({
      codes: ["SRAM_OVERFLOW"],
      hal: 12_288 + 49_152 + 32_768,
      features: undefined,
    });
  });

  test("compiles a relative project root with a cycle back to the entry once", async () => {
    const { diagnostics, report, output } = await compileProject({
      board: getBoard("pico"),
      projectRoot: relative(process.cwd(), PROJECT),
      entry: "src/main.ts",
      virtualFiles: {
        "src/main.ts": `${PRELUDE}
          import { period } from "./period.ts";
          export const delay = 250;
          const program = new Program(board);
          program.every(ms(period), () => log("tick"));`,
        "src/period.ts": `export { delay as period } from "./main.ts";`,
      },
    });
    expect(diagnostics).toEqual([]);
    expect(report?.timers).toBe(1);
    expect(output?.source).toContain("250");
  });

  test.each([
    ['export * from "@0xp/panio/hal";', 'export { period } from "./period.ts";'],
    ['export * from "@0xp/panio/hal";', "const delay = 250; export { delay as period };"],
    ['export type * from "@0xp/panio/hal";', 'export * from "./period.ts";'],
  ])("resolves the value export after %s %s", async (first, second) => {
    const { diagnostics, output } = await compile("pico", {
      "main.ts": `${PRELUDE}
        import { period } from "./api.ts";
        const program = new Program(board);
        program.every(ms(period), () => log("tick"));`,
      "api.ts": `${first}\n${second}\n`,
      "period.ts": "export const period = 250;\n",
    });
    expect(diagnostics).toEqual([]);
    expect(output?.source).toContain("250");
  });

  test("finds names behind modules that re-export each other", async () => {
    const { diagnostics, output } = await compile("pico", {
      "main.ts": `${PRELUDE}
        import { period } from "./a.ts";
        const program = new Program(board);
        program.every(ms(period), () => log("tick"));`,
      "a.ts": `export * from "./b.ts";\nexport * from "./c.ts";\n`,
      "b.ts": `export * from "./a.ts";\nexport const other = 1;\n`,
      "c.ts": "export const period = 250;\n",
    });
    expect(diagnostics).toEqual([]);
    expect(output?.source).toContain("250");
  });
});

/* ---- C11 ---- */

const AVR_SIZING = [
  "-DPANIO_MAX_TASKS=8",
  "-DPANIO_MAX_WATCHERS=8",
  "-DPANIO_MAX_EVENTS=8",
  "-DPANIO_MAX_TIMERS=4",
  "-DPANIO_ISR_RING_CAP=16",
];

test("reports the devices, channels and executor slots of a program", async () => {
  const app = `${PRELUDE}
    const program = new Program(board, {
      state: { level: 0 as u16 },
      devices: {
        btn: new Button(board.pins.GP15, { pull: "up" }),
        knob: new RotaryEncoder(board.pins.GP12, board.pins.GP13),
        port: new Uart(board.uart0, { tx: board.pins.GP0, rx: board.pins.GP1 }),
      },
    });
    const { btn, knob, port } = program.devices;
    const levels = new Channel<u16, 4>(4);
    program.spawn(async () => { while (true) program.state.level = await levels.recv(); });
    program.spawn1(async () => { await port.write("hi"); await levels.send(3); });
    program.watch("level", (level) => log(\`\${level}\`));
    program.on(btn.press, async () => { await sleep(ms(5)); log("pressed"); });
    program.on(knob.turn, (delta) => log(\`\${delta}\`));
    program.every(ms(10), () => log("tick"));`;
  const options = { board: getBoard("pico"), entry: "main.ts", projectRoot: PROJECT };
  const { diagnostics, memory, report } = await checkProject({
    ...options,
    virtualFiles: { "main.ts": app },
  });
  expect(diagnostics).toEqual([]);
  expect(report).toEqual({
    cores: 2,
    tasks: 3,
    watchers: 1,
    events: 3,
    timers: 1,
    features: { wifi: false, ble: false, http: false, ws: false, udp: false },
    devices: [
      { name: "btn", kind: "Button", core: 0, pins: ["GP15"] },
      { name: "knob", kind: "RotaryEncoder", core: 0, pins: ["GP12", "GP13"] },
      { name: "port", kind: "Uart", core: 1, pins: ["GP0", "GP1"] },
    ],
    channels: [{ name: "levels", element: "u16", capacity: 4 }],
    memory: {
      totalSramBytes: memory?.totalSramBytes ?? 0,
      sramLimitBytes: memory?.sramLimitBytes ?? 0,
      sramPct: memory?.sramPct ?? 0,
      fits: true,
    },
  });
  const broken = await checkProject({ ...options, virtualFiles: { "main.ts": `${app}\nnope();` } });
  expect(broken.report).toBeUndefined();
});

test("counts the executor of core 1 only for a program that uses it", async () => {
  const app = `${PRELUDE}
    const program = new Program(board);
    program.spawn(async () => { log("0"); });`;
  const both = `${app} program.spawn1(async () => { log("1"); });`;
  const executors = await Promise.all(
    [app, both].map(async (source) => {
      const { memory } = await compile("pico", { "main.ts": source });
      const items = memory?.items.filter(({ category }) => category === "rt") ?? [];
      const bytes = items.reduce((total, item) => total + item.bytes, 0);
      expect(memory?.rtOverheadBytes).toBe(bytes);
      return items.map(({ name }) => name);
    }),
  );
  expect(executors).toEqual([["executor of core 0"], ["executor of core 0", "executor of core 1"]]);
});

test("omits both reports when SRAM overflow accompanies a code generation error", async () => {
  const app = `${PRELUDE}
    const p = new Program(board, { devices: { strip: new NeoPixel(board.pins.D6, 600) } });
    p.spawn(async () => p.devices.strip.fill(256, 0, 0));`;
  const { diagnostics, memory, report } = await compile("arduino-nano", { "main.ts": app });
  expect(diagnostics.map(({ code }) => code)).toEqual(["SRAM_OVERFLOW", "NUMBER_RANGE"]);
  expect(memory).toBeUndefined();
  expect(report).toBeUndefined();
});

test("reports string elements for channels and arrays holding AVR UART lines", async () => {
  const app = `${PRELUDE}
    const p = new Program(board, { devices: {
      port: new Uart(board.uart0, { tx: board.pins.D1, rx: board.pins.D0 }),
    } });
    const lines = new Channel<string, 2>(2);
    const words: string[] = [""];
    p.spawn(async () => {
      const line = await p.devices.port.readLine();
      if (line.ok) {
        words[0] = line.value === "on" ? "on" : "off";
        lines.trySend(words[0]!);
      }
    });`;
  const { diagnostics, memory, report } = await compile("arduino-nano", { "main.ts": app });
  expect(diagnostics).toEqual([]);
  expect(report?.channels).toMatchObject([{ name: "lines", element: "string" }]);
  expect(memory?.arrays).toMatchObject([{ name: "words", element: "string" }]);
});

test("keeps tables in flash and reports where each array lives", async () => {
  const table = Array.from({ length: 256 }, (_, index) => index).join(", ");
  const app = (body: string) => `${PRELUDE}
    const program = new Program(board, { state: { n: 0 as u8 } });
    ${body}`;
  const sources = {
    without: app("program.every(ms(5), () => log(`${program.state.n}`));"),
    with: app(`const table: readonly u8[] = [${table}];
      program.every(ms(5), () => log(\`\${table[program.state.n] ?? 0}\`));`),
    all: app(`const table: readonly u16[] = [1, 2, 3];
      const history = new Array<u32>(8).fill(0);
      function sum(n: i32): i32 {
        const parts = [n, 1];
        return parts[0]! + parts[1]!;
      }
      program.spawn(async () => {
        const trail: i32[] = [1, 2, 3];
        await sleep(ms(5));
        history[0] = sum(trail[0]!) + table[trail[1]!]!;
      });`),
    passed: app(`const table: readonly u8[] = [${table}];
      const levels: u8[] = [1, 2];
      const sum = (xs: readonly number[]): number => xs.reduce((total, x) => total + x, 0);
      program.every(ms(5), () => log(\`\${sum(table)} \${sum(levels)}\`));`),
  };
  const [without, withTable, all, passed] = await Promise.all(
    [sources.without, sources.with, sources.all, sources.passed].map(async (source) =>
      compile("arduino-nano", { "main.ts": source }),
    ),
  );
  expect(withTable?.diagnostics).toEqual([]);
  expect(withTable?.memory?.totalSramBytes).toBe(without?.memory?.totalSramBytes ?? 0);
  expect(all?.diagnostics).toEqual([]);
  expect(all?.memory?.arraysBytes).toBe(8 * 4 + 2 * 4);
  expect(all?.memory?.arrays).toEqual([
    { name: "trail", element: "i32", length: 3, storage: "frame", bytes: 12 },
    { name: "history", element: "u32", length: 8, storage: "static", bytes: 32 },
    { name: "parts", element: "i32", length: 2, storage: "static", bytes: 8 },
    { name: "table", element: "u16", length: 3, storage: "flash", bytes: 6 },
  ]);
  const headerBytes = 8;
  expect(passed?.diagnostics).toEqual([]);
  expect(passed?.memory?.arraysBytes).toBe(2 + 2 * headerBytes);
});

test("reports the room for arrays that grow, and keeps SRAM free for the stack of AVR", async () => {
  const app = `${PRELUDE}
    const program = new Program(board, { state: { seen: [1] as u16[], n: 0 as u8 } });
    const history: u32[] = [];
    const queue: u8[] = [];
    program.watch("seen", (seen) => log(\`\${seen.length}\`));
    program.every(ms(5), () => {
      history.push(1);
      if (history.length > 32) history.shift();
      if (program.state.seen.length < 4) program.state.seen.push(2);
      if (queue.length < 3) queue.push(1);
    });
    program.spawn(async () => {
      const trail: u8[] = [];
      for (let i = 0; i < 5; i++) {
        trail.push(1);
        await sleep(ms(5));
      }
    });`;
  const [nano, pico] = await Promise.all(
    (["arduino-nano", "pico"] as const).map(async (board) => compile(board, { "main.ts": app })),
  );
  expect(nano?.diagnostics).toEqual([]);
  expect(nano?.memory?.arrays).toEqual([
    { name: "seen", element: "u16", length: 4, storage: "state", bytes: 8 },
    { name: "history", element: "u32", length: 33, storage: "static", bytes: 132 },
    { name: "queue", element: "u8", length: 3, storage: "static", bytes: 3 },
    { name: "trail", element: "u8", length: 5, storage: "frame", bytes: 5 },
  ]);
  const headerBytes = 8;
  const firstSlotBytes = 2;
  expect(nano?.memory?.arraysBytes).toBe(132 + 3 + 2 * headerBytes + firstSlotBytes);
  expect(nano?.memory?.stateBytes).toBe(8 + headerBytes + 1);
  const stackOf = (result: CompileResult | undefined) =>
    result?.memory?.items.filter(({ category }) => category === "stack");
  expect(stackOf(nano)).toEqual([{ name: "stack margin", category: "stack", bytes: 256 }]);
  expect(stackOf(pico)).toEqual([]);
  expect(nano?.memory?.stackBytes).toBe(256);
  expect(pico?.memory?.stackBytes).toBe(0);
});

/** The example at the top of the handoff for arrays. */
test("fits a history on an arduino-nano, and counts what a filter finds in it", async () => {
  const app = `import { board } from "@0xp/panio/board";
    import type { f32, u32 } from "@0xp/panio/hal";
    import { Program, log, now, sec } from "@0xp/panio/std";
    interface Reading { at: u32; temp: f32 }
    const program = new Program(board);
    const history: Reading[] = [];
    function read(): f32 { return 30.5; }
    program.every(sec(1), () => {
      history.push({ at: now(), temp: read() });
      if (history.length > 32) history.shift();
      const hot = history.filter((r) => r.temp > 30);
      log(\`\${hot.length}\`);
    });`;
  const { diagnostics, memory } = await compile("arduino-nano", { "main.ts": app });
  expect(diagnostics).toEqual([]);
  expect(memory?.arrays).toEqual([
    { name: "history", element: "Reading", length: 33, storage: "static", bytes: 33 * 8 },
  ]);
  const [headerBytes, firstSlotBytes] = [8, 2];
  expect(memory?.arraysBytes).toBe(33 * 8 + headerBytes + firstSlotBytes);
  expect(memory?.totalSramBytes).toBe(1034);
  expect(memory?.fits).toBe(true);
});

test("gives every result that is an array room of its own", async () => {
  const app = `${PRELUDE}
    const program = new Program(board, { state: { recent: [] as u8[] } });
    const all: u8[] = [1, 2, 3];
    function big(): u8[] {
      const found: u8[] = [];
      for (const x of all) if (x > 1) found.push(x);
      return found;
    }
    async function slow(): Promise<u8[]> { await sleep(ms(1)); return all.map((x) => x); }
    function same(a: readonly u8[], b: readonly u8[]): boolean { return a.length === b.length; }
    function report(): u8[] { log("report"); return big(); }
    program.every(ms(5), () => {
      log(\`\${same(big(), big())} \${all.filter((x) => x > 2).length}\`);
      program.state.recent = [...program.state.recent.slice(-31), 7];
      all.splice(0, 1);
    });
    program.every(ms(7), report as () => void);
    program.spawn(async () => { const late = await slow(); await sleep(ms(1)); log(\`\${late.length}\`); });`;
  const { diagnostics, memory } = await compile("pico", { "main.ts": app });
  expect(diagnostics).toEqual([]);
  const found = memory?.arrays.map(({ name, length, storage }) => `${name} ${length} ${storage}`);
  expect(found?.toSorted()).toEqual([
    "all 3 static",
    "big() 3 static",
    "big() 3 static",
    "late 3 frame",
    "new recent 32 static",
    "recent 32 state",
    "recent.slice() 31 static",
    "report() 3 static",
  ]);
});

describe("generated C11", () => {
  let outDir: string;

  beforeAll(async () => {
    outDir = await mkdtemp(join(tmpdir(), "panio-compiler-"));
  });

  afterAll(async () => {
    await rm(outDir, { recursive: true });
  });

  async function run(command: string[]) {
    const child = Bun.spawn(command, { cwd: ROOT, timeout: 20_000, stderr: "pipe" });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ]);
    return { exitCode, stdout, stderr };
  }

  /** Compiles a project with the C harness of the same name, runs it and returns its output. */
  async function execute(
    harness: string,
    board: BoardId,
    files: Files,
    defines: string[] = [],
    change = (source: string) => source,
    heapBytes?: number,
    allocator = "runtime/rt/panio_heap.c",
  ) {
    const { diagnostics, output, memory } = await compile(board, files, heapBytes);
    expect(diagnostics).toEqual([]);
    const dir = await mkdtemp(join(outDir, `${harness}-${board}-`));
    await Bun.write(join(dir, "app.c"), change(output?.source ?? ""));
    await Bun.write(join(dir, "panio_gen.h"), output?.header ?? "");
    const binary = join(dir, "app");
    const compiled = await run([
      "cc",
      ...[
        "-std=c11",
        "-Os",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-Wno-type-limits",
        "-DPANIO_HOST_TEST",
        ...defines,
      ],
      ...["runtime/include", "runtime/rt", "test/runtime", dir].map((path) => `-I${path}`),
      ...["runtime/rt/panio_rt.c", allocator, "test/runtime/mock_hal.c"],
      `test/compiler/${harness}.c`,
      ...[join(dir, "app.c"), "-o", binary, "-lm"],
    ]);
    expect(compiled).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    const { exitCode, stdout, stderr } = await run([binary]);
    expect({ exitCode, stdout }, stderr).toEqual({
      exitCode: 0,
      stdout: expect.not.stringContaining("FAIL"),
    });
    return { dir, stdout, header: output?.header ?? "", memory };
  }

  test("runs the spec v0 app", async () => {
    const spec = await Bun.file(join(ROOT, "specs/spec-v0.md")).text();
    const app = /```ts\n(import \{ board \}[^`]*)```/u.exec(spec)?.[1] ?? "";
    await execute("hello", "pico", { "main.ts": app }, ["-DPANIO_CORES=2"]);
  });

  test("fits blink, button and log on an arduino-nano in 1 KB", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, {
        state: { on: false },
        devices: {
          led: new Led(board.pins.LED),
          btn: new Button(board.pins.D2, { pull: "up" }),
        },
      });
      const { led, btn } = program.devices;
      program.spawn(async () => {
        log("ready");
        while (true) {
          led.toggle();
          await sleep(ms(250));
        }
      });
      program.on(btn.press, () => log("pressed"));
      program.on(btn.release, () => { program.state.on = !program.state.on; });
    `;
    const { memory } = await execute("nano", "arduino-nano", { "main.ts": app }, AVR_SIZING);
    expect(memory).toMatchObject({
      halOverheadBytes: 192,
      rtOverheadBytes: 312,
      sramLimitBytes: 2048,
      fits: true,
    });
    expect(memory?.totalSramBytes).toBeLessThan(1024);
    const bytes = memory?.items.map((item) => item.bytes) ?? [];
    expect(memory?.totalSramBytes).toBe(bytes.reduce((sum, item) => sum + item, 0));
  });

  test("queues triggers while an async handler is still running", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, {
        state: { count: 0 as u8 },
        devices: { btn: new Button(board.pins.GP15, { pull: "up" }) },
      });
      program.on(program.devices.btn.press, async () => {
        program.state.count += 1;
        log("start ");
        await sleep(ms(500));
        log("end ");
      });
      program.watch("count", async (count) => {
        await sleep(ms(1200));
        log(\`count \${count} \`);
      });
    `;
    await execute("queue", "pico", { "main.ts": app });
  });

  test("captures channel length and device dimensions in local constants", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, { devices: {
        strip: new NeoPixel(board.pins.GP2, 3),
        oled: new SSD1306(board.i2c0, {
          sda: board.pins.GP4, scl: board.pins.GP5, width: 128, height: 64,
        }),
      } });
      const ch = new Channel<u8, 2>(2);
      function show(): void {
        const n = ch.length;
        const count = program.devices.strip.count;
        const canvas = program.devices.oled.canvas;
        const w = program.devices.oled.canvas.width;
        const { height: h } = canvas;
        log(\`\${n} \${count} \${w}x\${h}\`);
      }
      program.spawn(async () => {
        const n = ch.length;
        log(\`\${n}\`);
        ch.trySend(7);
        await sleep(ms(1));
        log(\` \${n} \`);
        show();
      });`;
    const { stdout } = await execute("language", "pico", { "main.ts": app });
    expect(stdout).toBe("0 0 1 3 128x64");
  });

  test.each([
    `program.when(() => {
        const { done } = program.state;
        return done;
      }, () => log("done "));`,
    `program.watch(() => !program.state.done, (idle, was) => log(was && !idle ? "done " : "?"));`,
  ])("conditions on both cores see what the other one changes: %s", async (registration) => {
    const app = `${PRELUDE}
      const program = new Program(board, { state: { go: false, done: false } });
      program.spawn1(async () => {
        await program.until(() => program.state.go);
        program.state.done = true;
      });
      program.spawn(async () => {
        await sleep(ms(5));
        program.state.go = true;
      });
      ${registration}
    `;
    await execute("conditions-dual", "pico", { "main.ts": app }, ["-DPANIO_CORES=2"]);
  });

  test("shares state and a channel between cores", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, { state: { peak: 0 as u16, seen: 0 as u16 } });
      const samples = new Channel<u16, 4>(4);
      program.spawn1(async () => {
        for (let i: u16 = 1; i <= 6; i += 1) {
          await samples.send(i * 10);
        }
        program.state.peak = 60;
      });
      program.spawn(async () => {
        while (true) {
          program.state.seen = await samples.recv();
          log(\`\${program.state.seen} \`);
        }
      });
      program.watch("peak", (peak, prev) => log(\`peak \${prev}->\${peak} \`));
    `;
    const { header } = await execute("dual-core", "pico", { "main.ts": app }, ["-DPANIO_CORES=2"]);
    expect(header).toContain("PANIO_SHARED uint16_t peak;");
    expect(header).toContain("  uint16_t seen;");
  });

  test("drives the display, sensor and strip", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, {
        state: { outside: 3 },
        devices: {
          tft: new ST7789(board.spi0, {
            sck: board.pins.GP18, mosi: board.pins.GP19, dc: board.pins.GP20,
            bl: board.pins.GP22, width: 8, height: 4, yOffset: 20,
          }),
          sensor: new BME280(board.i2c0, { ${"sda: board.pins.GP4, scl: board.pins.GP5"} }),
          strip: new NeoPixel(board.pins.GP2, 3),
          led: new Led(board.pins.LED),
        },
      });
      const { tft, sensor, strip, led } = program.devices;
      program.spawn(async () => {
        if (!(await sensor.init()).ok) return;
        while (true) {
          const reading = await sensor.read();
          if (reading.ok) {
            const { temperatureC, pressurePa, humidityPct } = reading.value;
            log(\`\${temperatureC.toFixed(2)} C \${(pressurePa / 100).toFixed(1)} hPa \${humidityPct.toFixed(2)} %\`);
          } else {
            log(reading.error);
          }
          await sleep(sec(1));
        }
      });
      program.spawn(async () => {
        if (!(await tft.init()).ok) return;
        tft.canvas.fillRect(0, 0, tft.canvas.width, 4, rgb565(255, 0, 0));
        tft.canvas.pixel(1, 0, rgb565(0, 255, 0));
        await tft.flush();
      });
      program.spawn(async () => {
        led.setBrightness(0.25);
        strip.setHsv(1, 120, 1, 1);
        strip.setPixel(2, 1, 2, 3);
        strip.setPixel(program.state.outside, 9, 9, 9);
        await strip.show();
      });
    `;
    await execute("peripherals", "pico", { "main.ts": app });
  });

  const RADIOS = ["-DPANIO_USE_WIFI=1", "-DPANIO_USE_BLE=1"];

  test("joins Wi-Fi and exchanges HTTP requests", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, {
        state: { page: 7 as u8 },
        devices: {
          wifi: new Wifi(board.wifi, { rxBufferSize: 8, txBufferSize: 100, urlBufferSize: 40 }),
        },
      });
      const { wifi } = program.devices;
      program.on(wifi.connected, () => log("up "));
      program.on(wifi.disconnected, async () => {
        await sleep(ms(1));
        log("down ");
      });

      async function join(): Promise<bool> {
        const joined = await wifi.connect("home", \`secret-\${program.state.page}\`);
        if (!joined.ok) {
          log(\`\${joined.error} \`);
          return false;
        }
        log(\`\${joined.value.ip} \${joined.value.rssi} \${wifi.ip()} \${wifi.rssi()} \${wifi.isConnected()} \`);
        return true;
      }

      async function get(path: string): Promise<void> {
        const res = await wifi.httpGet(\`http://api.local/\${path}?page=\${program.state.page}\`);
        if (!res.ok) {
          log(\`\${path} \${res.error} \`);
        } else if (res.value.body === "ok") {
          log(\`\${path} \${res.value.status} \${res.value.length} \`);
        } else {
          log(res.value.body);
        }
      }

      program.spawn(async () => {
        while (!(await join())) {
          await sleep(ms(10));
        }
        await sleep(ms(10));
        await get("a");
        await sleep(ms(10));
        const posted = await wifi.httpPost(
          "http://api.local/v1",
          \`{"rssi":\${wifi.rssi()},"note":"a body longer than the 64 bytes that log() can format"}\`,
        );
        log(posted.ok && posted.value.body !== "ok" ? "created " : "failed ");
        await sleep(ms(10));
        await get("a-path-longer-than-the-url-buffer");
        await get("b");
        await wifi.disconnect();
        await get("c");
      });
      program.spawn(async () => {
        await sleep(ms(100));
        const echoed = await wifi.httpPost("http://api.local/v2", "", "application/json");
        log(echoed.ok ? "?" : echoed.error);
      });
      program.spawn(async () => {
        await sleep(ms(100));
        log((await wifi.connect("open")).ok ? "?" : " second ");
      });
    `;
    const files = { "main.ts": app.replace("type f32", "type bool, type f32") };
    const { dir, header } = await execute("wifi", "picow", files, RADIOS);
    expect(header).toContain("panio_WifiConnection_t");
    const unflagged = await run([
      "cc",
      ...["-std=c11", "-fsyntax-only", "-Iruntime/include", "-Iruntime/rt"],
      join(dir, "app.c"),
    ]);
    expect(unflagged.exitCode).not.toBe(0);
    expect(unflagged.stderr).toContain("PANIO_USE_WIFI=1");
  });

  test("serves typed BLE characteristics", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, {
        devices: {
          ble: new Ble(board.ble, {
            name: "panio",
            service: "181a",
            characteristics: {
              temp: { uuid: "2a6e", type: "f32", notify: true },
              count: { uuid: "0000FF01-0000-1000-8000-00805f9b34fb", type: "u32", service: "ff00" },
              led: { uuid: "ff02", type: "bool", write: true },
              msg: { uuid: "ff03", type: "text", read: false, write: true, maxLength: 100 },
              offset: { uuid: "ff04", type: "i32", write: true },
            },
          }),
        },
      });
      const { ble } = program.devices;
      const { temp, count, led, msg, offset } = ble.chars;

      function show(): void {
        log(\`\${temp.get()} \${count.get()} \${led.get()} \${offset.get()} [\${msg.get()}] \`);
      }

      program.on(ble.connected, () => log(ble.isConnected() ? "up " : "?"));
      program.on(ble.disconnected, () => log(ble.isConnected() ? "?" : "down "));
      program.on(led.write, (on) => log(\`led \${on} \${led.get()} \`));
      program.on(offset.write, (value) => log(\`offset \${value} \`));
      program.on(msg.write, (text) => {
        msg.set("ack");
        log(\`\${msg.get()} \${text} \`);
        switch (text) {
          case "stop":
            ble.stopAdvertising();
            break;
          default:
            log("? ");
        }
      });
      program.on(msg.write, async () => {
        await sleep(ms(5));
        log("later ");
      });

      program.spawn(async () => {
        show();
        const started = await ble.startAdvertising();
        log(started.ok ? "advertising " : started.error);
        temp.set(24.5);
        count.set(4_000_000_000);
        offset.set(-2);
        await sleep(ms(10));
        msg.set(\`\${temp.get()} degrees is a text longer than the 64 bytes that log() can format\`);
        show();
      });
    `;
    const { header } = await execute("ble", "esp32-c3", { "main.ts": app }, RADIOS);
    expect(header).not.toContain("} panio_ble_char_def_t;");
  });

  test("advertises without characteristics and reports why it could not", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, { devices: { ble: ${bleDevice("")} } });
      async function advertise(): Promise<void> {
        const started = await program.devices.ble.startAdvertising();
        if (started.ok) {
          log("ok ");
        } else {
          log(\`\${started.error} \`);
        }
      }
      program.spawn(async () => advertise());
      program.spawn(async () => advertise());
      program.every(ms(10), async () => advertise());
    `;
    await execute("beacon", "picow", { "main.ts": app }, RADIOS);
  });

  test("defines what the array behind a header needs, and nothing for unused arrays", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      const limits: f32[] = [NaN, Infinity];
      const names: string[] = ["low", "high"];
      const unused: readonly string[] = ["never"];
      function show(limits: readonly number[], names: readonly string[]): void {
        names.forEach((name, i) => log(\`\${name} \${limits[i] ?? 0} \`));
      }
      program.every(sec(1), () => {
        show(limits, names);
        log(\`\${unused.length}\`);
      });
    `;
    const { stdout } = await execute("arrays", "pico2", { "main.ts": app });
    expect(stdout).toStartWith("low NaN high Infinity 1");
  });

  /** Runs a module on Bun with @0xp/panio/std, in virtual time. */
  async function runInBun(path: string): Promise<string> {
    const simulator = new MockHal();
    const board = createBoard(simulator.hal, 2);
    await mock.module("@0xp/panio/board", () => ({ board }));
    await import(path);
    await simulator.advance(300);
    const pressed = simulator.drive(board.pins.GP15, false);
    await simulator.advance(600);
    const released = simulator.drive(board.pins.GP15, true);
    await simulator.advance(1100);
    await Promise.all([pressed, released]);
    return simulator.logs.join("");
  }

  test("drops writes past the end of an array that has room for them", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, { state: { xs: [] as u8[] } });
      program.watch("xs", (xs) => log(\`changed \${xs[0] ?? 0} \`));
      program.spawn(async () => {
        const { xs } = program.state;
        xs[0] = 5;
        await sleep(ms(5));
        log(\`\${xs.length} \${xs[0] ?? 99} \`);
        xs.push(1, 2);
        xs[0] = 7;
      });`;
    const { stdout } = await execute("arrays", "pico", { "main.ts": app });
    expect(stdout).toBe("0 99 changed 7 ");
  });

  test("resets the device when an array has no room left, and names the line", async () => {
    const app = `${PRELUDE}${"\n".repeat(70_000)}
      const program = new Program(board);
      const xs: u8[] = [];
      program.spawn(async () => {
        for (let i = 0; i < 3; i++) xs.push(i, i);
        log("done");
      });`;
    const line = app.split("\n").findIndex((text) => text.includes("push")) + 1;
    const build = async (harness: string, room: number) =>
      execute(harness, "pico", { "main.ts": app }, [], (source) => {
        const parts = source.split("&hdr_xs.length, 6,");
        expect(parts).toHaveLength(2);
        return parts.join(`&hdr_xs.length, ${room},`);
      });
    expect((await build("arrays", 6)).stdout).toBe("done");
    expect((await build("fault", 5)).stdout).toBe(
      `panio: array capacity exceeded at main.ts:${line}`,
    );
  });

  test("checks the room before every copy into an array", async () => {
    const copies: Readonly<Record<string, string>> = {
      map: "all.map((x) => x + 1)",
      filter: "all.filter((x) => x > 0)",
      slice: "all.slice(0)",
      concat: "all.concat([])",
      spread: "[...all]",
      splice: "all.splice(0)",
      "a returned local": "local()",
      "a returned copy": "copied(true)",
    };
    const runs = Object.entries(copies).map(async ([name, code]) => {
      const app = `${PRELUDE}
      const program = new Program(board);
      const all: u8[] = [1, 2, 3];
      function local(): u8[] { const own: u8[] = []; own.push(1, 2, 3); return own; }
      function copied(isAll: boolean): u8[] { const own = [...all]; if (isAll) return own; return []; }
      program.spawn(async () => { log("start "); const out: u8[] = ${code}; log(out.join()); });`;
      const { stdout } = await execute("fault", "pico", { "main.ts": app }, [], (source) => {
        const room = /(?<=(?:arr_|v_)out, 0, |\bhdr_out\.length, |v_out_header\.length, )3(?=, )/gu;
        expect(source).toMatch(room);
        return source.replaceAll(room, "2");
      });
      return [name, stdout.replace(/\d+$/u, "line")];
    });
    const fault = "start panio: array capacity exceeded at main.ts:line";
    expect(await Promise.all(runs)).toEqual(Object.keys(copies).map((name) => [name, fault]));
  });

  /** C leaves the order open, and the host compiler happens to pick the one of JavaScript. */
  test("evaluates a position before the length that it changes", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      const xs: u8[] = [9, 8, 1, 1, 2, 2, 1];
      program.spawn(async () => {
        log(\`\${xs[xs.pop()!] ?? 77} \`);
        log(\`\${xs.at(xs.pop()!) ?? 77} \`);
        log(\`\${xs.indexOf(1, xs.pop()!)} \`);
        log(\`\${xs.includes(1, xs.pop()!)} \`);
        log(\`\${xs.length}\`);
      });`;
    const { stdout, dir } = await execute("arrays", "pico", { "main.ts": app });
    expect(stdout).toBe("8 1 2 true 3");
    const source = await Bun.file(join(dir, "app.c")).text();
    expect(source).toMatch(/, v_at\w* < hdr_xs\.length/u);
    expect(source).toMatch(/panio_at\(v_\w+, hdr_xs\.length\)/u);
    expect(source).toMatch(/panio_start_index\(v_\w+, hdr_xs\.length\)/u);
  });

  test("keeps integer array results separate from fractional calls", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      function countTo(n: i32, step = 1): number[] {
        const xs: number[] = [];
        for (let i = 1; i <= n && xs.length < 3; i++) xs.push(i * step);
        return xs;
      }
      program.spawn(async () => {
        const few: i32[] = countTo(1);
        const many = countTo(9, 0.5);
        log(\`\${few[0]!} \${many[2]!}\`);
      });`;
    const { stdout } = await execute("arrays", "pico", { "main.ts": app });
    expect(stdout).toBe("1 1.5");
  });

  test("uses each array method's defaults for missing optional positions", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      function range(start?: i32, end?: i32): void {
        const xs = [1, 2, 3];
        const part = xs.slice(start, end);
        xs.fill(9, start, end);
        log(\`\${part.length} \${xs[0]!}\${xs[1]!}\${xs[2]!} \`);
        xs.splice(start!, end);
        log(\`\${xs.length} \`);
      }
      program.spawn(async () => {
        range();
        range(1, -1);
        range(0, 0);
        range(1, 2);
      });`;
    const { stdout } = await execute("arrays", "pico", { "main.ts": app });
    expect(stdout).toBe("3 999 3 1 193 3 0 123 3 1 193 1 ");
  });

  test("compares SRAM headers when unshift can spread itself or a flash table", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      const table: readonly u8[] = [3, 4];
      const xs: u8[] = [1, 2];
      function prepend(to: u8[], from: readonly u8[]): void { to.unshift(...from); }
      program.spawn(async () => {
        prepend(xs, xs);
        prepend(xs, table);
        for (const x of xs) log(\`\${x}\`);
      });`;
    const { stdout, dir } = await execute("arrays", "arduino-nano", { "main.ts": app });
    expect(stdout).toBe("341212");
    const source = await Bun.file(join(dir, "app.c")).text();
    expect(source).toContain("(const void *)v_from == (const void *)v_to");
  });

  test("logs the same in C as in JavaScript", async () => {
    const path = join(ROOT, "test/compiler/language.ts");
    const main = await Bun.file(path).text();
    const files = {
      "main.ts": main.slice(main.indexOf("\n")),
      "shapes.ts": await Bun.file(join(ROOT, "test/compiler/shapes.ts")).text(),
    };
    const { stdout } = await execute("language", "pico", files);
    expect(stdout.split("\n")).toEqual((await runInBun(path)).split("\n"));
  });

  test("checks conditions in C as in JavaScript", async () => {
    const path = join(ROOT, "test/compiler/conditions.ts");
    const main = await Bun.file(path).text();
    const files = { "main.ts": main.slice(main.indexOf("\n")) };
    const expected = (await runInBun(path)).split("\n");
    const { stdout } = await execute("language", "pico", files);
    expect(stdout.split("\n")).toEqual(expected);
  });

  const SCRIPTS = ["arrays", "array-results", "numbers", "optional-fields"];

  test.each(SCRIPTS)("runs %s.ts in C as in JavaScript", async (name) => {
    const path = join(ROOT, `test/compiler/${name}.ts`);
    const main = await Bun.file(path).text();
    const files = { "main.ts": main.slice(main.indexOf("\n")) };
    const expected = (await runInBun(path)).split("\n");
    const [pico, nano] = await Promise.all([
      execute("arrays", "pico", files),
      execute("arrays", "arduino-nano", files),
    ]);
    expect(pico.stdout.split("\n")).toEqual(expected);
    expect(nano.stdout.split("\n")).toEqual(expected);
  });

  const SANITIZERS = ["-fsanitize=address,undefined", "-fno-sanitize-recover=all"];

  async function executeOnHeap(harness: string, board: BoardId, files: Files, heapBytes: number) {
    return execute(harness, board, files, SANITIZERS, undefined, heapBytes);
  }

  async function checkHeapApp(body: string, expected: string, defines: string[] = []) {
    const program = body.includes("new Program") ? "" : "const program = new Program(board);";
    const files = { "main.ts": PRELUDE + program + body };
    const flags = [...SANITIZERS, ...defines];
    const { dir, stdout, memory } = await execute(
      "array-heap",
      "pico",
      files,
      flags,
      undefined,
      4096,
      "test/compiler/malloc-heap.c",
    );
    expect(stdout).toBe(expected);
    return { memory, source: await Bun.file(join(dir, "app.c")).text() };
  }

  test("builds a kept join without a formatting buffer in a tight heap", async () => {
    const separator = "-".repeat(29);
    const app = `${PRELUDE}
      const program = new Program(board);
      program.spawn(async () => {
        const s = [1, 2].join("${separator}");
        log(s);
      });`;
    const { stdout } = await executeOnHeap("array-heap", "pico", { "main.ts": app }, 48);
    expect(stdout).toBe(`1${separator}2`);
  });

  test("adds to a string without room for a copy of it, unless something else holds it", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, { state: { kept: "" as string } });
      program.spawn(async () => {
        let text = "";
        for (let i = 0; i < 60; i++) text += \`\${i % 10}23456789\`;
        log(\`\${text.length} \`);
        text = "é";
        text += \`\${text.length}\`;
        const before = text;
        text += "b";
        program.state.kept = text;
        text += "c";
        text += text;
        log(\`\${before} \${program.state.kept} \${text}\`);
        program.state.kept = "";
      });`;
    const { stdout } = await executeOnHeap("array-heap", "pico", { "main.ts": app }, 900);
    expect(stdout).toBe("540 é1 é1b é1bcé1bc");
  });

  /** Ends the line after each call, as the HALs do. */
  function endLines(source: string): string {
    const include = '#include "panio_gen.h"';
    const log = '(panio_hal_uart_log(msg), panio_hal_uart_log("\\n"))';
    return source.replace(include, `${include}\n#define panio_hal_uart_log(msg) ${log}`);
  }

  test("logs a message with strings and lists in one line, however long it is", async () => {
    const dashes = "-".repeat(70);
    const app = `${PRELUDE}
      const program = new Program(board, { state: { name: "a" as string, on: true } });
      program.spawn(async () => {
        const words = ["x", "y"];
        program.state.name = \`n\${words.length}\`;
        const { name } = program.state;
        const long = [1, 2, 3, 4, 5].map((n) => \`\${n}${dashes}é\`).join("");
        log(\`<\${name}> \${words.join("|")} \${program.state.on}\`);
        log(words.join());
        log(\`\${name}\${long}\${name}\`);
        words.push(...words, long);
        log(words.join(" "));
        program.state.name = "";
      });`;
    const checked = "test/compiler/malloc-heap.c";
    const run = (heapBytes: number, allocator?: string) =>
      execute("array-heap", "pico", { "main.ts": app }, SANITIZERS, endLines, heapBytes, allocator);
    const long = [1, 2, 3, 4, 5].map((n) => `${n}${dashes}é`).join("");
    const lines = ["<n2> x|y true", "x,y", `n2${long}n2`, `x y x y ${long}`, ""];
    expect((await run(8192, checked)).stdout.split("\n")).toEqual(lines);
    // The heap has room for the strings, but not for a copy in a message.
    const full = (await run(1300)).stdout;
    expect(full.replaceAll("\n", "")).toBe(lines.join(""));
    expect(full).toStartWith("<n2> x|y true\nx,y\n");
    expect(full.split("\n").length).toBeGreaterThan(lines.length);
  });

  test("sends a long message of core 1 in pieces, as only core 0 can use the heap", async () => {
    const pad = "x".repeat(200);
    const app = `${PRELUDE}
      const program = new Program(board, { state: { n: 7, kept: "" as string } });
      program.spawn1(async () => { const { n } = program.state; log(\`${pad}\${n}${pad}\${n}\`); });
      program.spawn(async () => {
        program.state.kept = \`${pad}\${program.state.n}\`;
        log(\`\${program.state.kept}${pad}\`);
        program.state.kept = "";
      });`;
    const flags = [...SANITIZERS, "-DPANIO_CORES=2"];
    const files = { "main.ts": app };
    const { stdout } = await execute("array-heap", "pico", files, flags, endLines, 4096);
    const [first = "", second = "", ...others] = stdout.split("\n");
    expect(first.length).toBeLessThan(256);
    expect(first + second).toBe(`${pad}7${pad}7`);
    expect(others).toEqual([`${pad}7${pad}`, ""]);
  });

  test.each([
    ["a nested template", '${n > 1 ? `${PAD}${n}` : "none"}'],
    ["a function", "${more(n)}"],
    ["a function that gives a number", "${more(n).length}"],
    ["a joined array", "${[...xs, ...xs].map((x) => x + n).join()}"],
  ])("leaves the heap to %s behind a long string of a message", async (_, part) => {
    const app = `${PRELUDE}
      const PAD = "${"abcdefghij".repeat(25)}";
      const program = new Program(board, { state: { n: 2 } });
      function more(n: i32): string { return \`\${PAD}\${n}\`; }
      program.spawn(async () => {
        const { n } = program.state;
        const xs: i32[] = [];
        for (let i = 0; i < n * 4; i++) xs.push(i);
        const a = \`\${PAD}\${n}\`;
        log(\`\${a} \${a} ${part}\`);
        log("end");
      });`;
    const heaps = [900, 1000, 1100];
    const runs = heaps.map((bytes) =>
      executeOnHeap("array-heap", "pico", { "main.ts": app }, bytes),
    );
    for (const { stdout } of await Promise.all(runs)) {
      expect(stdout).toEndWith("end");
    }
  });

  test.each([
    ["arduino-nano", "without a heap", 63, undefined],
    ["pico", "without a heap", 255, undefined],
    ["pico", "that takes nothing of a small heap", 255, 300],
  ] as const)("fills a line of a log on a %s, %s", async (board, _, bytes, heapBytes) => {
    const cases = ["a", "é", "€", "😀"].map((last) => {
      const start = "x".repeat(bytes - 6 - Buffer.byteLength(last));
      return { start, last };
    });
    const logs = cases.flatMap(({ start, last }) => [
      `log(\`${start}\${n}${last}\`);`,
      `log(\`${start}x\${n}${last}\`);`,
    ]);
    const kept = "program.state.kept = `n${n}`; program.state.kept = '';";
    const app = `${PRELUDE}
      const program = new Program(board, { state: { n: 123456, kept: "" as string } });
      program.spawn(async () => {
        const { n } = program.state;
        ${heapBytes === undefined ? "" : kept}
        ${logs.join("\n")}
      });`;
    const harness = heapBytes === undefined ? "arrays" : "array-heap";
    const { stdout } = await execute(harness, board, { "main.ts": app }, [], endLines, heapBytes);
    const lines = cases.flatMap(({ start, last }) => [
      `${start}123456${last}`,
      `${start}x123456`,
      last,
    ]);
    expect(stdout.split("\n")).toEqual([...lines, ""]);
  });

  test("goes on in the next line if only a function that nothing calls builds strings", async () => {
    const pad = "x".repeat(254);
    const app = `${PRELUDE}
      const program = new Program(board, { state: { n: 12 } });
      export function name(n: i32): string { return \`n\${n}\`; }
      program.spawn(async () => { const { n } = program.state; log(\`${pad}\${n}\`); });`;
    const files = { "main.ts": app };
    const { stdout, dir } = await execute("arrays", "pico", files, [], endLines, 4096);
    expect(stdout).toBe(`${pad}1\n2\n`);
    expect(await Bun.file(join(dir, "app.c")).text()).not.toContain("panio_heap_try_alloc");
  });

  test.each([
    ["pico", 250],
    ["arduino-nano", 60],
  ] as const)(
    "sends nothing of a long message on a %s before a later part has logged",
    async (board, length) => {
      const start = "x".repeat(length);
      const app = `${PRELUDE}
        const program = new Program(board, { state: { n: 123456 } });
        function bump(): i32 { log("BUMP"); return 7; }
        program.spawn(async () => {
          const { n } = program.state;
          log(\`${start}\${n} \${bump()}\`);
        });`;
      const { stdout } = await execute("arrays", board, { "main.ts": app });
      expect(stdout).toBe(`BUMP${start}123456 7`);
    },
  );

  test("logs a symbol that nothing in the program creates", async () => {
    const app = `${PRELUDE}
      interface Setup { mode?: "on" | "off" }
      const program = new Program(board);
      program.spawn(async () => {
        const setup: Setup = {};
        if (setup.mode !== undefined) log(\`mode=\${setup.mode}\`);
        log("end");
      });`;
    expect((await execute("arrays", "pico", { "main.ts": app })).stdout).toBe("end");
  });

  test("keeps the buffer of a message small when names of symbols are long", async () => {
    const name = "a".repeat(200);
    const app = `${PRELUDE}
      type Mode = "off" | "${name}";
      const program = new Program(board, { state: { mode: "off" as Mode } });
      program.spawn(async () => {
        program.state.mode = "${name}";
        const { mode } = program.state;
        log(\`\${mode} \${mode} \${mode}\`);
      });`;
    const { stdout, dir } = await execute("arrays", "arduino-nano", { "main.ts": app });
    expect(stdout).toBe(`${name} ${name} ${name}`);
    const source = await Bun.file(join(dir, "app.c")).text();
    expect(source.match(/char chars\[[^\]]*\]/gu)).toContain("char chars[64]");
  });

  test.each(["pico", "arduino-nano"] as const)(
    "logs all of a message on a %s without a heap",
    async (board) => {
      const app = `${PRELUDE}
        const program = new Program(board, { state: { n: -123456, name: "a" as "a" | "longer" } });
        const xs = [1, 20, 300];
        program.spawn(async () => {
          const { n } = program.state;
          log(\`[\${xs.join()}] \${n}\`);
          log(\`\${n} \${n} \${n} \${n} \${n} \${n} \${n}\`);
          log(\`\${xs.join("€€€€€€€€€€€€€")}\${n}\`);
          log(\`\${program.state.name} \${n / 1000}\`);
        });`;
      const { stdout } = await execute("arrays", board, { "main.ts": app }, [], endLines);
      const lines = [
        "[1,20,300] -123456",
        Array.from({ length: 7 }, () => "-123456").join(" "),
        `${[1, 20, 300].join("€€€€€€€€€€€€€")}-123456`,
        "a -123.456",
      ];
      const [first, , , last] = lines;
      if (board === "pico") {
        expect(stdout).toBe(`${lines.join("\n")}\n`);
      } else {
        expect(stdout.replaceAll("\n", "")).toBe(lines.join(""));
        expect(stdout).toStartWith(`${first}\n`);
        expect(stdout).toEndWith(`\n${last}\n`);
        expect(stdout.split("\n").every((line) => Buffer.byteLength(line) < 64)).toBe(true);
        expect(stdout).not.toContain("\uFFFD");
      }
    },
  );

  test("returns a changed copy of a struct before it gives a local string back", async () => {
    await checkHeapApp(
      `
      interface Point { x: i32; y: i32 }
      const program = new Program(board, { state: { y: 5 } });
      function origin(): Point { return { x: 1, y: program.state.y }; }
      function move(x: i32): Point {
        const label = \`x\${x}\`;
        if (label.length > 9) return origin();
        return { ...origin(), x };
      }
      program.spawn(async () => {
        const { x, y } = move(3);
        log(\`\${x} \${y}\`);
      });`,
      "3 5",
    );
  });

  test("keeps inserted strings and rows through discarded splice removals", async () => {
    await checkHeapApp(
      `
      program.spawn(async () => {
        const words = [[1, 2].join("-"), "b"];
        words.splice(0, 2, words[0]!);
        const m = [[3], [4]];
        m.splice(0, 2, m[0]!);
        log(\`\${words.join()} \${m[0]!.join()}\`);
      });`,
      "1-2 3",
    );
  });

  test("keeps managed arguments while later arguments overwrite their source", async () => {
    await checkHeapApp(
      `
      function replace(xs: string[]): i32 { xs[0] = "gone"; return 0; }
      function next(xs: string[]): string { replace(xs); return "next"; }
      program.spawn(async () => {
        const xs = [[1, 2].join("-"), "1-2"];
        const words = ["x", "y"];
        words.fill(xs.at(0)!, replace(xs));
        log(\`\${words.join()} \`);
        xs[0] = [3, 4].join("");
        words.unshift(xs.at(0)!, next(xs));
        log(\`\${words.join()} \`);
        xs[0] = [3, 4].join("");
        log(\`\${words.includes(xs.at(0)!, replace(xs))} \`);
        xs[0] = [3, 4].join("");
        log(\`\${words.indexOf(xs.at(0)!, replace(xs))} \`);
        xs[0] = [3, 4].join("");
        log(\`\${[1, 2].join(xs[0])} \${replace(xs)}\`);
      });`,
      "1-2,1-2 34,next,1-2,1-2 true 0 1342 0",
    );
  });

  test("keeps an optional field while its callee empties the array that has it", async () => {
    await checkHeapApp(
      `
      interface Item { label?: string }
      const items: Item[] = [];
      function fill() { items.push({ label: [1, 2].join("-") }); }
      function show(label: string | undefined): string {
        items.length = 0;
        return [label ?? "none", "now"].join(" ");
      }
      async function wait(label: string | undefined): Promise<string> {
        items.length = 0;
        await sleep(ms(1));
        return [label ?? "none", "late"].join(" ");
      }
      program.spawn(async () => {
        fill();
        log(\`\${show(items[0]?.label)} \`);
        fill();
        log(\`\${show(items[0]!.label)} \`);
        fill();
        log(\`\${await wait(items[0]?.label)} \`);
        fill();
        log(\`\${await wait(items[0]!.label)}\`);
      });`,
      "1-2 now 1-2 now 1-2 late 1-2 late",
    );
  });

  test("evaluates string updates once even past the end of an array", async () => {
    await checkHeapApp(
      `
      const program = new Program(board, { state: { at: 9 as u8 } });
      function suffix(): string { log("called "); return "!"; }
      program.spawn(async () => {
        const words = ["a"];
        let at = program.state.at;
        words[at] += suffix();
        at = 0;
        words[at] += suffix();
        log(\`\${words.join()}\`);
      });`,
      "called called a!",
    );
  });

  test("keeps independent arrays in results and ok payloads across a pause", async () => {
    await checkHeapApp(
      `
      type U = { kind: "a"; s: string; xs: i32[] } | { kind: "b" };
      function make(n: i32): Result<i32[], "empty"> { return ok([n, 2]); }
      async function boxed(): Promise<Result<U, "empty">> {
        await sleep(ms(1));
        return ok({ kind: "a", s: [1, 2].join("-"), xs: [3, 4] });
      }
      program.spawn(async () => {
        const a = make(1);
        const b = make(9);
        const c = await boxed();
        await sleep(ms(1));
        if (isOk(a) && isOk(b)) log(\`\${a.value.join()} \${b.value.join()} \`);
        if (isOk(c) && c.value.kind === "a") log(\`\${c.value.s} \${c.value.xs.join()}\`);
      });`,
      "1,2 9,2 1-2 3,4",
    );
  });

  test("keeps arrays in optional returns, assignments, arguments and branches", async () => {
    await checkHeapApp(
      `
      function make(n: i32): i32[] | undefined {
        const xs = [n];
        return xs;
      }
      function select(n: i32): i32[] | undefined { return n > 0 ? [n] : undefined; }
      function first(xs: i32[] | undefined): i32 { return xs?.[0] ?? 0; }
      program.spawn(async () => {
        let local: i32[] | undefined = [3];
        const a = make(1);
        const b = make(2);
        const c = select(5);
        await sleep(ms(1));
        log(\`\${first(a)} \${first(b)} \${first(local)} \`);
        local = [4];
        log(\`\${first(local)} \${first(c)} \${first(select(0))} \${first([6])}\`);
      });`,
      "1 2 3 4 5 0 6",
    );
  });

  test("keeps strings and arrays in optional fields, and gives them back", async () => {
    await checkHeapApp(
      `
      interface Item { id: i32; name?: string; xs?: i32[]; next?: { note?: string } }
      const program = new Program(board);
      const kept: Item[] = [{ id: 0 }];
      const text = (n: i32): string => [n, n].join("-");
      function make(id: i32): Item {
        const name = text(id);
        return id > 1 ? { id, name, xs: [id] } : { id };
      }
      const merge = (a: Item, b: Partial<Item>): Item => ({ ...a, ...b });
      function show(item: Item): void {
        const { name, xs } = item;
        const count = xs ? xs.length : -1;
        log(\`\${item.id} \${name ?? "-"} \${count} \${xs?.[0] ?? 0} \${item.next?.note ?? "end"} \`);
      }
      program.spawn(async () => {
        const items = [make(1), make(2)];
        const note = text(9);
        items.push(merge(items[1]!, { xs: [7, 8], next: { note } }));
        const own: Item = { id: 4 };
        own.name = text(4);
        own.name += "!";
        await sleep(ms(1));
        for (const item of items) show(item);
        const last = items.pop();
        if (last?.xs) log(\`\${last.xs.length} \${last.xs[1]!} \`);
        if (last) kept[0] = last;
        const name = text(5);
        kept[0] = merge(kept[0]!, { name });
        show(kept[0]!);
        log(\`\${own.name} \${kept[0]?.next?.note?.length ?? 0} \`);
        kept[0] = { id: 0 };
        log(kept[0]?.name === undefined ? "gone" : "kept");
      });`,
      "1 - -1 0 end 2 2-2 1 2 end 2 2-2 2 7 9-9 2 8 2 5-5 2 7 9-9 4-4! 3 gone",
    );
  });

  test.each([1, 2])("reads string state with %i core(s)", async (cores) => {
    await checkHeapApp(
      `
      const program = new Program(board, { state: { mode: "idle" as string } });
      program.${cores === 2 ? "spawn1" : "spawn"}(async () => { program.state.mode = "ready"; });
      program.spawn(async () => {
        const rows: i32[][] = [[1]];
        log(\`\${program.state.mode} \${rows[0]!.join()}\`);
      });`,
      "ready 1",
      [`-DPANIO_CORES=${cores}`],
    );
  });

  test("keeps built strings in filled arrays and defaults absent join separators", async () => {
    await checkHeapApp(
      `
      function join(sep: string | undefined): void { log([1, 2].join(sep)); }
      program.spawn(async () => {
        const words = new Array<string>(3).fill([1, 2].join("-"));
        const seps: string[] = ["", "/"];
        log(words.join(" "));
        for (let i = 0; i < 3; i += 1) { log(" "); join(seps.pop()); }
      });`,
      "1-2 1-2 1-2 1/2 12 1,2",
    );
  });

  test("treats a present empty row as truthy and a missing row as false", async () => {
    await checkHeapApp(
      `
      program.spawn(async () => {
        const m: i32[][] = [[]];
        const popped = m.pop();
        if (popped) log(\`row \${popped.length}\`);
        if (m.pop()) log("unexpected");
      });`,
      "row 0",
    );
  });

  test.each(["flash", "heap"])(
    "preserves %s strings narrowed by find and filter predicates",
    async (storage) => {
      const first = storage === "heap" ? '["a", "1"].join("")' : '"a1"';
      await checkHeapApp(
        `
      program.spawn(async () => {
        let ws: string[] = [${first}, "b", "a1"];
        const found = ws.find((w) => w === "a1");
        const missing = ws.find((w) => w === "z") ?? "none";
        const fallback = ws.find((w) => w === "x") ?? ws[1]!;
        const selected = ws.filter((w) => w === "a1");
        const either = ws.filter((w) => w === "a1" || w === "b");
        ws.length = 0;
        await sleep(ms(1));
        log(\`\${found ?? "none"} \${missing} \${fallback} \${selected.join("/")} \${either.join()}\`);
      });`,
        "a1 none b a1/a1 a1,b,a1",
      );
    },
  );

  test("creates fresh arrays inside nested parameter defaults", async () => {
    await checkHeapApp(
      `
      interface Box { nums: i32[] }
      function show(xs: i32[][] = [[1, 2]]): void { log(\`\${xs[0]!.pop()!}\`); }
      function read(b: Box = { nums: [3, 4] }): void { log(\`\${b.nums.pop()!}\`); }
      program.spawn(async () => { show(); read(); await sleep(ms(1)); show(); read(); });`,
      "2424",
    );
  });

  test("reads narrowed fields whose tags have colliding C identifiers", async () => {
    await checkHeapApp(
      `
      type U = { kind: "a-b"; v: i32; xs: i32[] } | { kind: "a_2db"; v: f32 };
      program.spawn(async () => {
        const events: U[] = [{ kind: "a-b", v: 1, xs: [2] }, { kind: "a_2db", v: 1.5 }];
        for (const e of events) {
          if (e.kind === "a-b") log(\`\${e.v} \${e.xs.join()} \`);
          else log(\`\${e.v}\`);
        }
      });`,
      "1 2 1.5",
    );
  });

  test("stores fractional discriminants through variant and union conversions", async () => {
    await checkHeapApp(
      `
      type Point = { kind: 1.5; xs: i32[] };
      type U = { kind: 0; y: i32 } | Point | { kind: 0.5; z: i32 };
      function show(p: Point): void { log(\`\${p.kind} \${p.xs.join()}\`); }
      program.spawn(async () => {
        const p: Point = { kind: 1.5, xs: [3] };
        const items: U[] = [{ kind: 0, y: 1 }, { kind: 0.5, z: 2 }, p];
        for (const item of items) {
          if (item.kind === 1.5) show(item);
          else log(\`\${item.kind} \`);
        }
      });`,
      "0 0.5 1.5 3",
    );
  });

  test("runs array-heap.ts in C as in JavaScript, and gives all memory back", async () => {
    const path = join(ROOT, "test/compiler/array-heap.ts");
    const main = await Bun.file(path).text();
    const files = { "main.ts": main.slice(main.indexOf("\n")) };
    const expected = (await runInBun(path)).split("\n");
    const [pico, nano] = await Promise.all([
      executeOnHeap("array-heap", "pico", files, 4096),
      executeOnHeap("array-heap", "arduino-nano", files, 1024),
    ]);
    expect(pico.stdout.split("\n")).toEqual(expected);
    expect(nano.stdout.split("\n")).toEqual(expected);
  });

  const FLASH_AT = "0x40000000";
  const FAR_FLASH = `#include "panio_gen.h"
#undef PANIO_STR
#undef PANIO_LOG_FLASH
#define PANIO_STR(s) ((const char *)(s) + ${FLASH_AT})
#define READ_TEXT(p) (*((const uint8_t *)(p) - ${FLASH_AT}))
#define PANIO_LOG_FLASH(p) panio_hal_uart_log((p) - ${FLASH_AT})`;

  /** Moves texts in flash to addresses that only code for reading flash can use, as on AVR. */
  function separateFlash(source: string): string {
    return source
      .replace('#include "panio_gen.h"', FAR_FLASH)
      .replaceAll(/PANIO_READ_U8\((?!&)/gu, "READ_TEXT(")
      .replaceAll(/\{(?<text>text_\d+), /gu, `{(const char *)$<text> + ${FLASH_AT}, `);
  }

  test("runs array-rich.ts in C as in JavaScript, and gives all memory back", async () => {
    const path = join(ROOT, "test/compiler/array-rich.ts");
    const main = await Bun.file(path).text();
    const files = { "main.ts": main.slice(main.indexOf("\n")) };
    const expected = (await runInBun(path)).split("\n");
    const checked = "test/compiler/malloc-heap.c";
    const runs = await Promise.all([
      executeOnHeap("array-heap", "pico", files, 8192),
      execute("array-heap", "pico", files, SANITIZERS, undefined, 8192, checked),
      execute(
        "array-heap",
        "arduino-nano",
        files,
        [...SANITIZERS, "-Wno-array-bounds"],
        separateFlash,
        1024,
        checked,
      ),
    ]);
    for (const { stdout } of runs) {
      expect(stdout.split("\n")).toEqual(expected);
    }
  });

  test("reads zeros and empty arrays at positions that are out of range", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, { state: { at: 9 as u8 } });
      type Event = { kind: "path"; path: i32[]; name: string } | { kind: "click"; x: i32 };
      interface Row { name: string; cells: i32[] }
      program.spawn(async () => {
        const { at } = program.state;
        const matrix = [[1], [2]];
        const rows: Row[] = [{ name: "a", cells: [1] }];
        const events: Event[] = [{ kind: "click", x: 5 }];
        for (const x of matrix[at]!) log(\`\${x}\`);
        log(\`\${matrix[at]!.length} \${matrix[at]![0]!} \${matrix[at]![at] ?? -1} \`);
        log(\`\${rows[at]!.cells.length} [\${rows[at]!.name}] \`);
        const e = events[at]!;
        if (e.kind === "path") log(\`\${e.path.length} [\${e.name}]\`);
      });`;
    const { stdout } = await executeOnHeap("array-heap", "pico", { "main.ts": app }, 1024);
    expect(stdout).toBe("0 0 -1 0 [] 0 []");
  });

  test("needs neither a heap nor string structs for texts that are only logged", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, { state: { mode: "idle" as string } });
      const words = ["a", "b"];
      program.spawn(async () => {
        program.state.mode = words[1]!;
        log(\`\${words.join("-")} \` + program.state.mode + \` \${"abc".length}\`);
      });`;
    const { stdout, header } = await execute("arrays", "arduino-nano", { "main.ts": app });
    expect(stdout).toBe("a-b b 3");
    expect(header).not.toMatch(/panio_string_t|panio_heap/u);
  });

  test("runs recursion with only fixed local arrays on the heap", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      function sum(n: i32): i32 {
        const xs = [n];
        if (n === 0) return 0;
        const rest = sum(n - 1);
        return rest + xs[0]!;
      }
      program.spawn(async () => log(\`\${sum(3)}\`));`;
    const { stdout } = await executeOnHeap("array-heap", "pico", { "main.ts": app }, 512);
    expect(stdout).toBe("6");
  });

  test("uses empty strings for map slots skipped when the receiver shrinks", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      interface Tag { name: string; id: i32 }
      program.spawn(async () => {
        let xs: string[] = ["a", "b", "c"];
        const words = xs.map((x, i) => { if (i === 0) xs.pop(); return x; });
        const tags: Tag[] = xs.map((x) => { xs.pop(); return { name: x, id: 1 }; });
        log(\`\${words.length}:\${words[0]!}:\${words[2]!} \`);
        log(\`\${tags.length}:\${tags[0]!.name}:\${tags[1]!.name}:\${tags[1]!.id}\`);
      });`;
    const { stdout } = await executeOnHeap("array-heap", "pico", { "main.ts": app }, 512);
    expect(stdout).toBe("3:a: 2:a::0");
  });

  test("keeps a compatible array at the size of its annotated loop variable", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      program.spawn(async () => {
        const values: number[] = [255];
        for (let xs: u8[] = values; xs.length > 0; xs.pop()) {
          await sleep(ms(1));
          log(\`\${xs[0]!}\`);
        }
      });`;
    const { stdout, memory } = await executeOnHeap("array-heap", "pico", { "main.ts": app }, 256);
    expect(stdout).toBe("255");
    expect(memory?.arrays).toContainEqual(
      expect.objectContaining({ name: "values", element: "u8" }),
    );
  });

  test("drops a promised array pointer returned by an inline void handler", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      async function make(): Promise<i32[]> {
        let xs: i32[] = [1];
        await sleep(ms(1));
        log("made");
        return xs;
      }
      program.spawn((() => make()) as unknown as () => Promise<void>);`;
    const { stdout } = await executeOnHeap("array-heap", "pico", { "main.ts": app }, 256);
    expect(stdout).toBe("made");
  });

  test.each([
    [
      "an object property at boot",
      `function logPoint(point: { len: i32 }): void { log(\`\${point.len}\`); }
      logPoint({ len: make(3).length });`,
      "3",
    ],
    [
      "a for initializer and incrementor before the next pause",
      `program.spawn(async () => {
        for (let i = make(1).length; ; i += make(2).length) {
          log(\`\${i}\`);
          await sleep(ms(700));
        }
      });`,
      "135",
    ],
    [
      "a switch subject and case tests before the branch pauses",
      `program.spawn(async () => {
        switch (make(2).length) {
          case make(1).length:
          case make(2).length:
            log("hit");
            await sleep(ms(3000));
            break;
          default: log("miss");
        }
      });`,
      "hit",
    ],
  ])("drops heap temporaries in %s", async (_, body, expected) => {
    const app = `${PRELUDE}
      const program = new Program(board);
      function make(n: i32): i32[] {
        const xs: i32[] = [];
        while (xs.length < n) xs.push(1);
        return xs;
      }
      ${body}`;
    const { stdout } = await executeOnHeap("array-heap", "pico", { "main.ts": app }, 512);
    expect(stdout).toBe(expected);
  });

  test("gives back the arrays that handlers return", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, { state: { n: 0 as i32, kept: [1] as i32[] } });
      const idle: i32[] = [0];
      function open(): i32[] {
        const xs: i32[] = [];
        while (xs.length < program.state.n) xs.push(xs.length);
        log(\`\${xs.length} \`);
        return xs;
      }
      function either(): i32[] {
        program.state.n += 1;
        if (program.state.n > 2) return program.state.kept;
        return [program.state.n];
      }
      async function later(): Promise<i32[]> {
        const xs = either();
        await sleep(ms(1));
        program.state.kept = xs;
        return xs;
      }
      program.every(ms(400), open as () => void);
      program.every(ms(550), either as () => void);
      program.every(ms(700), later as () => void);
      program.spawn(async () => { await sleep(ms(1900)); program.state.kept = idle; });`;
    const { stdout } = await executeOnHeap("array-heap", "pico", { "main.ts": app }, 1024);
    expect(stdout).toBe("0 2 3 4 5 ");
  });

  test("names the line of an array that the heap has no room for", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      const xs: u32[] = [];
      program.every(ms(1), () => {
        xs.push(1);
      });`;
    const line = app.split("\n").findIndex((text) => text.includes("push")) + 1;
    const { stdout } = await executeOnHeap("fault", "pico", { "main.ts": app }, 200);
    expect(stdout).toMatch(
      new RegExp(
        `^panio: out of heap at main.ts:${line} \\(need \\d+B, used \\d+/\\d+B, peak \\d+B\\)$`,
        "u",
      ),
    );
  });

  test("links the allocator only for arrays that need it", async () => {
    const app = (body: string) => ({
      "main.ts": `${PRELUDE}
      const program = new Program(board);
      const xs: i32[] = [];
      program.every(ms(5), () => { ${body} });`,
    });
    const bounded = app("if (xs.length < 4) xs.push(1);");
    const open = app("xs.push(1);");
    const [without, unused, used] = await Promise.all([
      compile("arduino-nano", bounded),
      compile("arduino-nano", bounded, 256),
      compile("arduino-nano", open, 256),
    ]);
    expect(without.output?.source).not.toContain("panio_heap");
    expect(without.output?.header).not.toContain("panio_heap");
    expect(unused.output).toEqual(without.output);
    expect(unused.memory?.heapBytes).toBe(0);
    expect(used.output?.source).toMatch(
      /void panio_app_init\(void\) \{\n +panio_heap_init\(g_heap, sizeof g_heap\);/u,
    );
    expect(used.memory).toMatchObject({
      heapBytes: 256,
      arrays: [{ name: "xs", element: "i32", length: 0, storage: "heap", bytes: 0 }],
    });
    const bytes = used.memory?.items.map((item) => item.bytes) ?? [];
    expect(used.memory?.totalSramBytes).toBe(bytes.reduce((sum, item) => sum + item, 0));
  });

  /* ---- Arrays without needless moves and copies ---- */

  test("shifts a queue without moving its elements, whatever else uses it", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, { state: { recent: [7, 8] as u8[] } });
      const queue: i32[] = [1, 2, 3];
      function turn(xs: i32): i32 {
        const old = queue.shift() ?? 0;
        if (queue.length < 3) queue.push(xs);
        return old;
      }
      function startOver(i: i32): void {
        const fresh: i32[] = [i, 5];
        log(\`\${fresh.shift()!}\${fresh[0]!}\`);
      }
      program.watch("recent", () => log(\`<\${program.state.recent.join()}>\`));
      program.spawn(async () => {
        log(\`\${turn(4)} \${turn(5)} \`);
        for (const x of queue) log(\`\${x},\`);
        queue[1]! += 40;
        log(\` \${queue[1]!} \${queue.at(-1) ?? 0} \${queue.indexOf(5)} \${queue.slice(1).join("+")} \`);
        const last = queue.pop() ?? 0;
        queue.push(...[last * 2].map((x) => x + 1));
        log(\`\${queue.reverse().join()} \`);
        log(\`\${queue.reduce((sum, x) => sum + x, 0)} \`);
        queue.length = 0;
        queue.push(6, 7);
        log(\`\${turn(8)} \`);
        log(\`\${queue.join()} \`);
        log(\`\${queue.fill(9, 1).join()} \`);
        for (let i = 0; i < 2; i++) startOver(i);
        for (const x of [1, 2, 3]) {
          if (program.state.recent.length > 2) program.state.recent.shift();
          if (program.state.recent.length < 3) program.state.recent.push(x);
          await sleep(ms(1));
        }
        program.state.recent = [4, 5, 6];
      });`;
    const { dir, stdout } = await execute("arrays", "pico", { "main.ts": app }, SANITIZERS);
    expect(stdout).toBe(
      "1 2 3,4,5, 44 5 2 44+5 11,44,3 58 6 7,8 7,9 0515<7,8,1><8,1,2><1,2,3><4,5,6>",
    );
    const source = await Bun.file(join(dir, "app.c")).text();
    expect(source.match(/memmove/gu)).toBeNull();
  });

  test("gives back what a queue holds behind the end of its slots", async () => {
    const { source } = await checkHeapApp(
      `
      const names: string[] = [];
      const rows: i32[][] = [];
      function add(n: i32): void {
        if (names.length > 2) names.shift();
        if (names.length < 3) names.push(\`n\${n}\`);
        if (rows.length > 2) rows.shift();
        if (rows.length < 3) rows.push([n, n]);
      }
      program.spawn(async () => {
        for (let round = 0; round < 3; round++) {
          for (let n = 0; n < 5; n++) add(n);
          const last = rows.pop();
          log(\`\${names.join()} \${rows[0]!.join()} \${last?.length ?? 0} \`);
          names.length = 0;
          rows.length = 0;
        }
      });`,
      "n2,n3,n4 2,2 2 n2,n3,n4 2,2 2 n2,n3,n4 2,2 2 ",
    );
    expect(source.match(/static uint16_t head_\w+/gu)).toHaveLength(2);
    expect(source.match(/memmove|panio_arr_discard/gu)).toBeNull();
  });

  test("counts what a filter finds without room for it", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, { state: { n: 0 as u8 } });
      const temps: i32[] = [31, 7, 40, 12];
      const isHot = (x: i32): boolean => x > program.state.n;
      function report(limit: i32): i32 {
        const hot = temps.filter((x, i) => { if (i === 0) return false; return x > limit; });
        const { length } = temps.filter((x) => x % 2 === 0);
        if (hot.length > 1) log("many ");
        return hot.length * 10 + length;
      }
      program.spawn(async () => {
        program.state.n = 30;
        const found = temps.filter(isHot);
        await sleep(ms(1));
        temps.push(50);
        while (temps.filter((x) => x > 8).length > 2) temps.pop();
        log(\`\${found.length} \${report(6)} \${report(20)} \${temps.map((x) => x * 2).filter((x) => x > 60).length}\`);
      });`;
    const { stdout, memory } = await execute("arrays", "pico", { "main.ts": app }, SANITIZERS);
    expect(stdout).toBe("many 2 21 11 2");
    expect(memory?.arrays.map(({ name }) => name)).toEqual(["temps", "temps.map()"]);
  });

  test("reads the length of a filter result declared as an optional array", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      const xs: u8[] = [1, 2, 3, 4];
      program.spawn(async () => {
        const hot: u8[] | undefined = xs.filter((x) => x > 1);
        log(\`\${hot.length} \${hot!.length}\`);
      });`;
    const { stdout } = await executeOnHeap("array-heap", "pico", { "main.ts": app }, 1024);
    expect(stdout).toBe("3 3");
  });

  test("runs the filter callback for an empty destructuring pattern", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      const xs: u8[] = [1, 2, 3, 4];
      program.spawn(async () => {
        let hits = 0;
        const {} = xs.filter((x) => { hits += 1; return x > 1; });
        log(\`\${hits}\`);
      });`;
    const { stdout } = await execute("arrays", "pico", { "main.ts": app });
    expect(stdout).toBe("4");
  });

  test("counts elements on the heap that the callback can take out of their array", async () => {
    const { memory } = await checkHeapApp(
      `
      const names: string[] = ["a", "b"];
      type Shape = { kind: "path"; path: i32[] } | { kind: "dot"; x: i32 };
      function words(n: i32): string[] {
        const made: string[] = [];
        for (let i = 0; i < n; i++) made.push(\`w\${i}\`);
        return made;
      }
      function takesOut(name: string): boolean {
        names[0] = \`x\${names.length}\`;
        names[1] = \`y\${names.length}\`;
        return name !== "b" && name.length > 0;
      }
      program.spawn(async () => {
        names[0] = \`n\${names.length}\`;
        const rows = [[1], [2, 3], []];
        const shapes: Shape[] = [{ kind: "path", path: [1, 2] }, { kind: "dot", x: 1 }];
        const long = rows.filter((row) => row.length > 0);
        log(\`\${names.filter(takesOut).length} \${words(3).filter((w) => w !== "w1").length} \`);
        log(\`\${long.length} \${shapes.filter((s) => s.kind === "path" && s.path.length > 1).length}\`);
        names.length = 0;
      });`,
      "2 2 2 1",
    );
    const found = memory?.arrays.filter(({ name }) => name.includes("filter") || name === "long");
    expect(found).toEqual([]);
  });

  test("lets core 1 count strings and rows, for which a result would need the heap", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      const words: readonly string[] = ["a", "b", "a"];
      const rows: readonly (readonly i32[])[] = [[1], [2, 3]];
      program.spawn1(async () => {
        const found = words.filter((word) => word === "a");
        log(\`\${found.length} \${rows.filter((row) => row.length > 1).length}\`);
      });
      program.spawn(async () => {
        const kept: string[] = [];
        for (let i = 0; i < 3; i++) kept.push(\`k\${i}\`);
        log(kept.join());
      });`;
    const { diagnostics } = await compile("pico", { "main.ts": app }, 1024);
    expect(diagnostics).toEqual([]);
  });

  test("chains methods in the room of the last result", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, { state: { recent: [0] as i32[] } });
      const temps: i32[] = [5, 6, 7, 8, 9];
      const late = temps.map((x) => x + 1).filter((x) => x % 2 === 0).slice(1);
      const evens = (n: i32): i32[] => {
        const made: i32[] = [];
        for (let i = 0; i < 4; i++) made.push(i * n);
        return made;
      };
      const large = (xs: readonly i32[]): i32[] => xs.map((x) => x * 2).filter((x) => x > 10);
      const tail = (xs: readonly i32[]): i32[] => xs.map((x) => x * 3).slice(-2);
      program.watch("recent", () => log(\`<\${program.state.recent.join()}>\`));
      program.spawn(async () => {
        temps.push(10);
        const made = evens(2).map((x) => x + 1).reverse().filter((x) => x !== 3);
        log(\`\${late.join()} \${made.join()} \`);
        log(\`\${large(temps).join()} \`);
        log(\`\${tail(temps).join()} \`);
        while (made.length > 1) log(\`\${made.shift()!} \`);
        program.state.recent = temps.slice(1, 9).filter((x) => x > 6).slice(1, 3);
        await sleep(ms(1));
        const texts = temps.slice(-2).map((x) => x > 9);
        log(\`\${texts.join()}\`);
      });`;
    const { stdout, memory } = await execute("arrays", "pico", { "main.ts": app }, SANITIZERS);
    expect(stdout).toBe("8,10 7,5,1 12,14,16,18,20 27,30 7 5 <8,9>false,true");
    expect(memory?.arrays.map(({ name, length }) => `${name} ${length}`)).toEqual([
      "recent 2",
      "temps 6",
      "late 5",
      "made 4",
      "large() 6",
      "tail() 2",
      "xs.map() 6",
      "temps.slice().filter().slice() 5",
      "temps.slice() 2",
      "texts 2",
    ]);
  });

  test("fits a type-changing map after a short slice on the Nano", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      const xs: u8[] = new Array(300).fill(1);
      program.spawn(async () => {
        const pair: i32[] = xs.map((x) => x > 0).slice(0, 2).map((on) => on ? 1000 : 0);
        log(pair.join());
      });`;
    const { stdout, memory } = await execute("arrays", "arduino-nano", { "main.ts": app });
    expect(stdout).toBe("1000,1000");
    expect(memory?.fits).toBe(true);
    expect(memory?.arrays.find(({ name }) => name === "pair")?.length).toBe(2);
  });

  test("reuses an array when a callback reads a field of the same name", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, { state: { xs: 1 as i32 } });
      program.spawn(async () => {
        let xs: i32[] = new Array(40).fill(1);
        for (let i = 0; i < 40; i += 1) xs[i] = i;
        xs = xs.filter((x) => x % 2 === program.state.xs).map((x) => x + 100);
        xs = xs.map((x) => x - 1);
        xs = xs.slice(2, -15);
        log(xs.join());
      });`;
    const { stdout } = await executeOnHeap("array-heap", "pico", { "main.ts": app }, 256);
    expect(stdout).toBe("104,106,108");
  });

  test("copies an array that others use, and keeps what elements hold", async () => {
    await checkHeapApp(
      `
      const make = (n: i32): string[] => {
        const made: string[] = [];
        for (let i = 0; i < n; i++) made.push(\`w\${i}\`);
        return made;
      };
      program.spawn(async () => {
        let words = make(6);
        let rows: i32[][] = [[1], [2, 3], [], [4, 5, 6]];
        words = words.filter((_, i) => i % 2 === 1);
        const shared = words;
        words = words.map((word) => \`\${word}!\`);
        log(\`\${words.join()} \${shared.join()} \`);
        words = words.map((word) => word).slice(-2);
        words[0] = \`\${words[1]!}?\`;
        log(\`\${words.join()} \`);
        words = words.slice(2, 1);
        rows = rows.filter((row) => row.length !== 1).map((row) => row.map((x) => x + 1));
        log(\`\${words.length} \${rows.map((row) => row.join("+")).join()} \`);
        rows = rows.slice(1);
        const chained = make(5).filter((word) => word !== "w1").map((word) => \`<\${word}>\`).slice(1);
        log(\`\${rows.length} \${chained.join()} \`);
        let sums: i32[] = [];
        for (let i = 1; i < 5; i++) sums.push(i);
        sums = sums.map((x, i) => x + (sums[i - 1] ?? 0));
        log(\`\${sums.join()} \`);
        sums = [2, 4].map((n) => sums.filter((x) => x > n)[0] ?? 0);
        sums = sums.slice(sums.length - 1);
        let jobs = [{ tags: ["a", "b"] }, { tags: [] }];
        jobs = jobs.map((job) => ({ tags: job.tags.filter((tag) => tag !== "a") }));
        jobs = jobs.filter((job) => job.tags.length > 0);
        log(\`\${sums.join()} \${jobs.length} \${jobs[0]!.tags.join()}\`);
      });`,
      "w1!,w3!,w5! w1,w3,w5 w5!?,w5! 0 3+4,,5+6+7 2 <w2>,<w3>,<w4> 1,3,5,7 5 1 b",
    );
  });

  test("tells the watchers of an array that changes in place", async () => {
    await checkHeapApp(
      `
      const program = new Program(board, { state: { xs: [] as i32[] } });
      const idle: i32[] = [];
      program.watch("xs", (xs) => log(\`<\${xs.join()}>\`));
      program.spawn(async () => {
        const made: i32[] = [];
        for (let i = 0; i < 6; i++) made.push(i);
        program.state.xs = [...made];
        await sleep(ms(1));
        program.state.xs = program.state.xs.filter((x) => x > 1);
        await sleep(ms(1));
        program.state.xs = program.state.xs.slice(1, 3);
        await sleep(ms(1));
        program.state.xs = program.state.xs.map((x) => x * 10);
        await sleep(ms(1));
        program.state.xs = idle;
      });`,
      "<0,1,2,3,4,5><2,3,4,5><3,4><30,40><>",
    );
  });

  test("lets functions that never run at the same time share the room for their arrays", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      function sum(n: i32): i32 {
        const parts: i32[] = [n, n + 1, n + 2, n + 3];
        parts[0]! += 10;
        return parts.reduce((total, x) => total + x, 0);
      }
      function pick(n: i32): i32 {
        const pair: i32[] = [n, n * 2];
        pair[1]! += 1;
        return pair[n % 2]!;
      }
      function around(n: i32): i32 {
        const kept: i32[] = [n, n + 7, 9];
        kept[2]! += sum(n);
        return kept.map(pick).reduce((total, x) => total + x, 0) + kept[2]!;
      }
      function flags(n: i32): i32 {
        const isOdd: boolean[] = [n % 2 === 1, n % 3 === 1];
        isOdd[1] = !isOdd[1]!;
        return isOdd[0]! === isOdd[1]! ? 1 : 0;
      }
      program.spawn(async () => {
        for (let n = 0; n < 3; n++) log(\`\${sum(n)} \${pick(n)} \${around(n)} \${flags(n)} \`);
      });`;
    const { stdout, memory } = await execute("arrays", "pico", { "main.ts": app }, SANITIZERS);
    expect(stdout).toBe("16 0 91 0 20 3 99 0 24 2 121 0 ");
    const headerBytes = 12;
    expect(memory?.arraysBytes).toBe(4 * 4 + 3 * 4 + 3 * 4 + headerBytes);
    expect(memory?.arrays.map(({ name, bytes }) => `${name} ${bytes}`)).toEqual([
      "parts 16",
      "pair 8",
      "kept 12",
      "kept.map() 12",
      "isOdd 2",
    ]);
  });

  test("keeps arrays on different cores separate when a field names a function", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, { state: { first: 2 as i32 } });
      function first(n: i32): i32 { const xs: i32[] = [n, n + 1]; xs[0]! += 1; return xs[n % 2]!; }
      function second(n: i32): i32 { const ys: i32[] = [n, n + 2]; ys[0]! += 1; return ys[n % 2]!; }
      program.every(ms(5), () => log(\`\${first(1)}\`));
      program.spawn1(async () => { log(\`\${second(program.state.first)}\`); });`;
    const { diagnostics, memory } = await compile("pico", { "main.ts": app });
    expect(diagnostics).toEqual([]);
    expect(memory?.arraysBytes).toBe(2 * 2 * 4);
  });

  test("drives analog, serial and PWM devices, an encoder and a distance sensor", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, {
        devices: {
          light: new AnalogInput(board.pins.GP26, { samples: 4 }),
          small: new Uart(board.uart0, {
            tx: board.pins.GP0, rx: board.pins.GP1, rxBufferSize: 8, txBufferSize: 4,
          }),
          large: new Uart(board.uart1, {
            tx: board.pins.GP8, rx: board.pins.GP9, rxBufferSize: 16, txBufferSize: 12,
          }),
          servo: new Servo(board.pins.GP2),
          motor: new Motor(board.pins.GP6, { in1: board.pins.GP7, in2: board.pins.GP10 }),
          buzzer: new Buzzer(board.pins.GP12, { volume: 0.5 }),
          knob: new RotaryEncoder(board.pins.GP14, board.pins.GP15),
          sonar: new Ultrasonic(board.pins.GP16, board.pins.GP17),
        },
      });
      const { light, small, large, servo, motor, buzzer, knob, sonar } = program.devices;
      program.spawn(async () => {
        const raw = await light.read();
        const ratio = await light.readRatio();
        log(\`\${raw} \${ratio.toFixed(1)};\`);
      });
      async function readSmall(): Promise<void> {
        const line = await small.readLine();
        if (line.ok) log(\`small [\${line.value}];\`);
        else log(\`small \${line.error};\`);
      }
      program.spawn(async () => {
        await sleep(ms(12));
        await readSmall();
        const line = await large.readLine();
        if (line.ok) log(\`large \${line.value} \${line.value.length};\`);
        await small.writeByte(7);
        const cut = await small.write("too long");
        if (!cut.ok) log(\`cut \${cut.error};\`);
        await small.write(\`hi\${answer()}\`);
        if (line.ok) await large.write(\`>\${line.value}\`);
        await sleep(ms(20));
        await readSmall();
      });
      function answer(): u8 { return 42; }
      program.spawn(async () => {
        await sleep(ms(100));
        servo.write(90);
        motor.drive(-0.5);
        await buzzer.beep(440, ms(20));
        log("beeped;");
        servo.writeUs(1000);
        motor.brake();
        await sleep(ms(20));
        servo.detach();
        motor.coast();
      });
      program.on(knob.turn, (delta) => log(\`turn \${delta} at \${knob.position()};\`));
      program.on(knob.turn, async (delta) => {
        await sleep(ms(4));
        log(\`later \${delta};\`);
      });
      program.spawn(async () => {
        await sleep(ms(200));
        for (let i = 0; i < 2; i++) {
          const distance = await sonar.read();
          if (distance.ok) log(\`sonar \${distance.value.toFixed(1)};\`);
          else log(\`sonar \${distance.error};\`);
          await sleep(ms(20));
        }
      });`;
    await execute("devices", "pico", { "main.ts": app }, SANITIZERS);
  });

  test("reads lines of a UART from RAM on AVR, with and without a heap", async () => {
    const app = (last: string, afterNext: string) => `import type { Ok } from "@0xp/panio/hal";
      ${PRELUDE}
      const program = new Program(board, {
        state: { last: "none" as string },
        devices: { port: new Uart(board.uart0, { tx: board.pins.D1, rx: board.pins.D0 }) },
      });
      const { port } = program.devices;
      function same(text: string): string { return text; }
      program.watch("last", (last, prev) => log(\` \${prev}->\${last}\`));
      program.spawn(async () => {
        const line = await port.readLine();
        if (!line.ok) return;
        log(line.value);
        log(\` <\${line.value}>\`);
        log(line.value === "ok" ? " same" : " other");
        log(\` \${line.value.length} \`);
        log(same(line.value));
        switch (line.value) {
          case "no": log(" no"); break;
          case "ok": log(" yes"); break;
        }
        const words = ["no", "ok"];
        log(words.includes(line.value) ? " known" : " unknown");
        const longer = line.value.length > 2 ? line.value : " short";
        log(longer);
        program.state.last = ${last};
        await port.write(line.value);
        await port.write(\`<\${line.value}>\`);
        log(\` \${((await port.readLine()) as Ok<string>).value} \`);
        ${afterNext}
        log(((await port.readLine()) as Ok<string>).value);
        program.state.last = "";
      });`;
    const serve = async (last: string, afterNext: string, heapBytes?: number) => {
      const files = { "main.ts": app(last, afterNext) };
      const flags = [...SANITIZERS, ...AVR_SIZING, "-Wno-array-bounds"];
      return execute("serial", "arduino-uno-v2", files, flags, separateFlash, heapBytes);
    };
    const keep = `const kept = line.value + "! "; await sleep(ms(1)); log(kept);`;
    const [borrowed, managed] = await Promise.all([
      serve('line.value === "ok" ? "ok" : "no"', ""),
      serve("line.value", keep, 512),
    ]);
    const expected = "ok <ok> same 2 ok yes known short none->ok no ";
    expect(borrowed.stdout).toBe(`${expected}ok ok->|ok<ok>`);
    expect(managed.stdout).toBe(`${expected}ok! ok ok->|ok<ok>`);
    expect(borrowed.header).not.toContain("panio_heap.h");
    expect(managed.header).toContain("panio_heap.h");
  });

  test("draws random numbers on both cores", async () => {
    await checkHeapApp(
      `const program = new Program(board, { state: { peer: -1 as f32 } });
      program.spawn1(async () => { program.state.peer = Math.random(); });
      program.spawn(async () => {
        const text = [1, 2].join("-");
        await sleep(ms(1));
        const own = Math.random();
        const { peer } = program.state;
        log(\`\${text} \${own >= 0 && own < 1} \${peer >= 0 && peer < 1} \${own !== peer}\`);
      });`,
      "1-2 true true true",
      ["-DPANIO_CORES=2"],
    );
  });

  test("talks to the I2C chips", async () => {
    const app = `${PRELUDE}
      const program = new Program(board, {
        devices: {
          imu: new MPU6050(board.i2c0, {
            sda: board.pins.GP4, scl: board.pins.GP5, accelRangeG: 8, gyroRangeDps: 500,
          }),
          meter: new INA219(board.i2c0, {
            sda: board.pins.GP4, scl: board.pins.GP5, shuntOhms: 0.02,
          }),
          converter: new ADS1115(board.i2c0, {
            sda: board.pins.GP4, scl: board.pins.GP5, rangeMv: 2048,
          }),
          clock: new DS3231(board.i2c1, { sda: board.pins.GP6, scl: board.pins.GP7 }),
          outputs: new PCA9685(board.i2c1, { sda: board.pins.GP6, scl: board.pins.GP7 }),
        },
      });
      const { imu, clock, meter, converter, outputs } = program.devices;
      program.spawn(async () => {
        const early = await imu.read();
        if (!early.ok) log(\`\${early.error};\`);
        if (!(await imu.init()).ok) return;
        const motion = await imu.read();
        if (!motion.ok) return;
        const { accelX, accelY, accelZ, temperatureC, gyroX, gyroY, gyroZ } = motion.value;
        log(\`\${accelX.toFixed(1)} \${accelY.toFixed(1)} \${accelZ.toFixed(1)} \${temperatureC.toFixed(2)} \`);
        log(\`\${gyroX.toFixed(1)} \${gyroY.toFixed(1)} \${gyroZ.toFixed(1)};\`);
      });
      program.spawn(async () => {
        await sleep(ms(100));
        const invalid = await clock.set(2023, 2, 29, 0, 0, 0);
        if (!invalid.ok) log(\`\${invalid.error};\`);
        await clock.set(2100, 1, 1, 23, 45, 56);
        const time = await clock.read();
        if (!time.ok) return;
        const { year, month, day, hours, minutes, seconds } = time.value;
        log(\`\${year}-\${month}-\${day} \${hours}:\${minutes}:\${seconds};\`);
      });
      program.spawn(async () => {
        await sleep(ms(200));
        const power = await meter.read();
        if (!power.ok) return;
        const { busVolts, shuntVolts, currentAmps, powerWatts } = power.value;
        log(\`\${busVolts.toFixed(1)} V \${shuntVolts.toFixed(2)} V \`);
        log(\`\${currentAmps.toFixed(1)} A \${powerWatts.toFixed(1)} W;\`);
      });
      program.spawn(async () => {
        await sleep(ms(300));
        for (const channel of [2, 4] as u8[]) {
          const volts = await converter.read(channel);
          if (volts.ok) log(\`\${volts.value.toFixed(3)} V;\`);
          else log(\`\${volts.error};\`);
        }
      });
      program.spawn(async () => {
        await sleep(ms(400));
        const started = await outputs.init();
        const dimmed = await outputs.setDuty(0, 0.75);
        const pulsed = await outputs.setPulseUs(3, 2400);
        if (started.ok && dimmed.ok && pulsed.ok) log("ready;");
        await sleep(ms(60));
        const failed = await outputs.setDuty(1, 1);
        if (!failed.ok) log(\`\${failed.error};\`);
      });`;
    await execute("chips", "pico", { "main.ts": app }, SANITIZERS);
  });

  test("keeps a helper called at boot and on core 1 out of shared pools", async () => {
    const app = `${PRELUDE}
      const program = new Program(board);
      function first(n: i32): i32 { const zs: i32[] = [n, n + 3]; return zs[n % 2]!; }
      function both(n: i32): i32 { const xs: i32[] = [n, n + 1]; return xs[n % 2]!; }
      function second(n: i32): i32 { const ys: i32[] = [n, n + 2]; return ys[n % 2]!; }
      log(\`\${both(1)}\`);
      program.spawn(async () => { log(\`\${first(1)}\`); });
      program.spawn1(async () => { log(\`\${both(2)} \${second(3)}\`); });`;
    const { diagnostics, memory } = await compile("pico", { "main.ts": app });
    expect(diagnostics).toEqual([]);
    expect(memory?.arraysBytes).toBe(3 * 2 * 4);
  });
});
