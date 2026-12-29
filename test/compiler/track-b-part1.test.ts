import { describe, expect, test } from "bun:test";

import { Canvas, type PixelFormat } from "@0xp/panio/std/gfx";
import { type JpegDecodeOptions, decodeJpegToCanvas } from "@0xp/panio/std/jpeg";

import type { BoardId } from "#boards";

import { type App, type HarnessedApp, compile, compiledC, execute } from "./c11.ts";
import {
  BYTES,
  CAMERA_PINS,
  JPEG,
  type Rejection,
  S3,
  expectRejection,
  program,
  testFirmwares,
} from "./track-b.ts";

async function run(app: App & Pick<HarnessedApp, "defines">): Promise<readonly string[]> {
  const stdout = await execute({ ...app, harness: "test/compiler/track-b.c" });
  return stdout.split("\n");
}

const SPI = "sck: board.pins.GP18, mosi: board.pins.GP19";
const I2C = "sda: board.pins.GP4, scl: board.pins.GP5";

/* ---- Arrays ---- */

test.each(["Uint8Array", "Uint16Array", "Int16Array"])(
  "returns a new %s with room for all of its elements",
  async (type) => {
    const source = program({
      before: `function make(): ${type} { return new ${type}(100); }`,
      task: `for (let i = 0; i < 2; i++) {
        const made = make();
        log(\`\${made.length} \${made[99] ?? 9};\`);
        made[99] = 7;
      }`,
    });
    expect(await run({ board: "pico", source })).toEqual(["100 0;100 0;"]);
  },
  15_000,
);

/* ---- Canvas ---- */

const TFT = `tft: new ST7735S(board.spi0, { ${SPI}, dc: board.pins.GP21, width: 40, height: 24 })`;
const OLED = `oled: new SSD1306(board.i2c0, { ${I2C}, width: 128, height: 32 })`;

/** Shapes that overlap, cross all edges or are empty, and texts with characters that the font lacks. */
const DRAWING = `
  canvas.clear();
  canvas.fillRect(-3, 2, 20, 11);
  canvas.fillRect(5, 5, 9, 4, 0);
  canvas.fillRect(35, 20, 200, 200);
  canvas.fillRect(3, 3, 0, 5);
  canvas.fillRect(30, 3, 5, -5);
  canvas.rect(20, 1, 14, 12);
  canvas.rect(33, -2, 100, 8);
  canvas.line(0, 23, 39, 14);
  canvas.circle(30, 12, 9);
  canvas.text(1, 14, "1°C 😀!");
  canvas.text(-4, -3, "clip");
  canvas.text(36, 19, "edge");`;

test.each([
  [
    "mono1",
    OLED.replace("width: 128, height: 32", "width: 72, height: 40"),
    new Canvas(72, 40, "mono1"),
  ],
  ["rgb565", TFT, new Canvas(40, 24, "rgb565")],
])(
  "draws on a %s canvas like the simulator",
  async (_, devices, canvas) => {
    new Function("canvas", DRAWING)(canvas);
    const { width, height } = canvas;
    const task = `const { canvas } = p.devices.${devices.slice(0, devices.indexOf(":"))};
      ${DRAWING}
      for (let y = 0; y < ${height}; y++) {
        for (let x = 0; x < ${width}; x++) log(canvas.getPixel(x, y) === 0 ? "." : "#");
        log("\\n");
      }`;
    const rows = Array.from({ length: height }, (_row, y) =>
      Array.from({ length: width }, (_column, x) => (canvas.getPixel(x, y) === 0 ? "." : "#")),
    );
    const source = program({ devices, task });
    expect(await run({ board: "pico", source })).toEqual([...rows.map((row) => row.join("")), ""]);
  },
  15_000,
);

/* ---- JPEG ---- */

const PICTURE = `const PICTURE: readonly u8[] = [${BYTES}];`;

/** What the simulator draws, in lines of bytes as the driver of the display sends them. */
function drawn(format: PixelFormat, options: JpegDecodeOptions): readonly string[] {
  const canvas = format === "mono1" ? new Canvas(128, 32, format) : new Canvas(40, 24, format);
  expect(decodeJpegToCanvas(JPEG, canvas, options).ok).toBe(true);
  const row = format === "mono1" ? 128 : canvas.raw().length;
  const hex = Buffer.from(canvas.raw()).toString("hex");
  return hex.match(new RegExp(`.{${2 * row}}`, "gu")) ?? [];
}

interface Picture {
  readonly before: string;
  readonly state?: string;
  readonly setup?: string;
  /** The expression for the bytes. */
  readonly bytes: string;
  /** The type of a parameter that gets them. */
  readonly type?: string;
  readonly heapBytes?: number;
}

const PICTURES: Readonly<Record<string, Picture>> = {
  "a constant array": { before: PICTURE, bytes: "PICTURE" },
  "the state": { before: "", state: `jpeg: [${BYTES}] as u8[]`, bytes: "p.state.jpeg" },
  "a Uint8Array": {
    before: `${PICTURE} const copy = new Uint8Array(${JPEG.length});`,
    setup: "for (let i = 0; i < PICTURE.length; i++) copy[i] = PICTURE[i] ?? 0;",
    bytes: "copy",
    type: "Uint8Array",
  },
  "an array on the heap": {
    before: `${PICTURE} const copy: u8[] = [];`,
    setup: "for (const byte of PICTURE) copy.push(byte);",
    bytes: "copy",
    heapBytes: 4096,
  },
};

test.each(Object.entries(PICTURES))(
  "draws a JPEG out of %s on a color and a mono display like the simulator",
  async (_, { before, state, setup = "", bytes, type = "readonly u8[]", heapBytes }) => {
    const output = await run({
      board: "pico",
      ...(heapBytes !== undefined && { heapBytes }),
      source: program({
        devices: `${TFT}, ${OLED}`,
        ...(state !== undefined && { state }),
        before: `${before}
          function draw(jpeg: ${type}) {
            return decodeJpegToCanvas(jpeg, p.devices.oled.canvas, { x: 40, dither: "bayer4" });
          }`,
        task: `${setup}
          const color = decodeJpegToCanvas(${bytes}, p.devices.tft.canvas, { x: -3, y: 2 });
          const mono = draw(${bytes});
          if (color.ok && mono.ok) log(\`\${color.value.width}x\${mono.value.height}\`);
          await p.devices.tft.init();
          await p.devices.tft.flush();
          await p.devices.oled.init();
          await p.devices.oled.flush();`,
      }),
    });
    expect(output.at(-1)).toBe("35x21");
    const [spi = "", i2c = ""] = ["spi ", "i2c "].map((bus) =>
      output.find((line) => line.startsWith(bus)),
    );
    for (const row of drawn("rgb565", { x: -3, y: 2 })) expect(spi).toContain(row);
    for (const row of drawn("mono1", { x: 40, dither: "bayer4" })) expect(i2c).toContain(row);
  },
  15_000,
);

test("fails like the simulator for options out of range and a broken JPEG", async () => {
  const output = await run({
    board: "pico",
    source: program({
      devices: OLED,
      state: "far: 40000",
      before: `${PICTURE} const BROKEN: readonly u8[] = [0xff, 0xd8, 0xff];`,
      task: `
        const { canvas } = p.devices.oled;
        const small = decodeJpegToCanvas(PICTURE, canvas, { scaleShift: 1, monoThreshold: 200 });
        if (small.ok) log(\`\${small.value.width}x\${small.value.height};\`);
        const outside = decodeJpegToCanvas(PICTURE, canvas, { x: p.state.far });
        const bright = decodeJpegToCanvas(PICTURE, canvas, { monoThreshold: p.state.far });
        const broken = decodeJpegToCanvas(BROKEN, canvas);
        if (!outside.ok && !bright.ok && !broken.ok) log(broken.error);`,
    }),
  });
  expect(output.at(-1)).toBe("18x11;invalid");
}, 15_000);

/* ---- Deep sleep ---- */

test.each([
  ["POWER_ON", "power_on"],
  ["RESET", "reset"],
  ["TIMER", "timer"],
  ["PIN", "pin"],
  ["WATCHDOG", "watchdog"],
  ["BROWNOUT", "brownout"],
])(
  "tells that the board woke up by %s",
  async (wake, reason) => {
    const source = program({
      task: `const reason = wakeReason(); log(reason); if (reason === "${reason}") log("!");`,
    });
    const output = await run({ board: "pico", source, defines: { WAKE: `PANIO_WAKE_${wake}` } });
    expect(output).toEqual([`${reason}!`]);
  },
  15_000,
);

const NO_PIN = 255;

test.each([
  ["", `0 ${NO_PIN} high`],
  ["{}", `0 ${NO_PIN} high`],
  ["{ after: us(1500) }", `2 ${NO_PIN} high`],
  ["{ after: sec(p.state.seconds) }", `7000 ${NO_PIN} high`],
  ["{ pin: board.pins.GP9 }", "0 9 high"],
  [`{ after: ms(5), pin: board.pins.GP7, level: "low" }`, "5 7 low"],
  [`{ pin: board.pins.GP7, level: p.state.seconds > 5 ? "low" : "high" }`, "0 7 low"],
])(
  "sleeps with deepSleep(%s)",
  async (options, slept) => {
    const source = program({
      state: "seconds: 7",
      task: `await sleep(ms(20)); log("before"); deepSleep(${options});`,
    });
    expect(await run({ board: "pico", source })).toEqual([`sleep ${slept}`, "before"]);
  },
  15_000,
);

/* ---- Stepper motors ---- */

const AXIS = `new Stepper(board.pins.GP2, board.pins.GP3, {
  enable: board.pins.GP6, invertDir: true, maxSpeed: 500, acceleration: 900, stepsPerRev: 400 })`;

test("moves two stepper motors at once and stops one", async () => {
  const output = await run({
    board: "pico",
    source: program({
      devices: `x: ${AXIS}, y: new Stepper(board.pins.GP10, board.pins.GP11, { invertEnable: true })`,
      state: "speed: 100",
      before: `const { x, y } = p.devices;
        p.spawn(async () => {
          y.enable();
          y.setPosition(100);
          const moved = await y.moveTo(-100);
          if (moved.ok) log(\`y \${y.position()};\`);
          y.disable();
          await y.move(5000);
          log(\`stopped \${y.position()};\`);
        });
        p.spawn(async () => { await sleep(ms(700)); y.stop(true); });`,
      task: `x.enable();
        const moved = await x.move(x.stepsPerRev - 300, { maxSpeed: p.state.speed * 2 });
        log(moved.ok ? "moved;" : moved.error);
        const stuck = await x.move(1, { maxSpeed: 0 });
        if (!stuck.ok) log(\`\${stuck.error};\`);`,
    }),
  });
  expect(output).toEqual([
    "stepper pins 2 3 6 inverted 1 0 enabled 1 at 100",
    "stepper pins 10 11 255 inverted 0 1 enabled 0 at 400",
    "y -100;moved;invalid;stopped 400;",
  ]);
}, 15_000);

test("only moves to a target that is less than 2^31 steps away", async () => {
  const output = await run({
    board: "pico",
    source: program({
      devices: `x: ${AXIS}`,
      before: `const { x } = p.devices;
        async function go(from: i32, to: i32): Promise<void> {
          x.setPosition(from);
          const moved = await x.moveTo(to);
          log(\`\${moved.ok ? "moved" : moved.error} \${x.position()};\`);
        }`,
      task: `await go(-2_000_000_000, 2_000_000_000);
        await go(1, -2_147_483_647);
        await go(-1, 2_147_483_647);
        await go(2_147_483_600, 2_147_483_647);`,
    }),
  });
  expect(output.at(-1)).toBe("invalid -2000000000;invalid 1;invalid -1;moved 2147483647;");
}, 15_000);

test("keeps the steps of a revolution in a variable", async () => {
  const output = await run({
    board: "pico",
    source: program({
      devices: `x: ${AXIS}`,
      task: `const rev = p.devices.x.stepsPerRev;
        const { stepsPerRev } = p.devices.x;
        log(\`\${rev / 2} \${stepsPerRev}\`);`,
    }),
  });
  expect(output.at(-1)).toBe("200 400");
}, 15_000);

/* ---- Cameras ---- */

const CAMERA = `cam: new Camera({ ${CAMERA_PINS}, usePsram: true })`;
const S3_OLED = `oled: new SSD1306(board.i2c0, {
  sda: board.pins.GPIO1, scl: board.pins.GPIO2, width: 128, height: 32 })`;
const CAMERA_LINE = "camera pins 15 4 5 6 7 13 255 255 data 11 9 8 10 12 18 17 16";

test.each([
  ["in the state", undefined],
  ["that a timer replaces", 8192],
])(
  "draws what the camera puts into an array %s",
  async (_, heapBytes) => {
    const output = await run({
      board: S3,
      ...(heapBytes !== undefined && { heapBytes }),
      defines: { FRAME: BYTES },
      source: program({
        devices: `${CAMERA}, ${S3_OLED}`,
        state: "frame: new Uint8Array(1000)",
        before:
          heapBytes === undefined
            ? ""
            : "p.every(ms(5), () => { p.state.frame = new Uint8Array(1000); });",
        task: `const { cam, oled } = p.devices;
        const early = await cam.capture(p.state.frame);
        if (!early.ok) log(\`\${early.error};\`);
        const { frame } = p.state;
        const started = cam.init();
        const flipped = cam.setControl("vflip", 1);
        cam.setControl("saturation", -2);
        if (!started.ok || !flipped.ok) return;
        await sleep(ms(4));
        const taken = await cam.capture(frame);
        if (!taken.ok) return;
        const { width, height, length } = taken.value;
        log(\`\${width}x\${height} \${length};\`);
        const drawn = decodeJpegToCanvas(frame, oled.canvas, { x: 40, dither: "bayer4" });
        if (drawn.ok) log("drawn");
        await oled.init();
        await oled.flush();
        cam.deinit();`,
      }),
    });
    expect(output.at(-1)).toBe(`invalid;320x240 ${JPEG.length};drawn`);
    expect(output[0]).toBe(
      `${CAMERA_LINE} 320x240 format 0 quality 12 xclk 20000000 psram 1 open 0 controls 0 1 0 0 0 -2`,
    );
    const i2c = output.find((line) => line.startsWith("i2c "));
    for (const row of drawn("mono1", { x: 40, dither: "bayer4" })) expect(i2c).toContain(row);
  },
  15_000,
);

test("tells why the camera has no picture, and shows a new one to watchers", async () => {
  const output = await run({
    board: S3,
    defines: { FRAME: "1,2,3" },
    source: program({
      devices: `cam: new Camera({ ${CAMERA_PINS}, pwdn: board.pins.GPIO21, reset: board.pins.GPIO47,
        width: 160, height: 120, format: "gray8", jpegQuality: 30, xclkHz: 10_000_000 })`,
      state: "small: new Uint8Array(2), frame: new Uint8Array(4)",
      before: 'p.watch("frame", (frame) => log(`frame ${frame[0] ?? 0} ${frame[2] ?? 0};`));',
      task: `p.devices.cam.init();
        const cut = await p.devices.cam.capture(p.state.small);
        if (!cut.ok) log(\`\${cut.error};\`);
        await p.devices.cam.capture(p.state.frame);`,
    }),
  });
  expect(output).toEqual([
    "camera pins 15 4 5 6 7 13 21 47 data 11 9 8 10 12 18 17 16 160x120 format 2 quality 30 xclk 10000000 psram 0 open 1 controls 0 0 0 0 0 0",
    "overrun;frame 1 3;",
  ]);
}, 15_000);

test("reports the frames of a camera where its driver keeps them", async () => {
  const measure = async (usePsram: boolean) => {
    const devices = `cam: new Camera({ ${CAMERA_PINS}, usePsram: ${usePsram} })`;
    const { memory } = await compile({ board: S3, source: program({ devices, task: "" }) });
    return memory;
  };
  const [external, internal] = await Promise.all([measure(true), measure(false)]);
  expect(external).toMatchObject({ psramBytes: 30_720, psramLimitBytes: 8_388_608 });
  expect(internal).not.toHaveProperty("psramBytes");
  expect((internal?.halOverheadBytes ?? 0) - (external?.halOverheadBytes ?? 0)).toBe(15_360);
});

/* ---- SD cards ---- */

const SD = `sd: new SdCard(board.spi0, { ${SPI}, miso: board.pins.GP16, cs: board.pins.GP17 })`;
const MMC_PINS = "cmd: board.pins.GPIO38, clk: board.pins.GPIO39, d0: board.pins.GPIO40";
const SD_LINE = "sd spi0 18 19 16 17 12000000 Hz";

function hex(text: string): string {
  return Buffer.from(text).toString("hex");
}

const HEAPS = [
  ["without a heap", undefined],
  ["with a heap", 4096],
] as const;

describe.each(HEAPS)("a card %s", (_, heapBytes) => {
  const heap = { ...(heapBytes !== undefined && { heapBytes }) };

  test("does all that it can on SPI", async () => {
    const output = await run({
      ...{ board: "pico", ...heap },
      source: program({
        devices: SD,
        state: "count: 3, bytes: [9, 9, 9, 9, 9, 9] as u8[], raw: new Uint8Array(4)",
        before: `const { sd } = p.devices;
          const TABLE: readonly u8[] = [0x41, 0x42];
          function name(index: i32): string { return index > 2 ? "/b.txt" : "/c.txt"; }
          p.watch("bytes", (bytes) => log(\`bytes \${bytes.join(" ")};\`));`,
        task: `const early = await sd.stat("/a.txt");
          if (!early.ok) log(\`\${early.error};\`);
          const mounted = await sd.mount();
          log(mounted.ok && sd.isMounted() ? "mounted;" : "failed;");
          await sd.write("/a.txt", "h\\u00e9llo");
          await sd.append("/a.txt", \` \${p.state.count}\\n\`);
          await sd.write(\`/log\${p.state.count}.bin\`, TABLE);
          await sd.append(\`/log\${p.state.count}.bin\`, TABLE);
          await sd.write(name(p.state.count), p.state.bytes);
          const read = await sd.read("/a.txt", p.state.bytes, p.state.count);
          if (read.ok) log(\`\${read.value};\`);
          const rest = await sd.read("/a.txt", p.state.raw);
          if (rest.ok) log(\`\${rest.value} \${p.state.raw[0] ?? 0};\`);
          const text = await sd.readText("/a.txt", 64);
          if (text.ok) { log(text.value); await sd.write("/copy.txt", text.value); }
          const long = await sd.readText("/a.txt", 8);
          if (!long.ok) log(\`\${long.error};\`);
          const stat = await sd.stat("/a.txt");
          if (stat.ok) log(\`\${stat.value.size} \${stat.value.isDir};\`);
          await sd.mkdir("/logs");
          const again = await sd.mkdir("/logs");
          if (!again.ok) log(\`\${again.error};\`);
          const removed = await sd.remove(name(p.state.count));
          const gone = await sd.remove("/b.txt");
          if (removed.ok && !gone.ok) log(\`\${gone.error};\`);
          sd.unmount();
          log(sd.isMounted() ? "mounted" : "unmounted");`,
      }),
    });
    expect(output).toEqual([
      SD_LINE,
      `/a.txt ${hex("héllo 3\n")}`,
      "/log3.bin 41424142",
      `/copy.txt ${hex("héllo 3\n")}`,
      "folder /logs",
      "not_mounted;mounted;6;bytes 108 108 111 32 51 10;4 104;héllo 3",
      "buffer_overflow;9 false;exists;not_found;unmounted",
    ]);
  }, 15_000);

  test("takes turns between tasks and keeps to its limits", async () => {
    const output = await run({
      ...{ board: "pico", ...heap },
      source: program({
        devices: SD,
        state: "wide: 1234567",
        before: `const { sd } = p.devices;
          const names: readonly string[] = ["/x.txt", "/y.txt", "/z.txt"];
          async function save(index: i32): Promise<void> {
            const path = names[index] ?? "/none";
            const saved = await sd.append(path, \`\${index}\`);
            if (saved.ok) await sd.append(path, "!");
          }
          p.spawn(async () => { await sleep(ms(10)); await save(0); });
          p.spawn(async () => { await sleep(ms(10)); await save(1); });
          p.spawn(async () => { await sleep(ms(10)); await save(2); });`,
        task: `await sd.mount();
          await sleep(ms(100));
          const { wide } = p.state;
          const pad = [${Array.from({ length: 36 }, () => 1_234_567).join(",")}];
          const path = await sd.stat(\`/\${pad.join("")}\`);
          if (!path.ok) log(\`\${path.error};\`);
          const data = await sd.write("/pad.txt", \`\${pad.join("")}\${wide}\`);
          if (!data.ok) log(\`\${data.error};\`);
          const both = await sd.write(\`/\${pad.join("")}\`, \`\${pad.join("")}\${wide}\`);
          if (!both.ok) log(\`\${both.error};\`);
          const relative = await sd.stat("pad.txt");
          if (!relative.ok) log(relative.error);`,
      }),
    });
    const isLimited = heapBytes === undefined;
    expect(output).toEqual([
      SD_LINE,
      `/x.txt ${hex("0!")}`,
      `/y.txt ${hex("1!")}`,
      `/z.txt ${hex("2!")}`,
      ...(isLimited ? [] : [`/pad.txt ${hex("1234567".repeat(37))}`]),
      isLimited ? "invalid;buffer_overflow;invalid;invalid" : "invalid;invalid;invalid",
    ]);
  }, 15_000);
});

test("reads a text up to the default limit if that is `undefined`", async () => {
  const output = await run({
    board: "pico",
    source: program({
      devices: SD,
      before: `const { sd } = p.devices; const LINE = "${"x".repeat(250)}";`,
      task: `await sd.mount();
        for (let i = 0; i < 2; i++) await sd.append("/a", LINE);
        await sd.append("/a", "0123456789ab");
        const text = await sd.readText("/a", undefined);
        if (text.ok) log(\`\${text.value.length};\`);
        await sd.append("/a", "!");
        const long = await sd.readText("/a", undefined);
        if (!long.ok) log(long.error);`,
    }),
  });
  expect(output.at(-1)).toBe("512;buffer_overflow");
}, 15_000);

/** Nothing calls `list`, whose result is the only array that has to be on the heap. */
const COPIED = `const { sd, pd } = p.devices;
  async function list() { await pd.readCapabilities(); }
  async function save(bytes: readonly u8[]) { return sd.write("/q", bytes); }
  async function load(bytes: u8[]) { return sd.read("/q", bytes); }`;

test.each([
  ["no other array", "await save(p.state.xs); await load(p.state.ys);"],
  [
    "arrays whose users are only counted",
    `let picked = p.state.xs;
      await save(picked);
      picked = p.state.ys;
      await load(picked);`,
  ],
])(
  "sets up the heap for the copies of a card with %s",
  async (_, task) => {
    const app: App = {
      ...{ board: "pico", heapBytes: 4096 },
      source: program({
        devices: `${SD}, pd: new FUSB302(board.i2c0, { ${I2C} })`,
        state: "xs: [1, 2] as u8[], ys: [3, 4] as u8[]",
        before: COPIED,
        task: `await p.devices.sd.mount(); ${task} log(p.state.ys.join(" "));`,
      }),
    };
    const { output } = await compile(app);
    expect(output?.header).toContain('#include "panio_heap.h"');
    expect(output?.source).toMatch(
      /uint8_t g_heap\[[\s\S]*panio_heap_init\(g_heap, sizeof g_heap\);/u,
    );
    expect(await run(app)).toEqual([SD_LINE, "/q 0102", "1 2"]);
  },
  15_000,
);

test.each([
  [2, "into 2;into 2;2: 1 2"],
  [0, "into 0;0: "],
])(
  "tells how much fits an array that shrinks to %d while a card is read",
  async (kept, logged) => {
    const output = await run({
      ...{ board: "pico", heapBytes: 4096 },
      source: program({
        devices: SD,
        state: "into: [] as u8[], size: 5, isBusy: false",
        before: `const { sd } = p.devices;
        p.watch("isBusy", () => { p.state.into.splice(${kept}); });
        p.watch("into", (into) => { if (p.state.isBusy) log(\`into \${into.length};\`); });`,
        task: `while (p.state.into.length < p.state.size) p.state.into.push(0);
        await sd.mount();
        await sd.write("/q", [1, 2, 3, 4, 5]);
        p.state.isBusy = true;
        const read = await sd.read("/q", p.state.into);
        await sleep(ms(5));
        if (read.ok) log(\`\${read.value}: \${p.state.into.join(" ")}\`);`,
      }),
    });
    expect(output.at(-1)).toBe(logged);
  },
  15_000,
);

test("mounts a card on SDMMC", async () => {
  const output = await run({
    board: S3,
    source: program({
      devices: `sd: new SdCard({ ${MMC_PINS}, frequency: hz(40_000_000) })`,
      task: `const mounted = await p.devices.sd.mount(); log(mounted.ok ? "mounted" : mounted.error);`,
    }),
  });
  expect(output).toEqual(["sdmmc 38 39 40 40000000 Hz", "mounted"]);
}, 15_000);

test.each([
  "no_card",
  "not_mounted",
  "not_found",
  "exists",
  "no_space",
  "buffer_overflow",
  "io_error",
  "invalid",
])(
  "passes on that a card fails with %s",
  async (error) => {
    const output = await run({
      board: "pico",
      defines: { SD_RESULT: `PANIO_SD_${error.toUpperCase()}` },
      source: program({
        devices: SD,
        task: `await p.devices.sd.mount();
        const seen = await p.devices.sd.remove("/a");
        if (!seen.ok && seen.error === "${error}") log(seen.error);`,
      }),
    });
    expect(output).toEqual([SD_LINE, error]);
  },
  15_000,
);

test("reads and writes arrays on the heap that move while the card is busy", async () => {
  const outputOf = (rounds: number) =>
    run({
      ...{ board: "pico", heapBytes: 4096, defines: { SHOW_HEAP: "1" } },
      source: program({
        devices: SD,
        state: "queued: [] as u8[], into: [] as u8[]",
        before: `
          const { sd } = p.devices;
          async function save(path: string, bytes: readonly u8[]) { return sd.write(path, bytes); }
          p.spawn(async () => {
            for (let i = 0; i < 90; i++) {
              p.state.queued.push(7);
              p.state.into.push(8);
              await sleep(ms(1));
            }
          });`,
        task: `p.state.queued.push(1, 2, 3);
          p.state.into.push(0, 0, 0, 0);
          await sd.mount();
          for (let i = 0; i < ${rounds}; i++) {
            await save("/q", p.state.queued);
            await sd.read("/q", p.state.into);
            const first = await sd.readText("/q", 100);
            await sd.write("/t", "other");
            const second = await sd.readText("/t");
            if (!first.ok || !second.ok) return;
            await sd.write("/line", \`\${first.value}\${second.value}\`);
          }
          log(p.state.into.slice(0, 5).join(" "));`,
      }),
    });
  const [once = [], often = []] = await Promise.all([outputOf(1), outputOf(4)]);
  expect(once.slice(1)).toEqual([
    SD_LINE,
    expect.stringMatching(/^\/q 07010203(?:07)*$/u),
    `/t ${hex("other")}`,
    expect.stringMatching(new RegExp(`^/line 07010203(?:07)*${hex("other")}$`, "u")),
    "7 1 2 3 7",
  ]);
  expect(often[0]).toBe(once[0]);
}, 30_000);

test("shares an SPI bus between a card and a display", async () => {
  const source = await compiledC({
    board: "pico",
    source: program({
      devices: `${SD}, tft: new ST7735S(board.spi0, { ${SPI}, dc: board.pins.GP21,
        cs: board.pins.GP1, width: 40, height: 24 })`,
      task: "await p.devices.sd.mount(); await p.devices.tft.init();",
    }),
  });
  expect(source).toContain("#define PANIO_ST7735S_SHARED_BUS");
}, 15_000);

test.each([
  ["pico", `${SD}, x: ${AXIS}`],
  [S3, `${CAMERA}, sd: new SdCard({ ${MMC_PINS} })`],
] satisfies readonly (readonly [BoardId, string])[])(
  "compiles devices that nothing uses for a %s",
  async (board, devices) => {
    await compiledC({ board, source: program({ devices, task: "" }) });
  },
  15_000,
);

/* ---- Diagnostics ---- */

const NANO_OLED = `oled: new SSD1306(board.i2c0, {
  sda: board.pins.A4, scl: board.pins.A5, width: 128, height: 32 })`;
const SUPERMINI_CAMERA = CAMERA_PINS.replace("GPIO15", "GPIO43")
  .replace("GPIO16", "GPIO44")
  .replace("GPIO17", "GPIO48")
  .replace("GPIO18", "GPIO3");
const UXGA = `width: 1600, height: 1200, format: "rgb565", usePsram: true`;

/** Each call changes what the next one gets. */
const NEXT = "function next(): i32 { p.state.count += 1; return p.state.count; }";
const SLOW_PATH = `async function path(): Promise<string> { await sleep(ms(1)); return "/a"; }`;

const REJECTIONS: Readonly<Record<string, Rejection>> = {
  "a path that the arguments of a returned operation wait for": {
    code: "AWAIT_POSITION",
    devices: SD,
    state: "bytes: [1, 2] as u8[]",
    before: `${SLOW_PATH}
      async function save() { return p.devices.sd.write(await path(), p.state.bytes); }`,
    task: "await save();",
  },
  "data that the arguments of a returned operation wait for": {
    code: "AWAIT_POSITION",
    devices: SD,
    before: `${SLOW_PATH} async function save() { return p.devices.sd.write("/b", await path()); }`,
    task: "await save();",
  },
  "a returned function whose arguments wait": {
    code: "AWAIT_POSITION",
    before: `${SLOW_PATH} async function show(text: string) { await sleep(ms(1)); log(text); }
      async function run() { return show(await path()); }`,
    task: "await run();",
  },
  "a path and data that depend on their order": {
    code: "EVALUATION_ORDER",
    devices: SD,
    state: "count: 0",
    before: NEXT,
    task: `await p.devices.sd.write(\`/\${next()}\`, \`\${next()}\`);`,
  },
  "options of a deep sleep that depend on their order": {
    code: "EVALUATION_ORDER",
    state: "count: 0",
    before: NEXT,
    task: `deepSleep({ after: ms(next()), level: p.state.count > 1 ? "low" : "high" });`,
  },
  "options of a move that depend on their order": {
    code: "EVALUATION_ORDER",
    devices: `x: ${AXIS}`,
    state: "count: 0",
    before: `function next(): u32 { p.state.count += 1; return p.state.count; }`,
    task: "await p.devices.x.move(5, { maxSpeed: next(), acceleration: p.state.count });",
  },
  "a target and an option that depend on their order": {
    code: "EVALUATION_ORDER",
    devices: `x: ${AXIS}`,
    state: "count: 0",
    before: `function next(): u32 { p.state.count += 1; return p.state.count; }`,
    task: "await p.devices.x.moveTo(p.state.count, { maxSpeed: next() });",
  },
  "places for a JPEG that depend on their order": {
    code: "EVALUATION_ORDER",
    devices: OLED,
    state: "count: 0",
    before: `${PICTURE} function next(): number { p.state.count += 1; return p.state.count; }`,
    task: "decodeJpegToCanvas(PICTURE, p.devices.oled.canvas, { x: next(), y: p.state.count });",
  },
  "the steps of a motor on the LED behind the radio": {
    code: "PIN_CAPABILITY",
    board: "picow",
    devices: "x: new Stepper(board.pins.LED, board.pins.GP3)",
    task: "",
  },
  "the enable of a motor on the LED behind the radio": {
    code: "PIN_CAPABILITY",
    board: "picow",
    devices: "x: new Stepper(board.pins.GP2, board.pins.GP3, { enable: board.pins.LED })",
    task: "",
  },
  "the cs of a card on the LED behind the radio": {
    code: "PIN_CAPABILITY",
    board: "picow",
    devices: SD.replace("board.pins.GP17", "board.pins.LED"),
    task: "",
  },
  "a JPEG in the flash of an AVR": {
    code: "UNSUPPORTED",
    board: "arduino-nano",
    devices: NANO_OLED,
    before: "const JPEG: readonly u8[] = [0xff, 0xd8, 0xff, 0xd9];",
    task: "decodeJpegToCanvas(JPEG, p.devices.oled.canvas);",
  },
  "a JPEG that a function gets from the flash of an AVR": {
    code: "UNSUPPORTED",
    board: "arduino-nano",
    devices: NANO_OLED,
    before: `const JPEG: readonly u8[] = [0xff, 0xd8, 0xff, 0xd9];
      function draw(jpeg: readonly u8[]): void { decodeJpegToCanvas(jpeg, p.devices.oled.canvas); }`,
    task: "draw(JPEG);",
  },
  "a deep sleep until a pin that cannot wake up the chip": {
    code: "PIN_CAPABILITY",
    board: S3,
    task: "deepSleep({ pin: board.pins.GPIO38 });",
  },
  "a deep sleep until the pin that holds the power": {
    code: "PIN_CAPABILITY",
    board: "m5stickc-plus2",
    task: "deepSleep({ pin: board.pins.GPIO4 });",
  },
  "a stepper motor with its direction on the step pin": {
    code: "PIN_CONFLICT",
    devices: "x: new Stepper(board.pins.GP2, board.pins.GP2)",
    task: "",
  },
  "a fifth stepper motor": {
    code: "LIMIT_EXCEEDED",
    devices: [0, 2, 4, 6, 8]
      .map((pin) => `m${pin}: new Stepper(board.pins.GP${pin}, board.pins.GP${pin + 1})`)
      .join(", "),
    task: "",
  },
  "a stepper motor that is too fast": {
    code: "DEVICE_OPTION",
    devices: "x: new Stepper(board.pins.GP2, board.pins.GP3, { maxSpeed: 200_000 })",
    task: "",
  },
  "a stepper motor and a servo on the same timer of an AVR": {
    code: "PWM_CONFLICT",
    board: "arduino-nano",
    devices: "x: new Stepper(board.pins.D2, board.pins.D3), s: new Servo(board.pins.D9)",
    task: "",
  },
  "a camera on a board without a port for it": {
    code: "UNSUPPORTED",
    board: "esp32-c6",
    devices: `cam: new Camera({ ${CAMERA_PINS} })`,
    task: "",
  },
  "a camera with PSRAM on a board without it": {
    code: "DEVICE_OPTION",
    board: "esp32-s3",
    devices: CAMERA,
    task: "",
  },
  "frames that do not fit the PSRAM": {
    code: "DEVICE_OPTION",
    board: "esp32-s3-supermini",
    devices: `cam: new Camera({ ${SUPERMINI_CAMERA}, ${UXGA} })`,
    task: "",
  },
  "frames of a size that no sensor has": {
    code: "DEVICE_OPTION",
    board: S3,
    devices: `cam: new Camera({ ${CAMERA_PINS}, width: 320, height: 200 })`,
    task: "",
  },
  "a chip on the I2C port of the camera": {
    code: "PIN_CONFLICT",
    board: S3,
    devices: `${CAMERA}, ${S3_OLED.replace("i2c0", "i2c1")}`,
    task: "",
  },
  "a picture for an array that cannot change": {
    code: "UNSUPPORTED",
    board: S3,
    devices: CAMERA,
    task: "await p.devices.cam.capture(new Uint8Array(4));",
  },
  "a picture for the state that a timer can replace, without a heap": {
    code: "ARRAY_REPLACED",
    board: S3,
    devices: CAMERA,
    state: "frame: new Uint8Array(4)",
    before: "p.every(ms(5), () => { p.state.frame = new Uint8Array(4); });",
    task: "await p.devices.cam.capture(p.state.frame);",
  },
  "a card on an AVR": {
    code: "UNSUPPORTED",
    board: "arduino-nano",
    devices: `sd: new SdCard(board.spi0, { sck: board.pins.D13, mosi: board.pins.D11,
      miso: board.pins.D12, cs: board.pins.D10 })`,
    task: "",
  },
  "a card on SDMMC of a chip without it": {
    code: "UNSUPPORTED",
    devices: "sd: new SdCard({ cmd: board.pins.GP2, clk: board.pins.GP3, d0: board.pins.GP4 })",
    task: "",
  },
  "a card on other pins than the SDMMC of an ESP32 has": {
    code: "BUS_PIN",
    board: "esp32",
    devices:
      "sd: new SdCard({ cmd: board.pins.GPIO15, clk: board.pins.GPIO14, d0: board.pins.GPIO4 })",
    task: "",
  },
  "a card with the cs of a display": {
    code: "PIN_CONFLICT",
    devices: `${SD}, tft: new ST7735S(board.spi0, { ${SPI}, dc: board.pins.GP21, cs: board.pins.GP17 })`,
    task: "",
  },
  "a second card": {
    code: "LIMIT_EXCEEDED",
    devices: `${SD}, other: new SdCard(board.spi0, { ${SPI}, miso: board.pins.GP16, cs: board.pins.GP20 })`,
    task: "",
  },
  "a text of a length that only shows at runtime": {
    code: "NOT_CONSTANT",
    devices: SD,
    state: "size: 9",
    task: `await p.devices.sd.readText("/a", p.state.size);`,
  },
  "an operation of a card that nothing waits for": {
    code: "FLOATING_PROMISE",
    devices: SD,
    task: "p.devices.sd.mount();",
  },
  "the text of a file after the task has read another, without a heap": {
    code: "BORROWED_TEXT",
    devices: SD,
    task: `const first = await p.devices.sd.readText("/a");
      const second = await p.devices.sd.readText("/b");
      if (first.ok && second.ok) log(first.value);`,
  },
  "the text of a file that another task can replace meanwhile, without a heap": {
    code: "BORROWED_TEXT",
    devices: SD,
    before: `p.spawn(async () => { await p.devices.sd.readText("/b"); });`,
    task: `const text = await p.devices.sd.readText("/a");
      if (text.ok) await p.devices.sd.write("/c", text.value);`,
  },
  "the text of a file in the state, without a heap": {
    code: "BORROWED_TEXT",
    devices: SD,
    state: `text: ""`,
    task: `const text = await p.devices.sd.readText("/a"); if (text.ok) p.state.text = text.value;`,
  },
};

test.each(Object.entries(REJECTIONS))("rejects %s", async (_, rejection) => {
  await expectRejection(rejection);
});

test("lets a stepper motor and PWM on other timers run on an AVR", async () => {
  const devices = "x: new Stepper(board.pins.D2, board.pins.D4), led: new Led(board.pins.D5)";
  const task = "p.devices.led.setBrightness(0.5); await p.devices.x.move(5);";
  const { diagnostics } = await compile({
    board: "arduino-nano",
    source: program({ devices, task }),
  });
  expect(diagnostics).toEqual([]);
});

test("switches the LED behind the radio", async () => {
  const devices = "led: new Led(board.pins.LED)";
  const source = program({ devices, task: "p.devices.led.toggle();" });
  await compiledC({ board: "picow", source });
}, 15_000);

/* ---- Firmware ---- */

await testFirmwares({
  [S3]: {
    symbols: ["panio_jpeg_decode", "esp_camera_init", "esp_psram_init", "panio_hal_sd_read_async"],
    source: program({
      devices: `${CAMERA}, ${S3_OLED}, sd: new SdCard({ ${MMC_PINS} })`,
      state: "frame: new Uint8Array(30_000)",
      task: `const { cam, oled, sd } = p.devices;
        log(wakeReason());
        const isReady = cam.init().ok;
        const mounted = await sd.mount();
        const lit = await oled.init();
        if (!isReady || !mounted.ok || !lit.ok) return;
        const taken = await cam.capture(p.state.frame);
        if (taken.ok) await sd.write(\`/\${taken.value.length}.jpg\`, p.state.frame);
        decodeJpegToCanvas(p.state.frame, oled.canvas, { scaleShift: 2 });
        await oled.flush();
        const note = await sd.readText("/note.txt");
        if (note.ok) log(note.value);
        deepSleep({ after: sec(60), pin: board.pins.GPIO0, level: "low" });`,
    }),
  },
  pico: {
    symbols: ["panio_hal_stepper_move_async", "panio_hal_sd_write_async", "panio_hal_deep_sleep"],
    source: program({
      devices: `${SD}, x: ${AXIS}`,
      task: `const { sd, x } = p.devices;
        const mounted = await sd.mount();
        if (!mounted.ok) return;
        await x.move(200);
        await sd.append("/log.txt", \`\${x.position()}\\n\`);
        deepSleep({ after: sec(60), pin: board.pins.GP9 });`,
    }),
  },
  "arduino-nano": {
    symbols: ["panio_hal_stepper_move_async", "panio_stepper_ramp_plan"],
    source: program({
      devices: "x: new Stepper(board.pins.D2, board.pins.D3, { enable: board.pins.D4 })",
      task: `p.devices.x.enable(); await p.devices.x.move(200); deepSleep({ after: sec(8) });`,
    }),
  },
});
