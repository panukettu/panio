import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { API, ModuleKind, ModuleResolutionKind, ScriptTarget } from "typescript/async";
import { createFileSystemLayer } from "typescript/fs";

import { type BoardId, getBoard } from "#boards";
import { type CompileResult, compileProject, generateBoardDts } from "#compiler";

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

/* ---- Compiling ---- */

type Files = Readonly<Record<string, string>>;

const PRELUDE = `import { board } from "@0xp/panio/board";
import { BME280, Button, Channel, Led, NeoPixel, Program, SSD1306, ST7789, err, isErr, isOk, log, ms, ok, rgb565, sec, sleep, type Result } from "@0xp/panio/std";
import { asI16, asU8, type f32, type i32, type u8, type u16, type u32 } from "@0xp/panio/hal";
`;

async function compile(board: BoardId, files: Files): Promise<CompileResult> {
  return compileProject({
    board: getBoard(board),
    entry: "main.ts",
    projectRoot: PROJECT,
    virtualFiles: files,
  });
}

describe("Static Panio TS", () => {
  interface Rejection {
    readonly name: string;
    readonly code: string;
    readonly board?: BoardId;
    /** The line that ends with \`//!\` is the one to be reported. */
    readonly source: string;
  }

  const i2c = "sda: board.pins.GP4, scl: board.pins.GP5";
  const oled = `new SSD1306(board.i2c0, { ${i2c}, width: 128, height: 64 })`;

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
    {
      name: "Array.push",
      code: "DYNAMIC_ALLOC",
      source: "declare const list: number[];\nlist.push(1); //!",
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
  ];

  test.each(REJECTIONS.map((entry) => [entry.name, entry] as const))(
    "rejects %s",
    async (_, { code, board = "pico", source }) => {
      const program = /new Program/u.test(source) ? "" : "const program = new Program(board);\n";
      const main = `${PRELUDE}${program}${source}\n`;
      const line = main.split("\n").findIndex((text) => text.endsWith("//!")) + 1;
      const { diagnostics, output } = await compile(board, { "main.ts": main });
      const own = diagnostics.filter((entry) => !entry.code.startsWith("TS"));
      expect(new Set(own.map((entry) => entry.code as string))).toEqual(new Set([code]));
      expect(own[0]).toMatchObject({ file: "main.ts", line, severity: "error" });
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
});

/* ---- C11 ---- */

const AVR_SIZING = [
  "-DPANIO_MAX_TASKS=8",
  "-DPANIO_MAX_WATCHERS=8",
  "-DPANIO_MAX_EVENTS=8",
  "-DPANIO_MAX_TIMERS=4",
  "-DPANIO_ISR_RING_CAP=16",
];

describe("generated C11", () => {
  let outDir: string;

  beforeAll(async () => {
    outDir = await mkdtemp(join(tmpdir(), "panio-compiler-"));
  });

  afterAll(async () => {
    await rm(outDir, { recursive: true });
  });

  function run(command: string[]) {
    const { exitCode, stdout, stderr } = Bun.spawnSync(command, { cwd: ROOT, timeout: 20_000 });
    return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
  }

  /** Compiles a project with the C harness of the same name, runs it and returns its output. */
  async function execute(harness: string, board: BoardId, files: Files, defines: string[] = []) {
    const { diagnostics, output, memory } = await compile(board, files);
    expect(diagnostics).toEqual([]);
    const dir = join(outDir, harness);
    await mkdir(dir);
    await Bun.write(join(dir, "app.c"), output?.source ?? "");
    await Bun.write(join(dir, "panio_gen.h"), output?.header ?? "");
    const binary = join(dir, "app");
    const compiled = run([
      "cc",
      ...["-std=c11", "-Os", "-Wall", "-Wextra", "-Werror", "-DPANIO_HOST_TEST", ...defines],
      ...["runtime/include", "runtime/rt", "test/runtime", dir].map((path) => `-I${path}`),
      ...["runtime/rt/panio_rt.c", "test/runtime/mock_hal.c", `test/compiler/${harness}.c`],
      ...[join(dir, "app.c"), "-o", binary, "-lm"],
    ]);
    expect(compiled).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    const { exitCode, stdout } = run([binary]);
    expect({ exitCode, stdout }).toEqual({
      exitCode: 0,
      stdout: expect.not.stringContaining("FAIL"),
    });
    return { stdout, header: output?.header ?? "", memory };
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
      rtOverheadBytes: 313,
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
        await tft.init();
        tft.canvas.fillRect(0, 0, tft.canvas.width, 4, rgb565(255, 0, 0));
        tft.canvas.pixel(1, 0, rgb565(0, 255, 0));
        await tft.flush();
      });
      program.spawn(async () => {
        led.setBrightness(0.25);
        strip.setHsv(1, 120, 1, 1);
        strip.setPixel(2, 1, 2, 3);
        strip.setPixel(3, 9, 9, 9);
        await strip.show();
      });
    `;
    await execute("peripherals", "pico", { "main.ts": app });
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
});
