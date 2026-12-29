import { expect, test } from "bun:test";

import { compile, execute } from "./c11.ts";

const IMPORTS = `import { board } from "@0xp/panio/board";
import { Program, deepSleep, log, ms, sec, sleep } from "@0xp/panio/std";
import type { u8, u16, u32, i8, i16, i32, f32 } from "@0xp/panio/hal";
`;

const SETTINGS = `const p = new Program(board, {
  state: { level: 0, led: { on: false }, mode: "auto" as "auto" | "manual" },
  persist: { keys: ["level", "led", "mode"], limit: sec(2) },
});
const { state } = p;
log(\`\${state.level} \${state.led.on} \${state.mode} \`);
`;

test("every cut of an EEPROM save restores one complete generation before user code", async () => {
  await execute({
    board: "arduino-nano",
    harness: "test/compiler/persist-cuts.c",
    source:
      IMPORTS +
      SETTINGS +
      `
      p.watch("level", (value, prev) => log(\`\${prev}->\${value} \`));
      p.watch("level", async (value, prev) => { log(\`\${prev}->\${value} \`); await sleep(ms(1)); });
      p.every(ms(100), () => {
        state.level++;
        state.led.on = state.level > 50;
        if (state.led.on) state.mode = "manual";
      });`,
  });
});

test("AVR detects a bad EEPROM byte and retries the same value after another edit", async () => {
  await execute({
    board: "arduino-nano",
    harness: "test/compiler/persist-retry.c",
    source:
      IMPORTS +
      `
      const p = new Program(board, { state: { level: 0 }, persist: ["level"] });
      log(\`\${p.state.level}\`);
      p.state.level = 42;
      p.spawn(async () => {
        await sleep(ms(4500));
        p.state.level++;
        p.state.level--;
      });`,
  });
});

test("RP2 appends core 1 changes, skips reversions and replaces only a full sector", async () => {
  await execute({
    board: "pico",
    harness: "test/compiler/persist-dual.c",
    defines: { PANIO_CORES: "2" },
    source:
      IMPORTS +
      SETTINGS +
      `
      p.spawn1(async () => {
        state.led.on = true;
        await sleep(ms(2100));
        state.led.on = false;
        state.led.on = true;
        await sleep(ms(2500));
        for (;;) {
          state.level++;
          await sleep(ms(2100));
        }
      });`,
  });
});

test("deep sleep flushes and a new build matches by path, size and literal text", async () => {
  const harness = "test/compiler/persist-update.c";
  const old =
    IMPORTS +
    `
    const p = new Program(board, { state: {
      mode: "auto" as "auto" | "manual", old: true, x: 0 as u16,
      data: { a: 0 as u8, b: 0 as i8, c: 0 as i16, d: 0 as i32, e: 0 as u32, f: 0 as f32 },
    }, persist: ["old", "mode", "x", "data"] });
    const { state } = p;
    const { data } = state;
    state.mode = "manual";
    state.x = 9;
    data.a = 255; data.b = -2; data.c = -300; data.d = -70000; data.e = 3000000000; data.f = 2.5;
    deepSleep();`;
  const image = await execute({ board: "arduino-nano", source: old, harness });
  const source =
    IMPORTS +
    `
    const p = new Program(board, { state: {
      extra: "new" as "new" | "other", x: 1 as i16,
      data: { e: 1 as u32, a: 1 as u8, f: 1 as f32, b: 1 as i8, d: 1 as i32, c: 1 as i16 },
      mode: "auto" as "manual" | "auto",
    }, persist: ["extra", "data", "x", "mode"] });
    const { state } = p;
    const { data } = state;
    log(\`\${state.extra} \${state.x} \${state.mode} \${data.a} \${data.b} \${data.c} \${data.d} \${data.e} \${data.f === 2.5}\`);`;
  const app = { board: "arduino-nano", harness, defines: { IMAGE: `"${image}"` } } as const;
  expect(await execute({ ...app, source })).toBe("new 1 manual 255 -2 -300 -70000 3000000000 true");
  const changed = source.replace('"manual"', '"off"');
  expect(await execute({ ...app, source: changed })).toStartWith("new 1 auto ");
  const shorter =
    IMPORTS +
    `
    const state: { mode: "manual" | "auto" } = { mode: "auto" };
    const p = new Program(board, { state, persist: ["mode"] });
    log(p.state.mode);`;
  expect(await execute({ ...app, source: shorter })).toBe("manual");
});

test.each([
  ['label: "text"', '"label"', /booleans, numbers and unions of string literals/u],
  ["led: { xs: [1] }", '"led"', /booleans, numbers and unions of string literals/u],
  ["x: 0", '"x", "x"', /more than once/u],
  ["x: 0", '"absent"', /not assignable/u],
])("rejects unsupported persist keys in %s, %s", async (state, keys, message) => {
  const source =
    IMPORTS + `const p = new Program(board, { state: { ${state} },\n  persist: [${keys}] });`;
  const { diagnostics } = await compile({ board: "pico", source });
  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      severity: "error",
      message: expect.stringMatching(message),
      line: 5,
      col: keys.lastIndexOf('", "') < 0 ? 13 : 18,
    }),
  );
});

test("two records must fit the board's EEPROM", async () => {
  const fields = Array.from({ length: 20 }, (_, i) => `f${i}: 0`).join(", ");
  const source =
    IMPORTS +
    `new Program(board, { state: { group: { ${fields} }, x: 0, y: 1 }, persist: ["group","x","y"] });`;
  const { diagnostics } = await compile({ board: "arduino-uno-v2", source });
  expect(diagnostics.filter((d) => d.code === "LIMIT_EXCEEDED")).toHaveLength(1);
  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      severity: "error",
      code: "LIMIT_EXCEEDED",
      message: expect.stringContaining("EEPROM"),
    }),
  );
});

test("the Nano memory budget includes the save task, the record and EEPROM progress", async () => {
  const source =
    IMPORTS +
    `const p = new Program(board, { state: { x: 0 }, persist: ["x"] }); log(\`\${p.state.x}\`);`;
  const withSettings = await compile({ board: "arduino-nano", source });
  const without = await compile({ board: "arduino-nano", source: source.replace('["x"]', "[]") });
  expect(without.output?.features.persist).toBeUndefined();
  expect(withSettings.report?.tasks).toBe(1);
  expect(withSettings.memory?.totalSramBytes).toBe((without.memory?.totalSramBytes ?? 0) + 43);
});

test("ESP32 recovers unusable NVS and serializes a concurrent core 1 flush", async () => {
  await execute({
    board: "esp32-s3",
    harness: "test/compiler/persist-nvs.c",
    defines: { PANIO_CORES: "2" },
    source:
      IMPORTS +
      `
      const p = new Program(board, { state: { x: 0 }, persist: ["x"] });
      log(\`\${p.state.x}\`);
      p.state.x = 1;
      p.spawn1(async () => { p.state.x = 2; });`,
  });
});

const INITIAL = `
  type State = { mode: "auto" | "manual"; level: number };
  const initial = { mode: "auto" as const, level: 0 };`;

test.each([
  'const state: State = initial; const p = new Program(board, { state, persist: ["mode", "level"] });',
  'const p = new Program(board, { state: initial as State, persist: ["mode", "level"] });',
  'const p = new Program<typeof board, State>(board, { state: initial, persist: ["mode", "level"] });',
  'const state: State = initial; const config = { state, persist: ["mode", "level"] as const }; const p = new Program(board, config);',
])("uses the state type of %s", async (declaration) => {
  const app = { board: "arduino-nano", harness: "test/compiler/persist-update.c" } as const;
  const source = IMPORTS + INITIAL + declaration;
  const image = await execute({
    ...app,
    source:
      source +
      `
    p.state.mode = "manual"; p.state.level = 42; deepSleep();`,
  });
  const result = await execute({
    ...app,
    defines: { IMAGE: `"${image}"` },
    source:
      source +
      `
    log(\`\${p.state.mode} \${p.state.level}\`);`,
  });
  expect(result).toBe("manual 42");
});

test("deep sleep completes an in-flight EEPROM save before flushing newer changes across sequence wrap", async () => {
  const app = { board: "arduino-nano", harness: "test/compiler/persist-update.c" } as const;
  const source =
    IMPORTS + `const p = new Program(board, {state: { level: 0 }, persist: ["level"] });`;
  const image = Buffer.from(
    await execute({
      ...app,
      source:
        source +
        `
    p.state.level = 42;
    p.spawn(async () => { await sleep(ms(2005)); p.state.level = 43; deepSleep(); });`,
    }),
    "hex",
  );
  const read = source + "log(`\${p.state.level}`);";
  const first = image.subarray(0, 20);
  const second = image.subarray(512, 532);
  for (const [record, seq] of [
    [first, 0xffffffff],
    [second, 0],
  ] as const) {
    record.writeUInt32LE(seq, 4);
    record.writeUInt32LE(
      Bun.hash.crc32(Buffer.concat([record.subarray(0, 8), record.subarray(12)])),
      8,
    );
  }
  expect(
    await execute({ ...app, source: read, defines: { IMAGE: `"${image.toString("hex")}"` } }),
  ).toBe("43");
  second.fill(0xff);
  expect(
    await execute({ ...app, source: read, defines: { IMAGE: `"${image.toString("hex")}"` } }),
  ).toBe("42");
});
