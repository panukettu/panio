import { describe, expect, test } from "bun:test";
import path from "node:path";
import { Readable } from "node:stream";

import { BOARD_IDS, getBoard } from "#boards";

import manifest from "../../editors/vscode/package.json" with { type: "json" };
import schema from "../../editors/vscode/schemas/panio.config.schema.json" with { type: "json" };
import { resolveBinary } from "../../editors/vscode/src/extension/binary.ts";
import { toProblems, withoutShown } from "../../editors/vscode/src/extension/problems.ts";
import { decodeBoard, decodeEvent } from "../../editors/vscode/src/extension/protocol.ts";
import { readRecords, runProcess } from "../../editors/vscode/src/extension/runner.ts";
import type { BinaryName, Diagnostic } from "../../editors/vscode/src/extension/types.ts";
import {
  activeBoard,
  configuredBoard,
  isWebFile,
} from "../../editors/vscode/src/shared/config-reader.ts";

type Files = Readonly<Record<string, string>>;

/* ---- Binary ---- */

const HOSTS = {
  darwin: { home: "/Users/me", root: "/work/app", bin: "/opt/tools", exe: "" },
  linux: { home: "/home/me", root: "/work/app", bin: "/usr/local/bin", exe: "" },
  win32: { home: "C:\\Users\\me", root: "C:\\work\\app", bin: "C:\\tools", exe: ".exe" },
} as const;

describe.each(["darwin", "linux", "win32"] as const)("binary on %s", (platform) => {
  const { home, root, bin, exe } = HOSTS[platform];
  const { join } = platform === "win32" ? path.win32 : path.posix;
  const bun = join(bin, `bun${exe}`);
  const entry = join(root, "node_modules/@0xp/panio/packages/cli/src/index.ts");
  const linked = join(root, `node_modules/.bin/panio${exe}`);
  const built = join(root, `dist/panio${exe}`);
  const script = join(root, "package.json");
  const global = join(bin, `panio${exe}`);
  const everything: Files = {
    [bun]: "",
    [entry]: "",
    [linked]: "",
    [built]: "",
    [script]: `{ "scripts": { "panio": "bun cli.ts", "sim": "bun sim.ts" } }`,
    [global]: "",
  };

  function resolve(files: Files, setting = "", name: BinaryName = "panio") {
    const readText = (file: string) => files[file];
    return resolveBinary(
      { name, setting, directories: [join(root, "firmware"), root] },
      { platform, home, path: bin, readText, isFile: (file) => file in files },
    );
  }

  test("prefers the workspace over PATH, nearest installation first", () => {
    const files = { ...everything };
    const order = [
      [entry, { command: bun, args: [entry] }],
      [linked, { command: linked, args: [] }],
      [built, { command: built, args: [] }],
      [script, { command: bun, args: ["run", "--cwd", root, "panio"] }],
      [global, { command: global, args: [] }],
    ] as const;
    for (const [file, invocation] of order) {
      expect(resolve(files)).toEqual(invocation);
      delete files[file];
    }
    expect(() => resolve(files)).toThrow("panio.binaryPath");
  });

  test("uses the configured path, or fails when it does not exist", () => {
    const configured = join(home, "panio-dev");
    const files = { ...everything, [configured]: "" };
    expect(resolve(files, configured)).toEqual({ command: configured, args: [] });
    expect(() => resolve(everything, configured)).toThrow(configured);
  });

  test("resolves the simulator the same way", () => {
    expect(resolve(everything, "", "panio-sim")).toEqual({
      command: bun,
      args: ["run", "--cwd", root, "sim"],
    });
    expect(() => resolve({}, "", "panio-sim")).toThrow("panio.simBinaryPath");
  });

  test("passes over a package.json that is being edited", () => {
    const files = { [bun]: "", [script]: "{", [global]: "" };
    expect(resolve(files)).toEqual({ command: global, args: [] });
  });

  test.skipIf(platform === "win32")("looks in the folders a GUI app has no PATH for", () => {
    for (const folder of [".bun/bin", ".local/bin", ".panio/bin"]) {
      const file = join(home, folder, "panio");
      expect(resolve({ [file]: "" })).toEqual({ command: file, args: [] });
    }
  });
});

/* ---- Protocol ---- */

async function collect<T>(chunks: readonly (string | Buffer)[], decode: (line: string) => T) {
  return Array.fromAsync(readRecords(Readable.from(chunks), decode));
}

describe("protocol", () => {
  const failure = { type: "error", code: "PORT_NOT_FOUND", message: "no board – none" };

  test("reads events across chunks and skips the types it does not know", async () => {
    const memory = { totalSramBytes: 100, sramLimitBytes: 400, sramPct: 25, items: [] };
    const lines = [
      { type: "from_the_future", value: 1 },
      { type: "memory_report", board: "pico", report: memory },
      failure,
    ];
    const bytes = Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
    const chunks = [...bytes].map((byte) => Buffer.of(byte));

    expect(await collect(chunks, decodeEvent)).toMatchObject([
      { type: "memory_report", report: { sramPct: 25 } },
      failure,
    ]);
  });

  test("reads the untyped lines of `panio boards --json`", async () => {
    const text = BOARD_IDS.map((id) => JSON.stringify(getBoard(id))).join("\n");
    const boards = await collect([text.slice(0, 99), text.slice(99)], decodeBoard);
    expect(boards.map(({ id }) => id)).toEqual([...BOARD_IDS]);
    expect(boards[0]).toMatchObject({ name: "Raspberry Pi Pico", mcu: "rp2040" });
  });

  test("rejects output that is not from panio", async () => {
    expect(collect(["Segmentation fault\n"], decodeEvent)).rejects.toThrow("Segmentation fault");
    expect(collect([`{"type":"error"}\n`], decodeEvent)).rejects.toThrow("code");
    expect(collect([`${JSON.stringify(failure)}\n`], decodeBoard)).rejects.toThrow("no board");
  });
});

test("a cancelled process is gone, and silent, once its run has ended", async () => {
  const controller = new AbortController();
  const script = `
    process.on("SIGTERM", () => console.log("late"));
    console.log(String(process.pid));
    setInterval(() => undefined, 1000);
  `;
  const lines: string[] = [];
  const run = runProcess({
    command: process.execPath,
    args: ["-e", script],
    cwd: import.meta.dir,
    env: process.env,
    decode: (line) => line,
    onRecord: (line) => {
      lines.push(line);
      controller.abort();
    },
    signal: controller.signal,
  });
  await expect(run).rejects.toThrow();
  expect(lines).toEqual([expect.stringMatching(/^\d+$/)]);
  expect(() => process.kill(Number(lines[0]), 0)).toThrow("ESRCH");
});

/* ---- Diagnostics ---- */

describe("problems", () => {
  const root = path.resolve("/work/app");
  const main = path.join(root, "src/main.ts");
  const config = path.join(root, "panio.config.ts");
  const text = `const a = 1;\n  new Map();\nled.on("x y");\n`;
  const project = {
    root,
    configFile: config,
    readText: (file: string) => (file === main ? text : undefined),
  };
  const found: Diagnostic = {
    file: "src/main.ts",
    line: 2,
    col: 3,
    code: "DYNAMIC_ALLOC",
    severity: "error",
    message: "`new Map` allocates on the heap",
  };

  test("cover the token at the reported place", () => {
    const places: Diagnostic[] = [
      found,
      { ...found, line: 3, col: 8 },
      { ...found, line: 3, col: 4 },
      { ...found, line: 99, col: 1 },
    ];
    expect(toProblems(project, places).map(({ line, start, end }) => [line, start, end])).toEqual([
      [1, 2, 5],
      [2, 7, 12],
      [2, 3, 4],
      [98, 0, 1],
    ]);
  });

  test("of the project as a whole are put on the config", () => {
    const missing = { ...found, file: "", line: 1, col: 1, code: "TS6053" };
    expect(toProblems(project, [missing])).toMatchObject([
      { file: config, line: 0, start: 0, code: "TS6053" },
    ]);
  });

  test("are left out where VS Code reports the same type error", () => {
    const problems = toProblems(project, [{ ...found, code: "TS2322" }]);
    const shown = { code: 2322, line: 1, start: 2, message: "Type 'string' ..." };
    expect(withoutShown(problems, [shown])).toEqual([]);
    expect(withoutShown(problems, [{ ...shown, line: 0 }])).toEqual(problems);
    expect(withoutShown(problems, [{ ...shown, code: 2345 }])).toEqual(problems);
  });

  test("are left out where the TypeScript plugin shows them already", () => {
    const problems = toProblems(project, [found, { ...found, code: "BLOCKING_LOOP" }]);
    const shown = { code: 90_019, line: 1, start: 2, message: "[DYNAMIC_ALLOC] `new Map` ..." };
    const codes = (...others: (typeof shown)[]) =>
      withoutShown(problems, others).map(({ code }) => code);

    expect(codes(shown)).toEqual(["BLOCKING_LOOP"]);
    expect(codes()).toEqual(["DYNAMIC_ALLOC", "BLOCKING_LOOP"]);
    expect(codes({ ...shown, line: 5 }, { ...shown, code: 2322 })).toHaveLength(2);
  });

  test("have a problem matcher for the text output", () => {
    const [matcher] = manifest.contributes.problemMatchers;
    const match = new RegExp(matcher!.pattern.regexp, "u").exec(
      "src/main.ts:2:3: error [DYNAMIC_ALLOC]: `new Map` allocates",
    );
    expect(match?.slice(1)).toEqual([
      "src/main.ts",
      "2",
      "3",
      "error",
      "DYNAMIC_ALLOC",
      "`new Map` allocates",
    ]);
  });
});

/* ---- Config ---- */

describe("config", () => {
  const read = (files: Files) => (file: string) => files[path.relative("/app", file)];

  test("reads the literal board of either format", () => {
    const boards = [
      { "panio.config.ts": `export default defineConfig({ board: "pico2w" });` },
      {
        "panio.config.ts": `/* board: "pico" */ export default { // board: "pico"\n 'board': 'picow' };`,
      },
      { "panio.config.ts": `const url = "http://x"; export default { board: "picow" };` },
      { "panio.config.json": `{ "targets": ["pico"], "board": "esp32-c5" }` },
      { "panio.config.ts": `export default defineConfig({ board: process.env.BOARD });` },
      {},
    ].map((files) => configuredBoard("/app", read(files)));
    expect(boards).toEqual(["pico2w", "picow", "picow", "esp32-c5", undefined, undefined]);
  });

  test("prefers the board that types were generated for", () => {
    const files = {
      "panio.config.ts": `export default { board: "pico" };`,
      [path.join(".panio", "board.d.ts")]: `    readonly id: "esp32-c3";`,
    };
    expect(activeBoard("/app", read(files))).toBe("esp32-c3");
  });

  test.each([
    [`export default { board: "picow" };`, "src/web"],
    [`export default { board: "picow", web: "src/site" };`, "src/site"],
    [`{ "board": "picow", "web": "src//site/" }`, "src/site"],
    [
      `export default { board: "picow", /* web: "src/old", */ web: 'src/pages/ui' };`,
      "src/pages/ui",
    ],
    [`export default { board: "picow", web: process.env.WEB };`, "src/web"],
  ])("knows the files for the browser: %s", (config, folder) => {
    const isWeb = (file: string) =>
      isWebFile("/app", path.join("/app", file), read({ "panio.config.ts": config }));
    expect(isWeb(`${folder}/main.tsx`)).toBe(true);
    expect(isWeb(`${folder}/public/app.js`)).toBe(true);
    expect(isWeb(`${folder}.ts`)).toBe(false);
    expect(isWeb(`${folder}-old/main.ts`)).toBe(false);
    expect(isWeb("src/main.ts")).toBe(false);
  });

  test("has a schema with every board", () => {
    expect(schema.definitions.board.enum.toSorted()).toEqual(BOARD_IDS.toSorted());
  });

  test("the schema restricts the entry, the routes and the pages to paths under src/", () => {
    const { entry, api, web } = schema.properties;
    for (const field of [entry, api.properties.path, web]) {
      const pattern = new RegExp(field.pattern, "u");
      for (const invalid of ["app.ts", "src/a/../b.ts", "src/./b.ts", "src/a\\b.ts"]) {
        expect(invalid).not.toMatch(pattern);
      }
      expect(field.default).toMatch(pattern);
    }
    expect("src/lib/.ts").not.toMatch(new RegExp(entry.pattern, "u"));
    expect("src/lib/main.ts").toMatch(new RegExp(entry.pattern, "u"));
    expect("src//www/.well-known/").toMatch(new RegExp(web.pattern, "u"));
    expect(Object.keys(api.properties)).toEqual(["path", "prefix"]);
  });

  test("the schema allows dots within API prefix segments", () => {
    const prefix = new RegExp(schema.properties.api.properties.prefix.pattern, "u");
    for (const invalid of ["/.", "/api/../v1", "/api/.", "/api/", "/a\\b"]) {
      expect(invalid).not.toMatch(prefix);
    }
    expect("").toMatch(prefix);
    expect("/.well-known/v1.0").toMatch(prefix);
  });
});
