import { expect, test } from "bun:test";

import type { BoardId } from "#boards";

import { compile } from "./c11.ts";

const PRELUDE = `import { board } from "@0xp/panio/board";
import { asU32, type f32, type i32, type u8, type u32 } from "@0xp/panio/hal";
import { Button, Channel, HIGH, In, Led, Program, clamp, log, ms, now, nowUs, sleep } from "@0xp/panio/std";
const program = new Program(board, {
  state: { a: 0, b: 0, page: 0 as u8, go: false, text: "off", deadline: 0 as u32, xs: [3, 1, 2], ys: [0], log: [] as number[] },
  devices: {
    button: new Button(board.pins.GP15, { pull: "up" }),
    pin: new In(board.pins.GP14, HIGH),
    led: new Led(board.pins.LED),
  },
});
const { state, devices: { button, pin, led } } = program;
const queue = new Channel<number, 4>(4);
`;

function task(body: string): string {
  return `program.spawn(async () => {\n${body}\n});`;
}

interface Problem {
  readonly code: string;
  readonly line: number;
  readonly message: string;
}

/** What `panio check` says about a program without errors. */
async function problems(source: string, board: BoardId = "pico"): Promise<readonly Problem[]> {
  const { diagnostics } = await compile({ board, source: PRELUDE + source });
  expect(diagnostics.filter(({ severity }) => severity === "error")).toEqual([]);
  return diagnostics.map(({ code, line, message }) => ({ code, line, message }));
}

/** The lines that end with `//!`. */
function marked(source: string): readonly number[] {
  const lines = (PRELUDE + source).split("\n");
  return lines.flatMap((text, index) => (text.trimEnd().endsWith("//!") ? [index + 1] : []));
}

async function expectSilent(source: string): Promise<void> {
  expect(await problems(source)).toEqual([]);
}

async function expectWarnings(code: string, message: string, source: string): Promise<void> {
  const lines = marked(source);
  expect(lines).not.toEqual([]);
  expect(await problems(source)).toEqual(
    lines.map((line) => ({ code, line, message: expect.stringContaining(message) })),
  );
}

/* ---- BLOCKING_LOOP ---- */

test.each([
  ["an endless loop", "never pauses", task(`while (true) { led.toggle(); } //!`)],
  ["an endless loop with a number", "never pauses", task("while (1) led.toggle(); //!")],
  [
    "an endless loop with a `break` for the switch in it",
    "never pauses",
    task(`while (true) { //!
      switch (state.a) { case 1: log("one"); break; default: log("other"); }
    }`),
  ],
  [
    "a loop that leaves by state that it does not change",
    "`program.state.a`",
    task("while (true) { if (program.state.a > 10) break; } //!"),
  ],
  [
    "an `await` that only runs on the way out",
    "`state.go`",
    task(`while (true) { //!
      if (state.go) { await sleep(ms(5)); return; }
    }`),
  ],
  ["a loop that waits for state", "`state.go`", task("while (!state.go) {} //!")],
  [
    "a loop that waits for state through helpers",
    "`state.go`",
    `function isReady(): boolean { return state.go; }
    function wait(): void { while (!isReady()) led.toggle(); } //!
    ${task("wait();")}`,
  ],
  [
    "a button, whose state only a handler updates",
    "`button.isPressed()`",
    task(`do { //!
      led.toggle();
    } while (!button.isPressed());`),
  ],
  [
    "a channel that nothing in the loop reads",
    "`queue.isEmpty()`",
    `${task("while (queue.isEmpty()) {} //!")}
    ${task("await queue.send(1);")}`,
  ],
  [
    "a counter that the loop forgets to change",
    "`i`",
    task(`let i = 0;
    while (i < 3) { state.xs[i] = 0; } //!
    i += 1;`),
  ],
  [
    "state that only the same core changes, on core 1",
    "`state.go`",
    `program.spawn1(async () => { while (!state.go) {} }); //!
    program.spawn1(async () => { state.go = true; });`,
  ],
])("BLOCKING_LOOP for %s", async (_, message, source) => {
  await expectWarnings("BLOCKING_LOOP", message, source);
});

test.each([
  ["the clock", "const t = now(); while (now() - t >>> 0 < 5000) {} //!"],
  [
    "the clock next to a test of something else",
    "const t = now(); while ((now() - t) >>> 0 < 5000) { if (state.a < 0) break; } //!",
  ],
  [
    "the microsecond clock",
    "const t = nowUs(); while ((nowUs() - t) >>> 0 < 2 * 1000) led.toggle(); //!",
  ],
  [
    "a `break` by the clock",
    "const t = now(); while (true) { if ((now() - t) >>> 0 > 50) break; } //!",
  ],
])("BLOCKING_LOOP for a loop that waits for %s", async (_, body) => {
  await expectWarnings("BLOCKING_LOOP", "`await sleep(...)` inside it", task(body));
});

test("BLOCKING_LOOP for a pin without a time limit", async () => {
  await expectWarnings("BLOCKING_LOOP", "over a limit", task("while (!pin.read()) {} //!"));
  await expectWarnings("BLOCKING_LOOP", "over a limit", task("while (!pin.active()) {} //!"));
});

test("BLOCKING_LOOP for an array of the task, which nothing else can change", async () => {
  const source = task("const buf = [0, 0]; while ((buf[0] ?? 0) < 10) {} //!");
  await expectWarnings("BLOCKING_LOOP", "`buf`, so it never ends", source);
});

const FLAG = "program.spawn1(async () => { state.go = true; });";

test.each([
  ["a task", task("while (!state.go) {} //!"), "it; `await program.until(...)` inside it"],
  [
    "a handler",
    "program.every(ms(50), () => { while (!state.go) {} }); //!",
    "`async`, and `await program.until(...)`",
  ],
  ["the module body", `while (!state.go) {} //!\n${FLAG}`, "started with `program.spawn`, and"],
])("BLOCKING_LOOP tells how to wait in %s", async (_, source, advice) => {
  await expectWarnings("BLOCKING_LOOP", advice, source);
});

test.each([
  [
    "a search that changes its own variable",
    task(`let i = 0;
    while (true) { if (state.xs[i] === 2) break; i += 1; }
    log(\`\${i}\`);`),
  ],
  [
    "a queue that the loop drains",
    task(
      `while (true) { const item = queue.tryRecv(); if (item === undefined) break; log("got"); }`,
    ),
  ],
  [
    "a helper that changes the state",
    `function step(): void { state.a += 1; }
    ${task("while (state.a < 10) step();")}`,
  ],
  ["an array that the loop shortens", task("while (state.xs.length > 1) state.xs.pop();")],
  ["a loop that always leaves in its first round", task("while (true) { state.a += 1; break; }")],
  ["a loop that pauses", task("while (!state.go) await sleep(ms(5));")],
  ["a pause of microseconds", task("const t = nowUs(); while ((nowUs() - t) >>> 0 < 50) {}")],
  [
    "a pin with a timeout of microseconds",
    task("const t = nowUs(); while (!pin.read() && (nowUs() - t) >>> 0 < 200) {}"),
  ],
  [
    "a pin that it leaves over a limit",
    task(`const start = nowUs();
    while (!pin.read()) { if ((nowUs() - start) >>> 0 > 30_000) break; }`),
  ],
  [
    "waits as the warnings suggest",
    `program.every(ms(50), async () => { while (!state.a) await sleep(ms(1)); });
    ${task("while (!state.go) await sleep(ms(1));")}`,
  ],
  [
    "a limit in microseconds that only the device knows, next to a test of something else",
    task(`const t = nowUs();
    while ((nowUs() - t) >>> 0 < state.deadline) { if (state.a > 1000) break; }`),
  ],
  [
    "a short limit next to a long one",
    task("const t = nowUs(); while ((nowUs() - t) >>> 0 < 20 && now() > 100) {}"),
  ],
  [
    "ways out in all cases of a `switch`",
    task("while (state.go) { switch (state.a) { case 1: return; default: return; } }"),
  ],
  ["ways out in both branches", task("while (state.go) { if (state.a > 0) return; else break; }")],
  [
    "the only task on core 1, which never pauses",
    "program.spawn1(async () => { for (;;) led.toggle(); });",
  ],
  [
    "state that core 1 changes",
    `${task("while (!state.go) {}")}
    program.spawn1(async () => { state.go = true; });`,
  ],
  [
    "state that core 0 changes",
    `program.spawn1(async () => { while (!state.go) {} });
    program.every(ms(5), () => { state.go = true; });`,
  ],
  [
    "a channel that core 1 fills",
    `${task("while (queue.isEmpty()) {}")}
    program.spawn1(async () => { await queue.send(1); });`,
  ],
  [
    "the clock on core 1, which has nothing else to do",
    "program.spawn1(async () => { const t = now(); while ((now() - t) >>> 0 < 50) {} });",
  ],
  [
    "the clock before anything runs",
    "const booted = now(); while ((now() - booted) >>> 0 < 50) {}",
  ],
])("no BLOCKING_LOOP for %s", async (_, source) => {
  await expectSilent(source);
});

/* ---- CLOCK_WRAP ---- */

test.each([
  ["a variable", 'const end = now() + 1000; if (now() < end) log("x"); //!', "49.7 days"],
  [
    "the other operand order",
    'const end = nowUs() + 1000; if (end <= nowUs()) log("x"); //!',
    "71.6 minutes",
  ],
  ["a sum in the comparison", 'const t = now(); if (now() > t + 1000) log("x"); //!', "49.7 days"],
  [
    "a state field",
    'state.deadline = now() + 1000; await sleep(ms(5));\nif (now() >= state.deadline) log("x"); //!',
    "49.7 days",
  ],
  [
    "a deadline that moves on",
    'let next = now(); next += 500; await sleep(ms(5));\nif (now() >= next) log("x"); //!',
    "49.7 days",
  ],
  [
    "a sum with a variable",
    'let delay = 500; delay += 100; const end = now() + delay; if (now() >= end) log("x"); //!',
    "49.7 days",
  ],
  ["the time left", 'const end = now() + 1000; if (end - now() > 0) log("x"); //!', "49.7 days"],
])("CLOCK_WRAP for a deadline in %s", async (_, body, period) => {
  await expectWarnings("CLOCK_WRAP", `starts over every ${period}`, task(body));
});

test.each([
  ["in the comparison", 'if (now() - t >= 1000) log("x"); //!'],
  ["in an `f32`", 'const elapsed: f32 = now() - t; //!\nif (elapsed >= 1000) log("x");'],
  ["that `asU32` turns into 0", 'if (asU32(now() - t) >= 1000) log("x"); //!'],
  ["in a variable", 'const elapsed = now() - t; //!\nif (1000 < elapsed) log("x");'],
])("CLOCK_WRAP for a plain difference %s", async (_, body) => {
  await expectWarnings(
    "CLOCK_WRAP",
    "write `(now() - t) >>> 0`",
    task(`const t = now();\n${body}`),
  );
});

test("no CLOCK_WRAP for differences that wrap, times since boot and other sums", async () => {
  await expectSilent(
    task(`const t = now();
    const elapsed: u32 = now() - t;
    const signed: i32 = now() - t;
    const since = (now() - t) >>> 0;
    const limit = state.a + 1000;
    if ((now() - t) >>> 0 < 1000 || elapsed > 5 || signed > 5 || since > limit) log("x");
    if (now() > 5000 || now() % 1000 < 500) log("y");`),
  );
});

test.each([
  ["a check for the wrap", 'if (now() - t < 0) log("x");'],
  [
    "a deadline that is checked for the wrap",
    `const end = (t + 500) >>> 0;
    if (end < t ? now() < t && now() >= end : now() < t || now() >= end) log("x");`,
  ],
  ["code behind such a check", 'const n = now(); if (n < t) return; if (n - t > 10) log("x");'],
])("no CLOCK_WRAP for %s", async (_, body) => {
  await expectSilent(task(`const t = now(); await sleep(ms(5)); ${body}`));
});

test("no CLOCK_WRAP for a helper that never gets two times", async () => {
  await expectSilent(`function greater(a: number, b: number): boolean { return a > b; }
    ${task(`const t = now();
    if (greater(t, 100) || greater(state.a, t + 100)) log("x");`)}`);
});

/** Following both sides of each sum took 10 s for 21 of them, and twice as long for each more. */
test("looks at each variable of a long chain once", async () => {
  const sums = Array.from({ length: 25 }, (_, at) => `let x${at + 1} = x${at} + x${at};`);
  const body = `let x0 = state.a;\n${sums.join("\n")}\nif (x25 > now()) log("x");`;
  await expectSilent(task(body));
}, 20_000);

/* ---- WATCH_CYCLE ---- */

test.each([
  ["counts on", `program.watch("a", () => { state.a += 1; }); //!`],
  ["counts on from its argument", `program.watch("a", (a) => { program.state.a = a - 1; }); //!`],
  ["flips a flag", `program.watch("go", (go) => { state.go = !go; }); //!`],
  [
    "counts on, although another one starts again",
    `program.watch("a", (a) => { state.a = a + 1; }); //!
    program.watch("go", () => { state.a = 0; });`,
  ],
  [
    "changes its field in a helper",
    `function bump(): void { state.a++; } //!
    program.watch("a", () => bump());`,
  ],
])("WATCH_CYCLE for a watcher that %s", async (_, source) => {
  await expectWarnings("WATCH_CYCLE", "schedules the next run", source);
});

test("WATCH_CYCLE once for watchers that start each other", async () => {
  await expectWarnings(
    "WATCH_CYCLE",
    "keep scheduling each other",
    `program.watch("a", (a) => { state.b = a + 1; });
    program.watch("b", (b) => { state.a = b + 1; }); //!`,
  );
});

test.each([
  ["an element", "xs[0] = 5;"],
  ["the order", "xs.sort((a, b) => a - b);"],
  ["the whole array", "state.xs = [1, 2, 3];"],
])("WATCH_CYCLE for a watcher that writes %s of its array", async (_, body) => {
  await expectWarnings(
    "WATCH_CYCLE",
    "even when the value is unchanged",
    `program.watch("xs", (xs) => { ${body} }); //!`,
  );
});

test.each([
  ["a constant", `program.watch("a", () => { state.a = 7; });`],
  ["a text", `program.watch("text", () => { state.text = "on"; });`],
  ["a clamped value", `program.watch("a", (a) => { state.a = clamp(a, 0, 9); });`],
  ["a value that it rounds", `program.watch("a", (a) => { state.a = a & ~7; });`],
  ["a step from another value", `program.watch("a", () => { state.a = state.xs.length + 1; });`],
  ["a count with an end", `program.watch("a", (a) => { if (a < 10) state.a = a + 1; });`],
  [
    "a count that it limits",
    `program.watch("a", () => { state.a += 1; if (state.a > 9) state.a = 9; });`,
  ],
  [
    "a step there and a step back",
    `program.watch("a", (a) => { state.b = a + 1; });
    program.watch("b", (b) => { state.a = b - 1; });`,
  ],
  [
    "a flag that it clears",
    `program.watch("go", (go) => { if (!go) return; state.a += 1; state.go = false; });`,
  ],
  [
    "two units of one value",
    `program.watch("a", (a) => { state.b = a * 2; });
    program.watch("b", (b) => { state.a = b >> 1; });`,
  ],
  [
    "a step before the next watcher of the field starts it again",
    `program.watch("a", (a) => { state.a = a + 1; });
    program.watch("a", () => { state.a = 0; });`,
  ],
  [
    "a step before a watcher that it starts takes it back",
    `program.watch("a", (a) => { state.b = a; state.a = a + 1; });
    program.watch("b", () => { state.a = 0; });`,
  ],
  ["the order of one element", `program.watch("ys", (ys) => { ys.reverse(); });`],
  [
    "the order of an array that it empties",
    `program.every(ms(5), () => { if (state.log.length < 4) state.log.push(1); });
    program.watch("log", (all) => { all.sort((a, b) => a - b); while (all.length > 0) all.pop(); });`,
  ],
  ["another field", `program.watch("a", () => { state.b += 1; });`],
  [
    "steps with a pause",
    `program.watch("a", async (a) => { await sleep(ms(5)); state.a = a + 1; });`,
  ],
  ["a shorter array", `program.watch("xs", (xs) => { while (xs.length > 2) xs.shift(); });`],
  ["an empty array", `program.watch("xs", (xs) => { log("x"); xs.length = 0; });`],
  ["another array", `program.watch("xs", (xs) => { state.ys[0] = xs.length; });`],
])("no WATCH_CYCLE for a watcher that writes %s", async (_, source) => {
  await expectSilent(source);
});
