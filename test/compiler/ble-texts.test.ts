import { expect, test } from "bun:test";

import { compile, execute } from "./c11.ts";

const HARNESS = "test/compiler/ble-texts.c";

/** Functions that give the text of a characteristic, for which a program with a heap copies it. */
const HELPERS = `const same = (value: string): string => value;
const swap = (): string => { note.set("two"); return note.get(); };
const read = (): string => note.get();`;

function app(body: string, helpers = HELPERS): string {
  return `import { board } from "@0xp/panio/board";
import { Ble, Channel, Program, log, ms, sleep } from "@0xp/panio/std";
const text = { uuid: "ff01", type: "text", write: true } as const;
const other = { uuid: "ff02", type: "text", write: true } as const;
const ble = new Ble(board.ble, { name: "x", service: "ff00", characteristics: { note: text, other } });
const program = new Program(board, {
  state: { name: "-" as string, count: 0, go: false },
  devices: { ble },
});
const { state } = program;
const { note } = ble.chars;
${helpers}
program.spawn(async () => {
  const started = await ble.startAdvertising();
  if (!started.ok) log(started.error);
});
${body}
`;
}

async function codes(body: string, heapBytes?: number) {
  const { diagnostics } = await compile({
    board: "esp32-c3",
    source: app(body),
    ...(heapBytes !== undefined && { heapBytes }),
  });
  return diagnostics.map(({ code }) => code);
}

function task(body: string): string {
  return `program.spawn(async () => { ${body} });`;
}

const KEPT = [
  ["in the state", task("state.name = note.get();")],
  ["in the state, through a function", task("state.name = same(read());")],
  ["from a write in the state", "program.on(note.write, (value) => { state.name = value; });"],
  [
    "until the next read",
    task('const a = note.get(); const b = note.get(); log(a === b ? "" : a);'),
  ],
  ["while a function reads it", task("const a = note.get(); log(read()); log(a);")],
  [
    "from one round to the next",
    task(`let prev = ""; for (;;) {
      const now = note.get(); if (now !== prev) log(now); prev = now; await sleep(ms(5));
    }`),
  ],
  [
    "while another task can read it",
    `${task("const a = note.get(); await sleep(ms(5)); log(a);")}
     program.every(ms(1), () => log(note.get()));`,
  ],
  [
    "while a condition can read it",
    `${task("const a = note.get(); await sleep(ms(5)); log(a);")}
     program.when(() => note.get() === "on", () => log("on"));`,
  ],
  [
    "while the condition of another task reads it",
    `${task("const a = note.get(); await sleep(ms(5)); log(a);")}
     ${task('await program.until(() => note.get() === "on"); log("on");')}`,
  ],
  [
    "while a condition of the same task reads it",
    task('const a = note.get(); await program.until(() => note.get() === "on"); log(a);'),
  ],
  ["in a message while a later part reads it", task("log(`${note.get()} ${swap()}`);")],
  [
    "under a name in a message while a later part reads it",
    task("const a = note.get(); log(`${a} ${swap()}`);"),
  ],
] as const;

test.each(KEPT)("without a heap, the text of a characteristic cannot stay %s", async (_, body) => {
  expect(new Set(await codes(body))).toEqual(new Set(["BORROWED_TEXT"]));
});

test.each(KEPT)("with a heap, the text of a characteristic can stay %s", async (_, body) => {
  expect(await codes(body, 4096)).toEqual([]);
});

test.each([
  ["used at once", task('log(note.get()); if (note.get() === "on") state.go = true;')],
  ["compared before it is kept", task('state.name = note.get() === "on" ? "on" : "off";')],
  [
    "named until the next read",
    task("const a = note.get(); log(a); const b = note.get(); log(b);"),
  ],
  [
    "kept while another one is read",
    task("const a = note.get(); log(ble.chars.other.get()); log(a);"),
  ],
  ["kept during a pause", task("const a = note.get(); await sleep(ms(5)); log(a);")],
  [
    "kept before the same task waits for the next one",
    task(
      'const a = note.get(); await sleep(ms(5)); log(a); await program.until(() => note.get() === "on");',
    ),
  ],
  [
    "kept by an async handler of its writes",
    `program.on(note.write, async (value) => { await sleep(ms(5)); log(note.get()); log(value); });`,
  ],
])("without a heap, the text of a characteristic can be %s", async (_, body) => {
  expect(await codes(body)).toEqual([]);
});

test("without a heap, the text of a write cannot go to another task", async () => {
  const body = `const texts = new Channel<string, 2>(2);
    program.on(note.write, (value) => { if (!texts.trySend(value)) log("full"); });
    ${task("log(await texts.recv());")}`;
  expect(await codes(body)).toEqual(["BORROWED_TEXT"]);
});

test("with a heap, kept texts of a characteristic stay as they were", async () => {
  const body = `
    const seen: string[] = [];
    program.on(note.write, (value) => {
      state.count += 1;
      if (state.count === 1) state.name = value;
      seen.push(note.get());
    });
    ${task(`
      await program.until(() => state.count === 1);
      const before = note.get();
      await program.until(() => state.count === 2);
      const now = note.get();
      log(\`\${before} \${now} \`);
      log(before === now ? "same " : "changed ");
      log(\`\${before}>\${now} \${seen.join(",")} \${state.name} \`);
    `)}`;
  await execute({ harness: HARNESS, board: "esp32-c3", heapBytes: 4096, source: app(body) });
});

test("with a heap, a program that builds no strings copies the texts that it keeps", async () => {
  const body = task(`
    await sleep(ms(5));
    const first = note.get();
    state.name = first;
    await sleep(ms(10));
    const now = note.get();
    log(first); log(" "); log(now); log(first === now ? " same " : " changed ");
    log(state.name); log(">"); log(now); log(" ");
    log(first); log(","); log(now); log(" "); log(state.name); log(" ");
  `);
  await execute({ harness: HARNESS, board: "esp32-c3", heapBytes: 4096, source: app(body) });
});

const PAD = "x".repeat(250);

function logged(source: string, heapBytes?: number): Promise<string> {
  return execute({
    harness: "test/compiler/ble-log.c",
    board: "esp32-c3",
    source,
    ...(heapBytes !== undefined && { heapBytes }),
  });
}

/** Messages that are longer than their buffer, and what they are once a phone has written "one". */
const LONG = [
  ["reads it twice", `log(\`\${note.get()} ${PAD} \${note.get()}\`);`, `one ${PAD} one`],
  [
    "has an older one",
    `const a = note.get(); note.set("two"); log(\`\${a} ${PAD} \${note.get()}\`);`,
    `one ${PAD} two`,
  ],
] as const;

test.each([
  ...LONG.flatMap(([name, body, log]) => [
    [name, "without a heap", undefined, body, log] as const,
    [name, "with a heap", 4096, body, log] as const,
  ]),
  [
    "changes it",
    "with a heap",
    4096,
    `log(\`\${note.get()} ${PAD} \${swap()}\`);`,
    `one ${PAD} two`,
  ],
] as const)("logs a long message that %s, %s", async (_, __, heapBytes, body, expected) => {
  expect(await logged(app(task(`await sleep(ms(20)); ${body}`)), heapBytes)).toBe(expected);
});

test("copies a text that is only kept while the rest of a message runs", async () => {
  const swapped = `const isSwapped = (): boolean => { note.set("two"); return note.get() === "two"; };`;
  const body = task("await sleep(ms(20)); log(`${note.get()} ${isSwapped()}`);");
  expect(await logged(app(body, swapped), 4096)).toBe("one true");
});
