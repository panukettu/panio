import { expect, test } from "bun:test";
import { join } from "node:path";

import { type BoardId, getBoard } from "#boards";
import { compileProject } from "#compiler";

import { compile } from "./c11.ts";

const PRELUDE = `import { board } from "@0xp/panio/board";
import { Button, Channel, DigitalIn, Led, Program, Stepper, log, ms, now, sleep } from "@0xp/panio/std";
const program = new Program(board, {
  state: { count: 0, go: false, xs: [1, 2] },
  devices: {
    led: new Led(board.pins.LED),
    button: new Button(board.pins.GP15, { pull: "up" }),
    motor: new Stepper(board.pins.GP2, board.pins.GP3),
  },
});
const { state, devices: { led, button, motor } } = program;
const queue = new Channel<number, 4>(4);
`;

async function check(body: string, board: BoardId = "pico") {
  const { diagnostics } = await compile({ board, source: `${PRELUDE}${body}\n` });
  return diagnostics.map(({ code, message }) => ({ code, message }));
}

function when(condition: string): string {
  return `program.when(${condition}, () => log("met"));`;
}

function task(body: string): string {
  return `program.spawn(async () => { ${body} });`;
}

test.each([
  ["changes state", when("() => (state.count += 1) > 3"), "changes `state.count`"],
  [
    "changes an array through another name",
    `function first(): boolean { const ys = state.xs; ys[0] = 9; return true; }\n${when("first")}`,
    "changes `ys`",
  ],
  ["changes an array", when("() => state.xs.reverse().length > 1"), "changes `state.xs`"],
  ["controls a device", when("() => { led.toggle(); return true; }"), "`led.toggle()`"],
  [
    "controls a device in a helper",
    `function flip(): boolean { led.toggle(); return led.isOn(); }\n${when("() => flip()")}`,
    "`led.toggle()`",
  ],
  ["reads the clock", task("await program.until(() => now() > 500);"), "`now()`"],
  ["reads a channel", when("() => queue.isEmpty()"), "`queue.isEmpty`"],
  ["reads the length of a channel", when("() => queue.length > 0"), "`queue.length`"],
  ["reads what moves without an event", when("() => motor.position() > 9"), "`motor.position()`"],
])("rejects a condition that %s", async (_, body, message) => {
  expect(await check(body)).toEqual([
    { code: "CONDITION", message: expect.stringContaining(message) },
  ]);
});

test.each(["isDone", "() => { return state.go; }"])(
  "rejects %s where `until` needs one expression in place",
  async (condition) => {
    const body = `const isDone = () => state.go;\n${task(`await program.until(${condition});`)}`;
    expect(await check(body)).toEqual([
      { code: "CONDITION", message: expect.stringContaining("`program.until(() => state.go)`") },
    ]);
  },
);

test.each([
  [
    "with parameters",
    `function isHigh(least = 3): boolean { return state.count > least; }\n${when("isHigh")}`,
    "`() => isReady(3)`",
  ],
  [
    "of `until` by another name",
    `const { until } = program;\n${task("await until(() => state.go);")}`,
    "`program.until(...)`",
  ],
])("rejects a condition %s", async (_, body, message) => {
  expect(await check(body)).toEqual([
    { code: "CONDITION", message: expect.stringContaining(message) },
  ]);
});

test("rejects the state of a connection, whose end wakes nothing", async () => {
  const source = `${PRELUDE.replace("Button,", "Button, HttpServer, Wifi,").replace(
    "const program",
    "export const program",
  )}`;
  const { diagnostics } = await compileProject({
    board: getBoard("picow"),
    entry: "src/main.ts",
    projectRoot: join(import.meta.dir, "virtual"),
    http: { prefix: "/api", routeFiles: ["live.ts"], assets: [] },
    virtualFiles: {
      "src/main.ts": source.replace(
        "devices: {",
        "devices: { wifi: new Wifi(board.wifi), server: new HttpServer(board.wifi),",
      ),
      "src/api/live.ts": `import type { WsSocket } from "@0xp/panio/std";
        import { program } from "../main.ts";
        export async function WS(socket: WsSocket) {
          await program.until(() => !socket.isOpen());
        }`,
    },
  });
  expect(diagnostics.filter(({ code }) => code === "CONDITION")).toMatchObject([
    { file: "src/api/live.ts", message: expect.stringContaining("`socket.isOpen()`") },
  ]);
});

test("a loop in a condition is told to return, not to wait", async () => {
  const body = `function ready(): boolean { while (!state.go) {} return true; }
    ${when("ready")}
    ${task("await program.until(() => ready());")}
    program.every(ms(10), () => { state.go = true; });`;
  expect(await check(body)).toEqual([
    { code: "BLOCKING_LOOP", message: expect.stringContaining("return what this loop waits for") },
  ]);
});

test("inputs that only conditions read take no event slots", async () => {
  const pins = Array.from({ length: 13 }, (_, index) => `GP${index}`);
  const inputs = pins.map((pin) => `${pin}: new DigitalIn(board.pins.${pin}, { pull: "up" })`);
  const source = `import { board } from "@0xp/panio/board";
import { DigitalIn, Program, log } from "@0xp/panio/std";
const program = new Program(board, { devices: { ${inputs.join(", ")},
  ${Array.from({ length: 7 }, (_, index) => `b${index}: new DigitalIn(board.pins.GP${index + 13}, { pull: "up" })`).join(", ")} } });
const { devices: d } = program;
program.when(() => ${[...pins.map((pin) => `d.${pin}`), ...Array.from({ length: 7 }, (_, index) => `d.b${index}`)].map((name) => `${name}.read()`).join(" && ")}, () => log("all"));`;
  expect((await compile({ board: "pico", source })).diagnostics).toEqual([]);
});

test("rejects `until` without `await`, and `when` inside a function", async () => {
  const body = `${task("program.until(() => state.go);")}\n${task(when("() => state.go"))}`;
  const codes = (await check(body)).map(({ code }) => code);
  expect(codes).toEqual(["FLOATING_PROMISE", "PROGRAM_SHAPE"]);
});

test("accepts devices that report their changes, helpers and local variables", async () => {
  const body = `
    const isBusy = (): boolean => state.count > 3 || button.isPressed();
    program.when(isBusy, async () => { await sleep(ms(5)); led.off(); });
    async function reach(limit: number): Promise<boolean> {
      let tries = 0;
      while (tries < 3) {
        tries += 1;
        const met = await program.until(() => state.count >= limit + tries, { timeout: ms(limit * 10) });
        if (met.ok) return true;
      }
      return false;
    }
    ${task("if (await reach(5)) led.on();")}`;
  expect(await check(body)).toEqual([]);
});
