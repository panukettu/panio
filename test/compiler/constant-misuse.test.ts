import { expect, test } from "bun:test";

import type { Diagnostic } from "#compiler";

import { compile } from "./c11.ts";

const PRELUDE = `import { board } from "@0xp/panio/board";
import { Led, Motor, NeoPixel, PCA9685, Program, Servo, clamp, log, ms, sleep } from "@0xp/panio/std";
import type { f32, i32 } from "@0xp/panio/hal";
const COUNT = 8;
const program = new Program(board, {
  state: { count: 7, ratio: 0.5 as f32, isOn: false },
  devices: {
    led: new Led(board.pins.LED),
    strip: new NeoPixel(board.pins.GP2, COUNT),
    fan: new Motor({ in1: board.pins.GP10, in2: board.pins.GP11 }),
    servo: new Servo(board.pins.GP12),
    outputs: new PCA9685(board.i2c0, { sda: board.pins.GP4, scl: board.pins.GP5 }),
  },
});
const { led, strip, fan, servo, outputs } = program.devices;
const { state } = program;
`;

/** `//! CODE` ends each line that gets a diagnostic; text behind the code is a part of the message. */
const MARK = /\/\/! (?<code>\w+) ?(?<text>.*)$/u;

function expected(source: string) {
  return source.split("\n").flatMap((line, index) => {
    const { code, text = "" } = MARK.exec(line)?.groups ?? {};
    return code === undefined
      ? []
      : [{ line: index + 1, code, message: expect.stringContaining(text) }];
  });
}

async function check(body: string): Promise<readonly Diagnostic[]> {
  const source = `${PRELUDE}${body}\n`;
  const { diagnostics } = await compile({ board: "pico", source });
  expect(diagnostics).toMatchObject(expected(source));
  expect(diagnostics).toHaveLength(expected(source).length);
  return diagnostics;
}

const ERRORS: readonly (readonly [string, string])[] = [
  [
    "pixels outside the strip",
    `const cfg = { enabled: true, pixel: 8 };
    program.every(ms(5), () => {
      if (state.isOn) strip.setPixel(COUNT, 1, 2, 3); //! NUMBER_RANGE no pixel 8; its pixels are 0..7
      strip.setHsv(-1, 120, 1, 1); //! NUMBER_RANGE no pixel -1
      if (cfg.enabled) strip.setPixel(cfg.pixel, 1, 2, 3); //! NUMBER_RANGE no pixel 8
      strip.setHsv(strip.count, 240, 1, 1); //! NUMBER_RANGE no pixel 8
    });`,
  ],
  [
    "ratios that the driver would clamp",
    `program.spawn(async () => {
      led.setBrightness(128); //! NUMBER_RANGE \`duty\` must be in 0..1; 128 acts like 1
      strip.setHsv(0, 120, 100, 1); //! NUMBER_RANGE \`s\`
      strip.setHsv(0, 120, 1, 255); //! NUMBER_RANGE \`v\`
      fan.drive(-100); //! NUMBER_RANGE \`speed\` must be in -1..1; -100 acts like -1
      const sent = await outputs.setDuty(0, 50); //! NUMBER_RANGE \`duty\`
      log(sent.ok ? "ok" : sent.error);
    });`,
  ],
  [
    "pulses that do not fit their type",
    `program.every(ms(5), () => {
      servo.writeUs(-5); //! NUMBER_RANGE -5 does not fit \`u16\`
      servo.writeUs(70000); //! NUMBER_RANGE 70000 does not fit \`u16\`
      servo.writeUs(1500.5); //! LOSSY_NUMBER
      servo.writeUs(1 / 0); //! LOSSY_NUMBER
      servo.writeUs(1500);
      servo.write(45.5);
    });`,
  ],
  [
    "clamps with swapped limits",
    `program.every(ms(5), () => {
      log(\`\${clamp(state.count, 100, 0)}\`); //! NUMBER_RANGE 100 is larger than 0
      log(\`\${clamp(state.count, 16777217, 16777216)}\`); //! NUMBER_RANGE 16777217 is larger
    });`,
  ],
];

test.each(ERRORS)("rejects %s", async (_, body) => {
  const diagnostics = await check(body);
  expect(new Set(diagnostics.map(({ severity }) => severity))).toEqual(new Set(["error"]));
});

const HELPERS = 20;

/** Helpers that each await the one before twice, so the last one sleeps 2 ** HELPERS ms. */
const CHAIN = Array.from(
  { length: HELPERS },
  (_, id) => `async function f${id + 1}(): Promise<void> { await f${id}(); await f${id}(); }`,
).join("\n");

const WARNINGS: readonly (readonly [string, string])[] = [
  [
    "divisions by zero",
    `const STEPS = 4;
    const PHASE = 10 % (STEPS - 4); //! DIVISION_BY_ZERO
    const EVERY = 0;
    const length = 0;
    const NOTHING: f32 = 0 / 0; //! DIVISION_BY_ZERO
    function share(total: i32): f32 {
      return total / (STEPS - 4); //! DIVISION_BY_ZERO
    }
    program.every(ms(5), () => {
      let left = state.count;
      left %= 0; //! DIVISION_BY_ZERO
      left %= length; //! DIVISION_BY_ZERO
      let part = state.count;
      part /= 0; //! DIVISION_BY_ZERO
      log(\`\${left} \${part} \${share(3)} \${PHASE} \${NOTHING}\`);
      log(\`\${state.ratio % 0}\`); //! DIVISION_BY_ZERO
      log(\`\${state.ratio / 0}\`); //! DIVISION_BY_ZERO
      if (state.count % EVERY === 0) log("every"); //! DIVISION_BY_ZERO
    });`,
  ],
  [
    "sleeps as long as the interval",
    `program.every(ms(100), async () => { //! SLOW_HANDLER at least 100 ms
      led.toggle();
      await sleep(ms(100));
    });`,
  ],
  [
    "sleeps longer than the interval in helpers and counted loops",
    `const PAUSE = ms(20);
    async function blink(): Promise<void> {
      led.on();
      await sleep(PAUSE);
      led.off();
    }
    async function tick(): Promise<void> {
      await blink();
      for (let i = 0; i < 3; i++) {
        await blink();
      }
      if (state.isOn) return;
      await sleep(ms(500));
    }
    program.every(ms(50), tick); //! SLOW_HANDLER at least 80 ms`,
  ],
  [
    "sleeps in both branches",
    `program.every(ms(10), async () => { //! SLOW_HANDLER at least 10 ms
      if (state.isOn) await sleep(ms(15));
      else await sleep(ms(10));
    });`,
  ],
  [
    "sleeps in a long chain of helpers",
    `async function f0(): Promise<void> { await sleep(ms(1)); }
    ${CHAIN}
    program.every(ms(5), f${HELPERS}); //! SLOW_HANDLER at least ${2 ** HELPERS} ms`,
  ],
];

test.each(WARNINGS)(
  "warns about %s",
  async (_, body) => {
    const diagnostics = await check(body);
    expect(new Set(diagnostics.map(({ severity }) => severity))).toEqual(new Set(["warning"]));
  },
  5000,
);

test.each([
  [
    "infinity written as a division",
    `const LIMIT: f32 = 1 / 0;
    program.every(ms(5), () => log(\`\${state.ratio < LIMIT} \${state.ratio > -1 / 0}\`));`,
  ],
  [
    "divisions that a tested constant switches off",
    `const EVERY = 0;
    const REPORT = 0;
    const SKIP = REPORT * 2;
    const empty: readonly i32[] = [];
    function show(count: i32): void {
      if (count % EVERY === 0) log("shown");
    }
    program.every(ms(5), () => {
      if (EVERY > 0) show(state.count);
      for (let i = 0; REPORT > 0 && i < state.count; i++) state.count = i % REPORT;
      log(\`\${state.count % SKIP} \${state.count / empty.length}\`);
    });`,
  ],
  [
    "divisions behind a switch on their constant",
    `const EVERY = 0;
    program.every(ms(5), () => {
      switch (EVERY as number) {
        case 0:
          return;
      }
      state.count %= EVERY;
    });`,
  ],
  [
    "a pixel that a tested constant switches off",
    `const STATUS = -1;
    program.every(ms(5), async () => {
      if (STATUS >= 0) strip.setPixel(STATUS, 1, 2, 3);
      await strip.show();
    });`,
  ],
  [
    "limits that only differ by rounding",
    `program.every(ms(5), () => {
      led.setBrightness(clamp(state.ratio, 0.1 + 0.2, 0.3));
      led.setBrightness(1 - 0.8 - 0.2);
    });`,
  ],
  [
    "the ends of every range",
    `program.spawn(async () => {
      strip.setPixel(0, 1, 2, 3);
      strip.setHsv(7, 360, 0, 1);
      await strip.show();
      led.setBrightness(1);
      fan.drive(-1);
      fan.drive(NaN);
      log(\`\${clamp(state.count, 5, 5)}\`);
    });`,
  ],
  [
    "values that only the device knows",
    `program.every(ms(5), async () => {
      const { count, ratio } = state;
      strip.setPixel(count + 8, 1, 2, 3);
      await strip.show();
      led.setBrightness(ratio * 200);
      log(\`\${count % (count - 7)} \${clamp(count, count, 0)}\`);
    });`,
  ],
  [
    "sleeps that not every run has to pass",
    `program.every(ms(100), async () => {
      await sleep(ms(99));
      if (state.isOn) await sleep(ms(100));
      for (let i = 0; i < state.count; i++) await sleep(ms(50));
      for (let i = 0; i < 9; i++) {
        if (state.isOn) break;
        await sleep(ms(50));
      }
      if (state.isOn) return;
      await sleep(ms(100));
    });`,
  ],
])("accepts %s", async (_, body) => {
  await check(body);
});
