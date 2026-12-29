import { expect, test } from "bun:test";

import { compile, execute } from "./c11.ts";

function app(body: string): string {
  return `import { board } from "@0xp/panio/board";
import { Program, Uart, log, ms, sleep } from "@0xp/panio/std";
const port = new Uart(board.uart0, { tx: board.pins.GP0, rx: board.pins.GP1 });
const program = new Program(board, { state: { name: "-" as string }, devices: { port } });
const { state } = program;
${body}
`;
}

function task(body: string): string {
  return `program.spawn(async () => { ${body} });`;
}

async function codes(body: string, heapBytes?: number) {
  const { diagnostics } = await compile({
    board: "pico",
    source: app(body),
    ...(heapBytes !== undefined && { heapBytes }),
  });
  return diagnostics.map(({ code }) => code);
}

const KEPT = [
  [
    "in the state",
    task("const line = await port.readLine(); if (line.ok) state.name = line.value;"),
  ],
  [
    "until the next read",
    task(`const a = await port.readLine(); const b = await port.readLine();
      if (a.ok && b.ok) log(a.value === b.value ? "same" : "changed");`),
  ],
  [
    "from one round to the next",
    task(`let prev = ""; for (;;) {
      const line = await port.readLine();
      if (!line.ok) continue;
      if (line.value !== prev) log(line.value);
      prev = line.value;
    }`),
  ],
  [
    "while another task reads one",
    `${task("const a = await port.readLine(); await sleep(ms(5)); if (a.ok) log(a.value);")}
     ${task("const b = await port.readLine(); if (b.ok) log(b.value);")}`,
  ],
] as const;

test.each(KEPT)("without a heap, a line cannot stay %s", async (_, body) => {
  expect(new Set(await codes(body))).toEqual(new Set(["BORROWED_TEXT"]));
});

test.each(KEPT)("with a heap, a line can stay %s", async (_, body) => {
  expect(await codes(body, 4096)).toEqual([]);
});

test.each([
  [
    "used until the next read",
    task(`for (;;) {
      const line = await port.readLine();
      if (!line.ok) continue;
      await sleep(ms(1));
      log(line.value);
      await port.write(line.value);
    }`),
  ],
  [
    "compared before it is kept",
    task(
      'const line = await port.readLine(); if (line.ok) state.name = line.value === "on" ? "on" : "off";',
    ),
  ],
])("without a heap, a line can be %s", async (_, body) => {
  expect(await codes(body)).toEqual([]);
});

test("with a heap, kept lines stay as they were", async () => {
  const body = task(`
    const a = await port.readLine();
    if (a.ok) state.name = a.value;
    const b = await port.readLine();
    if (!a.ok || !b.ok) return;
    log(a.value); log(","); log(b.value); log(",");
    log(state.name); log(a.value === b.value ? " same" : " changed");
    state.name = "";`);
  const harness = "test/compiler/serial.c";
  const output = await execute({ board: "pico", harness, heapBytes: 4096, source: app(body) });
  expect(output).toBe("ok,no,ok changed|");
});
