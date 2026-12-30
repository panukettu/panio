import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { API } from "tsrs/async";
import type * as vscode from "vscode";

import { BOARD_IDS } from "#boards";

import { linkPanio } from "../link-panio.ts";

const ROOT = path.join(import.meta.dir, "../..");
const EXTENSION = path.join(ROOT, "editors/vscode");

type Files = Readonly<Record<string, string>>;
type Answer = string | undefined;

/* ---- Fake VS Code ---- */

class EventEmitter<T> {
  readonly #listeners = new Set<(value: T) => unknown>();
  readonly event = (listener: (value: T) => unknown) => {
    this.#listeners.add(listener);
    return { dispose: () => void this.#listeners.delete(listener) };
  };
  fire(value: T): void {
    for (const listener of this.#listeners) listener(value);
  }
  dispose(): void {
    this.#listeners.clear();
  }
}

class Uri {
  readonly scheme = "file";
  constructor(readonly fsPath: string) {}
  static file(file: string) {
    return new Uri(file);
  }
  static parse(text: string) {
    return new Uri(text);
  }
  toString() {
    return this.fsPath;
  }
}

class Range {
  readonly start: { line: number; character: number };
  readonly end: { line: number; character: number };
  constructor(line: number, character: number, endLine: number, endCharacter: number) {
    this.start = { line, character };
    this.end = { line: endLine, character: endCharacter };
  }
}

class Diagnostic {
  code?: number | string;
  source?: string;
  constructor(
    readonly range: Range,
    readonly message: string,
    readonly severity: number,
  ) {}
}

class MarkdownString {
  constructor(readonly value: string) {}
}

class Hover {
  constructor(
    readonly contents: MarkdownString,
    readonly range?: Range,
  ) {}
}

class CompletionItem {
  documentation?: MarkdownString;
  sortText?: string;
  constructor(
    readonly label: string | { readonly label: string; readonly description?: string },
    readonly kind?: number,
  ) {}
}

class Task {
  group: unknown;
  constructor(
    readonly definition: vscode.TaskDefinition,
    readonly scope: unknown,
    readonly name: string,
    readonly source: string,
    readonly execution: { process: string; args: string[] },
    readonly problemMatchers: string[],
  ) {}
}

class ProcessExecution {
  constructor(
    readonly process: string,
    readonly args: string[],
    readonly options: object,
  ) {}
}

interface ProgressItem {
  readonly title: string;
  readonly cancellable: boolean;
}

interface StatusItem {
  text: string;
  tooltip?: string;
  command?: string;
  isVisible: boolean;
}

interface FakeDocument {
  readonly uri: Uri;
  readonly fileName: string;
  text: string;
  version: number;
  getText: () => string;
}

interface FakeExtension {
  readonly isActive: boolean;
  readonly exports: unknown;
  readonly activate: () => Promise<unknown>;
}

/** Everything one window shows, and the answers its user gives. */
class Ide {
  readonly settings: Record<string, unknown> = {};
  readonly answers: Answer[] = [];
  readonly picks: string[][] = [];
  readonly messages: string[] = [];
  readonly progress: string[] = [];
  readonly output: string[] = [];
  readonly opened: string[] = [];
  readonly executed: string[] = [];
  readonly notifications: ProgressItem[] = [];
  readonly edited = new Set<string>();
  readonly statusItems: StatusItem[] = [];
  readonly terminals: { name: string; text: string; isOpen: boolean }[] = [];
  readonly commands = new Map<string, () => Promise<void>>();
  readonly extensions = new Map<string, FakeExtension>();
  readonly problems = new Map<string, readonly Diagnostic[]>();
  readonly liveProblems = new Map<string, readonly Diagnostic[]>();
  readonly others = new Map<string, readonly Diagnostic[]>();
  readonly openDocs = new Map<string, FakeDocument>();
  readonly state = new Map<string, unknown>();
  readonly subscriptions: { dispose: () => unknown }[] = [];
  readonly saved = new EventEmitter<{ uri: Uri; fileName: string }>();
  readonly openedDoc = new EventEmitter<FakeDocument>();
  readonly changedDoc = new EventEmitter<{ document: FakeDocument }>();
  readonly closedDoc = new EventEmitter<{ uri: Uri }>();
  readonly cancelled = new EventEmitter<void>();
  readonly configChanged = new EventEmitter<Uri>();
  readonly configDeleted = new EventEmitter<Uri>();
  readonly diagnosticsChanged = new EventEmitter<{ uris: Uri[] }>();
  readonly taskEnded = new EventEmitter<{ execution: { task: vscode.Task } }>();
  readonly settingsChanged = new EventEmitter<{ affectsConfiguration: () => boolean }>();
  taskProvider: vscode.TaskProvider | undefined;
  completions: vscode.CompletionItemProvider | undefined;
  hovers: vscode.HoverProvider | undefined;

  constructor(readonly root: string) {}

  /** Shown texts of the problems in `file`, from every provider. */
  problemsIn(file: string): string[] {
    const { problems, liveProblems, others } = this;
    const uri = path.join(this.root, file);
    return [
      ...(problems.get(uri) ?? []),
      ...(liveProblems.get(uri) ?? []),
      ...(others.get(uri) ?? []),
    ].map(
      ({ range, code, message }) =>
        `${range.start.line}:${range.start.character}-${range.end.character} ${code} ${message}`,
    );
  }

  openText(file: string, text: string): FakeDocument {
    const fileName = path.join(this.root, file);
    const doc: FakeDocument = {
      uri: new Uri(fileName),
      fileName,
      text,
      version: 1,
      getText: () => doc.text,
    };
    this.openDocs.set(fileName, doc);
    this.openedDoc.fire(doc);
    return doc;
  }

  changeText(file: string, text: string): void {
    const fileName = path.join(this.root, file);
    const doc = this.openDocs.get(fileName);
    if (doc === undefined) {
      this.openText(file, text);
      return;
    }
    doc.text = text;
    doc.version += 1;
    this.changedDoc.fire({ document: doc });
  }

  closeText(file: string): void {
    const fileName = path.join(this.root, file);
    const doc = this.openDocs.get(fileName);
    this.openDocs.delete(fileName);
    this.closedDoc.fire({ uri: doc?.uri ?? new Uri(fileName) });
  }

  /** What the TypeScript plugin reports, or clears. */
  showOther(file: string, diagnostics: readonly Diagnostic[]): void {
    const uri = new Uri(path.join(this.root, file));
    this.others.set(uri.fsPath, diagnostics);
    this.diagnosticsChanged.fire({ uris: [uri] });
  }

  save(file: string): void {
    const fileName = path.join(this.root, file);
    this.saved.fire({ uri: new Uri(fileName), fileName });
  }

  statusTexts(): string[] {
    return this.statusItems.filter(({ isVisible }) => isVisible).map(({ text }) => text);
  }

  async run(command: string, ...answers: Answer[]): Promise<void> {
    this.answers.push(...answers);
    await this.commands.get(command)?.();
    expect(this.answers).toEqual([]);
  }

  /** Picks the first item that contains the next answer. */
  pick(items: readonly (string | vscode.QuickPickItem)[]) {
    const labels = items.map((item) =>
      typeof item === "string" ? item : [item.label, item.description, item.detail].join(" "),
    );
    this.picks.push(labels);
    const answer = this.answers.shift();
    return answer === undefined
      ? undefined
      : items[labels.findIndex((label) => label.includes(answer))];
  }

  async message(text: string, ...rest: unknown[]) {
    this.messages.push(text);
    const buttons = rest.filter((item) => typeof item === "string");
    return buttons.length === 0
      ? undefined
      : buttons.find((item) => item === this.answers[0]) && this.answers.shift();
  }

  createTerminal({ name, pty }: vscode.ExtensionTerminalOptions) {
    const terminal = { name, text: "", isOpen: true };
    this.terminals.push(terminal);
    pty.onDidWrite((text) => void (terminal.text += text));
    pty.open(undefined);
    const dispose = () => {
      terminal.isOpen = false;
      pty.close();
    };
    return { show: () => undefined, dispose };
  }
}

let ide: Ide;

const disposable = { dispose: () => undefined };

mock.module("vscode", () => ({
  EventEmitter,
  Uri,
  Range,
  Diagnostic,
  MarkdownString,
  Hover,
  CompletionItem,
  CompletionItemKind: { Property: 9, Value: 11 },
  Task,
  ProcessExecution,
  ThemeColor: class {},
  DiagnosticSeverity: { Error: 0, Warning: 1 },
  StatusBarAlignment: { Left: 1 },
  ProgressLocation: { Notification: 15 },
  TaskScope: { Workspace: 2 },
  TaskGroup: { Build: "build" },
  commands: {
    registerCommand: (id: string, run: () => Promise<void>) => {
      ide.commands.set(id, run);
      return disposable;
    },
    executeCommand: async (id: string) => void ide.executed.push(id),
  },
  env: { openExternal: async (uri: Uri) => ide.opened.push(uri.fsPath) },
  extensions: {
    getExtension: (id: string) => ide.extensions.get(id),
  },
  languages: {
    registerCompletionItemProvider: (_: unknown, provider: vscode.CompletionItemProvider) => {
      ide.completions = provider;
      return disposable;
    },
    registerHoverProvider: (_: unknown, provider: vscode.HoverProvider) => {
      ide.hovers = provider;
      return disposable;
    },
    onDidChangeDiagnostics: (listener: (event: { uris: Uri[] }) => void) =>
      ide.diagnosticsChanged.event(listener),
    getDiagnostics: ({ fsPath }: Uri) => [
      ...(ide.problems.get(fsPath) ?? []),
      ...(ide.liveProblems.get(fsPath) ?? []),
      ...(ide.others.get(fsPath) ?? []),
    ],
    createDiagnosticCollection: (name: string) => {
      const target = name === "panio-syntax" ? ide.liveProblems : ide.problems;
      const { diagnosticsChanged } = ide;
      return {
        set: (uri: Uri, diagnostics: readonly Diagnostic[]) => {
          target.set(uri.fsPath, diagnostics);
          diagnosticsChanged.fire({ uris: [uri] });
        },
        delete: ({ fsPath }: Uri) => target.delete(fsPath),
        clear: () => target.clear(),
        dispose: () => target.clear(),
      };
    },
  },
  tasks: {
    onDidEndTaskProcess: (listener: () => void) => ide.taskEnded.event(listener),
    registerTaskProvider: (_: string, provider: vscode.TaskProvider) => {
      ide.taskProvider = provider;
      return disposable;
    },
  },
  window: {
    activeTextEditor: undefined,
    onDidChangeActiveTextEditor: () => disposable,
    createOutputChannel: () => ({
      appendLine: (line: string) => ide.output.push(line),
      show: () => undefined,
      dispose: () => undefined,
    }),
    createStatusBarItem: () => {
      const item = { text: "", isVisible: false };
      ide.statusItems.push(item);
      return Object.assign(item, {
        show: () => void (item.isVisible = true),
        hide: () => void (item.isVisible = false),
        dispose: () => undefined,
      });
    },
    createTerminal: (options: vscode.ExtensionTerminalOptions) => ide.createTerminal(options),
    showQuickPick: async (items: readonly vscode.QuickPickItem[]) => ide.pick(await items),
    showInputBox: async () => ide.answers.shift(),
    showErrorMessage: async (text: string, ...rest: unknown[]) => ide.message(text, ...rest),
    showWarningMessage: async (text: string, ...rest: unknown[]) => ide.message(text, ...rest),
    showInformationMessage: async (text: string, ...rest: unknown[]) => ide.message(text, ...rest),
    showTextDocument: async (uri: Uri) => ide.opened.push(path.relative(ide.root, uri.fsPath)),
    withProgress: async (
      { title, cancellable }: ProgressItem,
      task: (progress: object, token: object) => unknown,
    ) => {
      ide.notifications.push({ title, cancellable });
      return task(
        { report: ({ message }: { message: string }) => ide.progress.push(message) },
        { onCancellationRequested: cancellable ? ide.cancelled.event : () => disposable },
      );
    },
  },
  workspace: {
    get workspaceFolders() {
      return [{ uri: new Uri(ide.root), name: "app", index: 0 }];
    },
    get textDocuments() {
      const dirty = [...ide.edited].map((file) => ({
        uri: new Uri(path.join(ide.root, file)),
        fileName: path.join(ide.root, file),
        isDirty: true,
        getText: () => "",
      }));
      const open = [...ide.openDocs.values()].map((doc) => ({ ...doc, isDirty: false }));
      return [...dirty, ...open];
    },
    getWorkspaceFolder: () => ({ uri: new Uri(ide.root), name: "app", index: 0 }),
    getConfiguration: () => ({
      get: (key: string, fallback: unknown) => ide.settings[key] ?? fallback,
    }),
    findFiles: async (pattern: string) => {
      const files = await Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: ide.root }));
      return files.map((file) => new Uri(path.join(ide.root, file)));
    },
    createFileSystemWatcher: () => ({
      onDidCreate: ide.configChanged.event,
      onDidChange: ide.configChanged.event,
      onDidDelete: ide.configDeleted.event,
      dispose: () => undefined,
    }),
    onDidSaveTextDocument: (listener: () => void) => ide.saved.event(listener),
    onDidOpenTextDocument: (
      listener: (doc: { uri: Uri; fileName: string; getText: () => string }) => void,
    ) => ide.openedDoc.event(listener),
    onDidChangeTextDocument: (
      listener: (event: {
        document: { uri: Uri; fileName: string; getText: () => string };
      }) => void,
    ) => ide.changedDoc.event(listener),
    onDidCloseTextDocument: (listener: (doc: { uri: Uri }) => void) =>
      ide.closedDoc.event(listener),
    onDidChangeConfiguration: (listener: () => void) => ide.settingsChanged.event(listener),
  },
}));

const { activate, deactivate } = await import("../../editors/vscode/src/extension/index.ts");
const { findTsrsBinary } = await import("../../editors/vscode/src/extension/tsrs-client.ts");

/* ---- Fake CLI ---- */

/** Behaves like `panio` and `panio-flasher` with two boards on USB. */
const FAKE_PANIO = `#!${process.execPath}
import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const [command] = args;
const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const home = path.dirname(process.argv[1]);
const lock = path.join(home, "port.lock");
const emit = (event) => console.log(JSON.stringify(event));
const port = (name, kind = "serial") => ({ port: name, kind, vid: null, pid: null, manufacturer: "Acme", product: null, serialNumber: null, boardHints: [] });
const ports = [port("/dev/one"), port("/dev/two"), port("/Volumes/RP2", "uf2_volume")];
const has = (name) => existsSync(path.join(home, name));
const stream = () => {
  if (existsSync(lock)) return fail("OPEN_FAILED", "the port is busy");
  process.on("SIGTERM", () => setTimeout(() => { rmSync(lock); process.exit(0); }, 50));
  writeFileSync(lock, "");
  console.log("hello from the board");
  setInterval(() => undefined, 1000);
};
const fail = (code, message, candidates) => {
  emit({ type: "error", code, message, ...(candidates && { candidates }) });
  process.exitCode = 1;
};
appendFileSync(path.join(home, "calls.txt"), args.join(" ") + "\\n");

const COMMANDS = {
  "--ndjson": async () => {
    const { board } = JSON.parse(await new Response(Bun.stdin.stream()).text());
    emit({ type: "ports", ports: board === "pico" ? ports : [] });
    emit({ type: "done", ok: true });
  },
  ports: () => has("unplugged") ? fail("IO_ERROR", "USB is unavailable") : fail("INVALID_ARGS", "unknown command"),
  check: () => emit({ type: "diagnostics", diagnostics: [] }),
  build: async () => {
    emit({ type: "diagnostics", diagnostics: [] });
    emit({ type: "memory_report", board: "pico", report: { sramPct: 12.5 } });
    emit({ type: "build_event", board: "pico", event: { type: "compile_start", file: "/x/app.c" } });
    if (has("slow")) await Bun.sleep(60_000);
    emit({ type: "build_complete", board: "pico", result: { flashBytes: 10240, sramBytes: 2048 } });
  },
  flash: async () => {
    if (existsSync(lock)) return fail("OPEN_FAILED", "the port is busy");
    if (!args.includes("--port")) {
      return has("native")
        ? fail("PORT_NOT_FOUND", "several ports could be pico")
        : fail("PORT_AMBIGUOUS", "several ports", ports);
    }
    writeFileSync(lock, "");
    await Bun.sleep(50);
    rmSync(lock);
    emit({ type: "flash_progress", board: "pico", event: { type: "progress", stage: "write", percent: 50, message: "" } });
    emit({ type: "flash_complete", board: "pico", event: { type: "flash_complete", bytes: 1, durationMs: 1, port: valueOf("--port") } });
  },
  monitor: stream,
  dev: stream,
  doctor: () => {
    const isInstalled = args.includes("--install");
    const installed = isInstalled ? { root: "/cache/gcc", origin: "cache" } : null;
    emit({ type: "doctor_report", report: {
      ok: isInstalled, cacheDir: "/cache",
      toolchains: [{ id: "arm-none-eabi-gcc", version: "14.2", installed, downloadUrls: [] }],
      sdks: [], boards: [{ board: "pico", ready: isInstalled, missing: isInstalled ? [] : ["arm-none-eabi-gcc"] }],
      flasher: { ok: true, value: process.argv[1] },
    } });
    process.exitCode = isInstalled ? 0 : 1;
  },
};
if (command in COMMANDS) await COMMANDS[command]();
else {
  console.error("Workbench: http://127.0.0.1:1/");
  await Bun.sleep(20);
  console.log("[0.001] Workbench: http://127.0.0.1:2/\\nWorkbench: http://example.com:3/");
  console.log("Simulating src/main.ts\\nWorkbench: http://127.0.0.1:7264/\\nWorkbench: http://127.0.0.1:4/");
}
`;

/* ---- Helpers ---- */

let workDir: string;
let sharedTsrs: API;
const activeSpies: { mockRestore: () => void }[] = [];

beforeAll(async () => {
  workDir = await realpath(await mkdtemp(path.join(tmpdir(), "panio-vscode-")));
  sharedTsrs = new API();
});

afterEach(async () => {
  for (const spy of activeSpies.splice(0)) spy.mockRestore();
  await deactivate();
  for (const subscription of ide?.subscriptions ?? []) await subscription.dispose();
});

afterAll(async () => {
  await sharedTsrs.close();
  await rm(workDir, { recursive: true });
});

const CONFIG = `import { defineConfig } from "@0xp/panio";
export default defineConfig({ board: "pico" });
`;
const MAIN = `import { board } from "@0xp/panio/board";
import { Program } from "@0xp/panio/std/core";
import { Led } from "@0xp/panio/std/led";
export const program = new Program(board, { devices: { led: new Led(board.pins.LED) } });
`;

async function openFolder(files: Files): Promise<void> {
  const root = await mkdtemp(path.join(workDir, "project-"));
  await linkPanio(root);
  for (const [name, text] of Object.entries(files)) {
    await Bun.write(path.join(root, name), text);
  }
  ide = new Ide(root);
}

async function start(): Promise<void> {
  const { state, subscriptions } = ide;
  const workspaceState = {
    get: (key: string, fallback: unknown) => state.get(key) ?? fallback,
    update: async (key: string, value: unknown) => void state.set(key, value),
  };
  await activate({ subscriptions, workspaceState } as unknown as vscode.ExtensionContext);
}

/** Bounded by the timeout of the test. */
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await Bun.sleep(5);
}

async function openProject(main = MAIN): Promise<void> {
  await openFolder({ "panio.config.ts": CONFIG, "src/main.ts": main });
  await start();
  await until(() => /SRAM|error/.test(ide.statusTexts()[2] ?? ""));
}

/** A project whose settings point to the fake CLI. Returns the commands that it ran. */
async function openWithFakeCli(project: Files = { "panio.config.ts": CONFIG }) {
  await openFolder({ ...project, "bin/panio": FAKE_PANIO });
  const binary = path.join(ide.root, "bin/panio");
  await chmod(binary, 0o755);
  Object.assign(ide.settings, { binaryPath: binary, simBinaryPath: binary });
  await start();
  await until(() => ide.statusTexts()[2]?.includes("sync") !== true);
  const log = Bun.file(path.join(ide.root, "bin/calls.txt"));
  return async (command: string) =>
    (await log.text())
      .split("\n")
      .filter((line) => line.startsWith(command))
      .map((line) => line.replaceAll(` --dir ${ide.root}`, "").replaceAll(" --json", ""));
}

/* ---- Checks ---- */

describe("checks, with the real CLI", () => {
  test("run on activation and generate the types of the board", async () => {
    await openProject();
    const boardDts = await Bun.file(path.join(ide.root, ".panio/board.d.ts")).text();
    expect(boardDts).toContain(`readonly id: "pico"`);
    expect(ide.problemsIn("src/main.ts")).toEqual([]);
    expect(ide.statusTexts()).toHaveLength(6);
    expect(ide.statusTexts()[0]).toContain("pico");
    expect(ide.statusTexts()[2]).toMatch(/SRAM \d+\.\d%/);
  });

  test("show compiler errors after a save, without a popup", async () => {
    await openProject();
    await Bun.write(path.join(ide.root, "src/main.ts"), `${MAIN}export const n = new Map();\n`);
    ide.save("src/main.ts");
    await until(() => ide.problemsIn("src/main.ts").length > 0);

    expect(ide.problemsIn("src/main.ts")).toEqual([
      "4:17-20 DYNAMIC_ALLOC `new Map` allocates on the heap; all memory must be static",
    ]);
    await until(() => ide.statusTexts()[2]!.includes("error"));
    expect(ide.messages).toEqual([]);

    await Bun.write(path.join(ide.root, "src/main.ts"), MAIN);
    ide.save("src/main.ts");
    await until(() => ide.problemsIn("src/main.ts").length === 0);
  });

  test("yield to the TypeScript plugin only while it shows the same problem", async () => {
    await openProject(`${MAIN}export const n = new Map();\n`);
    const own = new Diagnostic(new Range(4, 17, 4, 26), "[DYNAMIC_ALLOC] `new Map` ...", 0);
    own.code = 90_019;
    ide.showOther("src/main.ts", [own]);
    expect(ide.problemsIn("src/main.ts")).toEqual([expect.stringContaining("90019")]);
    ide.showOther("src/main.ts", []);
    expect(ide.problemsIn("src/main.ts")).toEqual([expect.stringContaining("DYNAMIC_ALLOC")]);
  });

  test("do not bring back a problem of the saved text while it is being edited", async () => {
    await openProject(`${MAIN}export const n = new Map();\n`);
    const own = new Diagnostic(new Range(4, 17, 4, 26), "[DYNAMIC_ALLOC] `new Map` ...", 0);
    own.code = 90_019;
    ide.showOther("src/main.ts", [own]);
    ide.edited.add("src/main.ts");
    ide.showOther("src/main.ts", []);
    expect(ide.problemsIn("src/main.ts")).toEqual([]);
    await ide.run("panio.check");
    expect(ide.problemsIn("src/main.ts")).toEqual([]);

    ide.edited.clear();
    await ide.run("panio.check");
    expect(ide.problemsIn("src/main.ts")).toEqual([expect.stringContaining("DYNAMIC_ALLOC")]);
  });

  test("show the type errors that VS Code does not", async () => {
    await openProject(`${MAIN}export const n: number = "";\n`);
    expect(ide.problemsIn("src/main.ts")).toEqual([expect.stringContaining("TS2322")]);
    const own = new Diagnostic(new Range(4, 13, 4, 14), "Type 'string' ...", 0);
    own.code = 2322;
    ide.showOther("src/main.ts", [own]);
    expect(ide.problemsIn("src/main.ts")).toEqual(["4:13-14 2322 Type 'string' ..."]);
  });

  test("report a broken config on the config, also when saving does not check", async () => {
    await openProject();
    ide.settings["checkOnSave"] = false;
    const config = path.join(ide.root, "panio.config.ts");
    await Bun.write(config, CONFIG.replace("pico", "pica"));
    ide.configChanged.fire(new Uri(config));
    await until(() => ide.problemsIn("panio.config.ts").length > 0);
    expect(ide.problemsIn("panio.config.ts")[0]).toContain("pica");
    expect(ide.messages).toEqual([]);
  });

  test("selecting a board overrides the config and regenerates the types", async () => {
    await openProject();
    await ide.run("panio.selectBoard", "esp32-c3");
    const boardDts = path.join(ide.root, ".panio/board.d.ts");
    expect(await Bun.file(boardDts).text()).toContain(`readonly id: "esp32-c3"`);
    expect(ide.picks[0]).toHaveLength(BOARD_IDS.length + 1);
    expect(ide.statusTexts()[0]).toContain("esp32-c3");

    await ide.run("panio.selectBoard", "panio.config");
    expect(await Bun.file(boardDts).text()).toContain(`readonly id: "pico"`);
  });

  test("a computed board is shown as panio resolves it, and can be overridden", async () => {
    const config = `import { defineConfig } from "@0xp/panio";
const defaults = { board: "pico" } as const;
const boards = ["esp32-c3"] as const;
export default defineConfig({ ...defaults, board: boards[0] });
`;
    await openFolder({ "panio.config.ts": config, "src/main.ts": MAIN });
    await start();
    await until(() => /SRAM|error/.test(ide.statusTexts()[2] ?? ""));
    expect(ide.statusTexts()[0]).toContain("esp32-c3");

    await ide.run("panio.selectBoard", "pico ");
    const boardDts = path.join(ide.root, ".panio/board.d.ts");
    expect(await Bun.file(boardDts).text()).toContain(`readonly id: "pico"`);
    expect(ide.statusTexts()[0]).toContain("pico");
  });

  test("a deleted project takes its problems and its pending check with it", async () => {
    await openProject(`${MAIN}export const n = new Map();\n`);
    const config = path.join(ide.root, "panio.config.ts");
    ide.save("src/main.ts");
    await rm(config);
    ide.configDeleted.fire(new Uri(config));
    await until(() => ide.statusTexts().length === 0);
    expect(ide.problemsIn("src/main.ts")).toEqual([]);
    await Bun.sleep(500);
    expect(ide.problemsIn("panio.config.ts")).toEqual([]);
  });
});

test("a missing CLI is reported once per command, not per check", async () => {
  await openFolder({ "panio.config.ts": CONFIG });
  ide.settings["binaryPath"] = "/nonexistent/panio";
  await start();
  await until(() => ide.statusTexts()[2]!.includes("warning"));
  expect(ide.messages).toEqual([]);
  await ide.run("panio.check");
  expect(ide.messages).toEqual([expect.stringContaining("/nonexistent/panio")]);
  expect(await ide.taskProvider?.provideTasks({} as vscode.CancellationToken)).toEqual([]);
});

test("a folder without a project has no status bar and can become a project", async () => {
  await openFolder({});
  await start();
  expect(ide.statusTexts()).toEqual([]);
  await ide.run("panio.build");
  expect(ide.messages).toEqual([expect.stringContaining("panio.config")]);

  await ide.run("panio.init", "pico2w");
  expect(await Bun.file(path.join(ide.root, "panio.config.ts")).text()).toContain("pico2w");
  expect(ide.opened).toEqual(["src/main.ts"]);
  expect(ide.statusTexts()[0]).toContain("pico2w");
});

test("live diagnostics run while typing and can be turned off", async () => {
  await openProject();
  ide.openText("src/main.ts", "var a = 1;\n");
  await until(() => ide.problemsIn("src/main.ts").length > 0);
  expect(ide.problemsIn("src/main.ts")).toEqual([expect.stringContaining("90004")]);
  ide.settings["liveDiagnostics"] = false;
  ide.settingsChanged.fire({ affectsConfiguration: () => true });
  expect(ide.problemsIn("src/main.ts")).toEqual([]);
});

/** What the editor offers and shows at the end of `text`. */
async function assistance(file: string, text: string) {
  const fileName = path.join(ide.root, file);
  const document = {
    uri: new Uri(fileName),
    fileName,
    version: 1,
    getText: () => text,
    offsetAt: () => text.length,
    positionAt: (offset: number) => offset,
  } as unknown as vscode.TextDocument;
  const [position, token] = [{} as vscode.Position, {} as vscode.CancellationToken];
  const context = {} as vscode.CompletionContext;
  const [completions, hover] = await Promise.all([
    ide.completions?.provideCompletionItems(document, position, token, context),
    ide.hovers?.provideHover(document, position, token),
  ]);
  return { completions, hover };
}

interface MockLspHooks {
  readonly onCreate?: (fileName: string, text: string) => Promise<void>;
  readonly onConnect?: (pipe: string) => Promise<void>;
}

interface MockLspState {
  readonly hooks: MockLspHooks | undefined;
  readonly connected: string[];
  readonly closed: string[];
  openLeases: number;
}

function createMockSdk(pipe: string) {
  return {
    version: "7.1.0",
    packageJsonPath: "/fake/tsrs/package.json",
    isCurrent: () => true,
    initializeAPIConnection: async () => pipe,
  };
}

function createMockLspApi(pipe: string, state: MockLspState) {
  return {
    createSourceFile: async (
      fileName: string,
      sourceText: string,
      options?: Parameters<API["createSourceFile"]>[2],
    ) => {
      await state.hooks?.onCreate?.(fileName, sourceText);
      const retained = await sharedTsrs.createSourceFile(fileName, sourceText, options);
      state.openLeases += 1;
      return {
        sourceFile: retained.sourceFile,
        dispose: async () => {
          state.openLeases -= 1;
          await retained.dispose();
        },
      };
    },
    close: async () => {
      state.closed.push(pipe);
    },
  };
}

function createMockLsp(hooks?: MockLspHooks) {
  const initialized = new EventEmitter<unknown>();
  const state: MockLspState = { hooks, connected: [], closed: [], openLeases: 0 };
  const spy = spyOn(API, "fromLSPConnection").mockImplementation(async ({ pipe }) => {
    await state.hooks?.onConnect?.(pipe);
    state.connected.push(pipe);
    return createMockLspApi(pipe, state) as unknown as API<true>;
  });
  activeSpies.push(spy);
  const extension: FakeExtension = {
    isActive: true,
    exports: { onLanguageServerInitialized: initialized.event },
    activate: async () => extension.exports,
  };
  return {
    extension,
    fireInit: (pipe: string) => initialized.fire(createMockSdk(pipe)),
    connected: state.connected,
    closed: state.closed,
    get openLeases() {
      return state.openLeases;
    },
  };
}

async function createPidLoggedTsrs(dir: string) {
  const realTsrs = findTsrsBinary([ROOT]);
  if (realTsrs === undefined) throw new Error("tsrs binary not found in repo");
  const pidLog = path.join(dir, "tsrs-pids.txt");
  const wrapper = path.join(dir, "tsrs-wrap.sh");
  await Bun.write(wrapper, `#!/bin/sh\necho $$ >> "${pidLog}"\nexec "${realTsrs}" "$@"\n`);
  await chmod(wrapper, 0o755);
  const readPids = async () => {
    const file = Bun.file(pidLog);
    if (!(await file.exists())) return [];
    return (await file.text()).trim().split("\n").filter(Boolean).map(Number);
  };
  return { wrapper, readPids };
}

async function withEnv<T>(
  vars: Readonly<Record<string, string | undefined>>,
  run: () => Promise<T>,
) {
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test.each(["src/web", "src/site"])("browser code in %s is not firmware", async (web) => {
  const config = `export default { board: "pico"${web === "src/web" ? "" : `, web: "${web}"`} };`;
  await openWithFakeCli({ "panio.config.ts": config });
  const page = `class Page { title = document.title; }
export default <p>{new Map().size}</p>;`;
  ide.openText("src/page.ts", page);
  await until(() => ide.problemsIn("src/page.ts").length > 0);
  expect(ide.problemsIn("src/page.ts")).not.toEqual([]);
  const webFiles = ["main.tsx", "page.ts", "style.css", "index.html", "public/app.js"];
  for (const file of webFiles) {
    ide.openText(`${web}/${file}`, page);
  }
  ide.openText("src/sentinel.ts", "var sentinel = 1;\n");
  await until(() => ide.problemsIn("src/sentinel.ts").length > 0);
  for (const file of webFiles) {
    expect(ide.problemsIn(`${web}/${file}`)).toEqual([]);
  }

  const pin = `import { board } from "@0xp/panio/board";\nboard.pins.LED`;
  const device = await assistance("src/main.ts", pin);
  expect(device.completions).not.toBeUndefined();
  expect(device.hover).not.toBeUndefined();
  expect(await assistance(`${web}/util.ts`, pin)).toEqual({
    completions: undefined,
    hover: undefined,
  });
});

describe("tsrs LSP client lifecycle and live-diagnostics guards", () => {
  test("connects via ExtensionAPI, disposes leases, reconnects on restart, and closes on dispose", async () => {
    await openFolder({ "panio.config.ts": CONFIG, "bin/panio": FAKE_PANIO });
    const binary = path.join(ide.root, "bin/panio");
    await chmod(binary, 0o755);
    Object.assign(ide.settings, { binaryPath: binary, simBinaryPath: binary });

    let releaseSlowConnect!: () => void;
    const slowConnect = new Promise<void>((resolve) => {
      releaseSlowConnect = resolve;
    });
    const lsp = createMockLsp({
      onConnect: async (pipe) => {
        if (pipe === "pipe-stale") {
          await slowConnect;
        }
      },
    });
    ide.extensions.set("TypeScriptTeam.native-preview", lsp.extension);

    await start();
    await until(() => ide.statusTexts()[2]?.includes("sync") !== true);

    lsp.fireInit("pipe-stale");
    lsp.fireInit("pipe-live");
    const pin = `import { board } from "@0xp/panio/board";\nboard.pins.LED`;
    const first = await assistance("src/main.ts", pin);
    expect(first.completions).not.toBeUndefined();
    expect(first.hover).not.toBeUndefined();
    expect(lsp.openLeases).toBe(0);

    releaseSlowConnect();
    await until(() => lsp.closed.includes("pipe-stale"));
    expect(lsp.closed).toEqual(["pipe-stale"]);

    ide.openText("src/main.ts", "var x = 1;\n");
    await until(() => ide.problemsIn("src/main.ts").length > 0);
    lsp.fireInit("pipe-next");
    await until(() => lsp.connected.includes("pipe-next") && lsp.closed.includes("pipe-live"));
    expect(lsp.openLeases).toBe(0);

    for (const subscription of ide.subscriptions.splice(0)) {
      await subscription.dispose();
    }
    expect(lsp.closed).toContain("pipe-next");
  });

  test("falls back to workspace tsrs when TS7 extension API never fires initialization", async () => {
    await openFolder({ "panio.config.ts": CONFIG, "bin/panio": FAKE_PANIO });
    const binary = path.join(ide.root, "bin/panio");
    await chmod(binary, 0o755);
    Object.assign(ide.settings, { binaryPath: binary, simBinaryPath: binary });

    const silentInit = new EventEmitter<unknown>();
    const extension: FakeExtension = {
      isActive: true,
      exports: { onLanguageServerInitialized: silentInit.event },
      activate: async () => extension.exports,
    };
    ide.extensions.set("TypeScriptTeam.native-preview", extension);

    await start();
    await until(() => ide.statusTexts()[2]?.includes("sync") !== true);

    const pin = `import { board } from "@0xp/panio/board";\nboard.pins.LED`;
    const result = await assistance("src/main.ts", pin);
    expect((result.hover as Hover | undefined)?.contents.value).toContain("GP25");
    ide.openText("src/main.ts", "var a = 1;\n");
    await until(() => ide.problemsIn("src/main.ts").length > 0);
    expect(ide.problemsIn("src/main.ts")).toEqual([expect.stringContaining("90004")]);
  });

  test("coalesces 5 concurrent fallback starts into one tsrs process and leaves 0 alive on dispose", async () => {
    await openFolder({ "panio.config.ts": CONFIG, "bin/panio": FAKE_PANIO });
    const binary = path.join(ide.root, "bin/panio");
    await chmod(binary, 0o755);
    Object.assign(ide.settings, { binaryPath: binary, simBinaryPath: binary });
    const { wrapper, readPids } = await createPidLoggedTsrs(ide.root);

    await withEnv({ TSRS_BINARY: wrapper, PANIO_TSGO_BIN: undefined }, async () => {
      await start();
      await until(() => ide.statusTexts()[2]?.includes("sync") !== true);

      const pin = `import { board } from "@0xp/panio/board";\nboard.pins.LED`;
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) => assistance(`src/file${i}.ts`, pin)),
      );
      for (const result of results) {
        expect((result.hover as Hover | undefined)?.contents.value).toContain("GP25");
      }
      const pids = await readPids();
      expect(pids).toHaveLength(1);

      for (const subscription of ide.subscriptions.splice(0)) {
        await subscription.dispose();
      }
      await until(() => !isProcessAlive(pids[0]!));
      expect(isProcessAlive(pids[0]!)).toBe(false);
    });
  });

  test("handles lone UTF-16 surrogates and recovers cleanly if fallback tsrs crashes", async () => {
    await openFolder({ "panio.config.ts": CONFIG, "bin/panio": FAKE_PANIO });
    const binary = path.join(ide.root, "bin/panio");
    await chmod(binary, 0o755);
    Object.assign(ide.settings, { binaryPath: binary, simBinaryPath: binary });
    const { wrapper, readPids } = await createPidLoggedTsrs(ide.root);

    await withEnv({ TSRS_BINARY: wrapper, PANIO_TSGO_BIN: undefined }, async () => {
      await start();
      await until(() => ide.statusTexts()[2]?.includes("sync") !== true);

      ide.openText("src/surrogate.ts", "const s = '\uD800';\nvar bad = 1;\n");
      await until(() => ide.problemsIn("src/surrogate.ts").length > 0);
      expect(ide.problemsIn("src/surrogate.ts")).toEqual([expect.stringMatching(/^1:0-11 90004/)]);
      const [firstPid] = await readPids();
      expect(firstPid).toBeDefined();

      process.kill(firstPid!, "SIGKILL");
      await until(() => !isProcessAlive(firstPid!));

      const pin = `import { board } from "@0xp/panio/board";\nboard.pins.LED`;
      const failed = await assistance("src/main.ts", pin);
      expect(failed.hover).toBeUndefined();

      const recovered = await assistance("src/main.ts", pin);
      expect((recovered.hover as Hover | undefined)?.contents.value).toContain("GP25");
      expect(await readPids()).toHaveLength(2);
    });
  });

  test("resolves tsrs binary through symlinked isolated node_modules stores", async () => {
    const isolated = await mkdtemp(path.join(workDir, "isolated-"));
    const storePanio = path.join(isolated, "store/.bun/panio/node_modules/@0xp/panio");
    const storeTsrs = path.join(isolated, "store/.bun/panio/node_modules/tsrs");
    const appDir = path.join(isolated, "app");
    await mkdir(storePanio, { recursive: true });
    await mkdir(path.join(appDir, "node_modules/@0xp"), { recursive: true });
    await Bun.write(path.join(storePanio, "package.json"), JSON.stringify({ name: "@0xp/panio" }));
    await Bun.write(path.join(appDir, "package.json"), JSON.stringify({ name: "app" }));
    await symlink(path.join(ROOT, "node_modules/tsrs"), storeTsrs);
    await symlink(storePanio, path.join(appDir, "node_modules/@0xp/panio"));

    await withEnv({ TSRS_BINARY: undefined, PANIO_TSGO_BIN: undefined }, async () => {
      ide = new Ide(appDir);
      const found = findTsrsBinary([appDir]);
      expect(found).toBeDefined();
      expect(path.basename(found!)).toMatch(/^tsrs(\.exe)?$/);
    });
  });

  test("drops stale out-of-order and closed-document live diagnostics", async () => {
    await openFolder({ "panio.config.ts": CONFIG, "bin/panio": FAKE_PANIO });
    const binary = path.join(ide.root, "bin/panio");
    await chmod(binary, 0o755);
    Object.assign(ide.settings, { binaryPath: binary, simBinaryPath: binary });

    let releaseFirstEdit!: () => void;
    let releaseBeforeClose!: () => void;
    const lsp = createMockLsp({
      onCreate: async (_fileName, text) => {
        if (text.includes("slow_v1")) {
          await new Promise<void>((resolve) => {
            releaseFirstEdit = resolve;
          });
        } else if (text.includes("before_close")) {
          await new Promise<void>((resolve) => {
            releaseBeforeClose = resolve;
          });
        }
      },
    });
    ide.extensions.set("TypeScriptTeam.vscode-typescript", lsp.extension);

    await start();
    await until(() => ide.statusTexts()[2]?.includes("sync") !== true);
    lsp.fireInit("pipe-1");
    await until(() => lsp.connected.includes("pipe-1"));

    ide.openText("src/main.ts", "var slow_v1 = 1;\n");
    await until(() => releaseFirstEdit !== undefined);
    ide.changeText("src/main.ts", "const clean_v2 = 1;\n");
    await Bun.sleep(20);
    releaseFirstEdit();
    await Bun.sleep(20);
    expect(ide.problemsIn("src/main.ts")).toEqual([]);

    ide.openText("src/other.ts", "var before_close = 1;\n");
    await until(() => releaseBeforeClose !== undefined);
    ide.closeText("src/other.ts");
    releaseBeforeClose();
    await Bun.sleep(20);
    expect(ide.problemsIn("src/other.ts")).toEqual([]);
    expect(lsp.openLeases).toBe(0);
  });

  test("degrades gracefully without an LSP extension or workspace tsrs binary", async () => {
    const bareRoot = await mkdtemp(path.join(workDir, "bare-"));
    await Bun.write(path.join(bareRoot, "panio.config.ts"), CONFIG);
    await Bun.write(path.join(bareRoot, "bin/panio"), FAKE_PANIO);
    const binary = path.join(bareRoot, "bin/panio");
    await chmod(binary, 0o755);
    ide = new Ide(bareRoot);
    Object.assign(ide.settings, { binaryPath: binary, simBinaryPath: binary });

    await withEnv({ TSRS_BINARY: undefined, PANIO_TSGO_BIN: undefined }, async () => {
      await start();
      await until(() => ide.statusTexts()[2]?.includes("sync") !== true);
      ide.openText("src/main.ts", "var a = 1;\n");
      const pin = `import { board } from "@0xp/panio/board";\nboard.pins.LED`;
      expect(await assistance("src/main.ts", pin)).toEqual({
        completions: undefined,
        hover: undefined,
      });
      expect(ide.problemsIn("src/main.ts")).toEqual([]);
    });
  });
});

test("saving any file of the web folder runs a check, other pages do not", async () => {
  const calls = await openWithFakeCli();
  const checks = async () => (await calls("check")).length;
  let before = await checks();
  for (const file of ["main.tsx", "style.css", "index.html", "tsconfig.json"]) {
    ide.save(`src/web/${file}`);
    while ((await checks()) === before) await Bun.sleep(5);
    before = await checks();
  }
  ide.save("docs/index.html");
  ide.save("src/notes.css");
  await Bun.sleep(500);
  expect(await checks()).toBe(before);
});

/* ---- Hardware ---- */

describe("hardware", () => {
  test("build shows the size of the firmware", async () => {
    await openWithFakeCli();
    await ide.run("panio.build");
    expect(ide.progress).toContain("compiling app.c");
    expect(ide.messages).toEqual([expect.stringMatching(/10 KB.*2 KB/)]);
  });

  test("build replaces the state of a check that could not run", async () => {
    await openWithFakeCli();
    const { binaryPath } = ide.settings;
    ide.settings["binaryPath"] = "/nonexistent/panio";
    await ide.run("panio.check");
    expect(ide.statusTexts()[2]).toContain("warning");
    ide.settings["binaryPath"] = binaryPath;
    await ide.run("panio.build");
    expect(ide.statusTexts()[2]).toBe("$(check) SRAM 12.5%");
  });

  test("a cancelled build ends quietly, and flashing cannot be cancelled", async () => {
    await openWithFakeCli();
    await Bun.write(path.join(ide.root, "bin/slow"), "");
    const building = ide.run("panio.build");
    await until(() => ide.progress.includes("compiling app.c"));
    ide.cancelled.fire();
    await building;
    expect(ide.messages).toEqual([]);
    expect(ide.executed).toEqual([]);

    await ide.run("panio.flash", "/dev/one");
    expect(ide.notifications.map(({ cancellable }) => cancellable)).toEqual([true, false, false]);
  });

  test("commands that use the serial port take turns", async () => {
    await openWithFakeCli();
    await ide.run("panio.selectPort", "/dev/one");
    const commands = ["panio.monitor", "panio.dev", "panio.flash", "panio.monitor"];
    await Promise.all(commands.map(async (command) => ide.run(command)));
    await until(() => ide.terminals[2]!.text.includes("\n"));

    expect(ide.messages).toEqual(["Flashed the board on /dev/one"]);
    expect(ide.terminals.map(({ isOpen }) => isOpen)).toEqual([false, false, true]);
    expect(ide.terminals[2]!.text).toContain("hello from the board");
  });

  test("flash releases the port of the monitor and asks which board to use", async () => {
    const calls = await openWithFakeCli();
    await ide.run("panio.monitor");
    await until(() => ide.terminals[0]!.text.includes("hello from the board"));

    await ide.run("panio.flash", "/dev/two");

    expect(ide.terminals[0]).toMatchObject({ name: "panio monitor", isOpen: false });
    expect(await calls("flash")).toEqual(["flash", "flash --port /dev/two"]);
    expect(ide.progress).toContain("write 50%");
    expect(ide.messages).toEqual([expect.stringContaining("/dev/two")]);
  });

  test("flash looks up the ports when the flasher does not name them", async () => {
    const calls = await openWithFakeCli();
    await Bun.write(path.join(ide.root, "bin/native"), "");
    await ide.run("panio.flash", "/dev/one");
    expect(await calls("flash")).toEqual(["flash", "flash --port /dev/one"]);
  });

  test("a failure to list the ports is not mistaken for an old CLI", async () => {
    const calls = await openWithFakeCli();
    await Bun.write(path.join(ide.root, "bin/unplugged"), "");
    await ide.run("panio.selectPort", "Auto");
    expect(ide.output.join("\n")).toContain("USB is unavailable");
    expect(await calls("--ndjson")).toEqual([]);

    await Bun.write(path.join(ide.root, "bin/native"), "");
    await ide.run("panio.flash");
    expect(ide.messages).toEqual(["several ports could be pico"]);
  });

  test("a UF2 volume is flashed but not monitored", async () => {
    const calls = await openWithFakeCli();
    await ide.run("panio.selectPort", "/Volumes/RP2");
    await ide.run("panio.flash");
    await ide.run("panio.monitor");
    await until(() => ide.terminals[0]!.text.includes("hello from the board"));
    expect(await calls("flash")).toEqual(["flash --port /Volumes/RP2"]);
    expect(await calls("monitor")).toEqual(["monitor"]);
  });

  test("a selected port is used until it is detected again", async () => {
    const calls = await openWithFakeCli();
    await ide.run("panio.selectPort", "/dev/one");
    expect(ide.picks[0]).toHaveLength(5);
    expect(ide.statusTexts()[1]).toContain("one");
    await ide.run("panio.flash");
    await ide.run("panio.selectPort", "Enter", "/dev/custom");
    await ide.run("panio.flash");
    await ide.run("panio.selectPort", "Auto");
    expect(ide.statusTexts()[1]).toContain("auto");
    expect(await calls("flash")).toEqual(["flash --port /dev/one", "flash --port /dev/custom"]);
  });

  test("doctor prints the report and installs what is missing", async () => {
    const calls = await openWithFakeCli();
    await ide.run("panio.doctor", "Install Missing");
    expect(await calls("doctor")).toEqual(["doctor", "doctor --install"]);
    const report = ide.output.join("\n");
    expect(report).toMatch(/arm-none-eabi-gcc.*missing/);
    expect(report).toContain("/cache/gcc");
  });

  test("doctor asks for the board to install for outside of a project", async () => {
    const calls = await openWithFakeCli({});
    await ide.run("panio.doctor", "Install Missing", "esp32-c3");
    expect(await calls("doctor")).toEqual(["doctor", "doctor --board esp32-c3 --install"]);
    expect(ide.messages).toEqual([expect.stringContaining("Missing")]);
  });

  test("the simulator opens its workbench", async () => {
    await openWithFakeCli();
    await ide.run("panio.openSimulator");
    await until(() => ide.opened.length > 0);
    expect(ide.opened).toEqual(["http://127.0.0.1:7264/"]);
  });

  test("tasks run the CLI with the options of their definition, then check once", async () => {
    const calls = await openWithFakeCli();
    const token = {} as vscode.CancellationToken;
    const tasks = (await ide.taskProvider?.provideTasks(token)) ?? [];
    expect(tasks.map(({ name }) => name)).toEqual([
      "check",
      "build",
      "flash",
      "monitor",
      "dev",
      "doctor",
    ]);
    const definition = { type: "panio", command: "flash", port: "/dev/one", force: true };
    const task = { definition, scope: { uri: new Uri(ide.root) } } as unknown as vscode.Task;
    const resolved = await ide.taskProvider?.resolveTask(task, token);
    expect(resolved?.definition).toBe(definition);
    expect(resolved?.execution).toMatchObject({
      process: ide.settings["binaryPath"],
      args: ["flash", "--dir", ide.root, "--port", "/dev/one", "--force"],
    });

    expect(resolved?.problemMatchers).toEqual([]);
    ide.taskEnded.fire({ execution: { task: resolved! } });
    while ((await calls("check")).length < 2) await Bun.sleep(5);
  });

  test("tasks use the selected board and port unless their definition names others", async () => {
    await openWithFakeCli();
    await ide.run("panio.selectPort", "/Volumes/RP2");
    await ide.run("panio.selectBoard", "esp32-c3");
    const token = {} as vscode.CancellationToken;
    const scope = { uri: new Uri(ide.root) };
    const argumentsOf = async (definition: object) => {
      const task = {
        definition: { type: "panio", ...definition },
        scope,
      } as unknown as vscode.Task;
      const resolved = await ide.taskProvider?.resolveTask(task, token);
      return (resolved?.execution as vscode.ProcessExecution).args.slice(3).join(" ");
    };
    expect(await argumentsOf({ command: "check" })).toBe("--board esp32-c3");
    expect(await argumentsOf({ command: "flash" })).toBe("--board esp32-c3 --port /Volumes/RP2");
    expect(await argumentsOf({ command: "monitor" })).toBe("--board esp32-c3");
    expect(await argumentsOf({ command: "monitor", board: "pico", port: "/dev/two" })).toBe(
      "--board pico --port /dev/two",
    );
  });
});

/* ---- Bundles ---- */

const BUNDLE_NODE_SCRIPT = `
  const Module = require("node:module");
  const path = require("node:path");
  const root = process.env.BUNDLE_ROOT;
  const noop = () => ({ dispose: () => undefined });
  class EventEmitter { constructor() { this.event = () => noop(); } fire() {} dispose() {} }
  class Uri { constructor(fsPath) { this.fsPath = fsPath; this.scheme = "file"; } toString() { return this.fsPath; } static file(p) { return new Uri(p); } }
  class Range { constructor(a, b, c, d) { this.start = { line: a, character: b }; this.end = { line: c, character: d }; } }
  class Diagnostic { constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; } }
  class MarkdownString { constructor(value) { this.value = value; } }
  class Hover { constructor(contents, range) { this.contents = contents; this.range = range; } }
  class CompletionItem { constructor(label, kind) { this.label = label; this.kind = kind; } }
  let hoverProvider;
  let openListener;
  let liveDiags = [];
  const mockVscode = {
    EventEmitter, Uri, Range, Diagnostic, MarkdownString, Hover, CompletionItem,
    CompletionItemKind: { Property: 9, Value: 11 },
    DiagnosticSeverity: { Error: 0, Warning: 1 },
    StatusBarAlignment: { Left: 1 },
    ThemeColor: class {},
    commands: { registerCommand: noop },
    extensions: { getExtension: () => undefined },
    languages: {
      registerCompletionItemProvider: noop,
      registerHoverProvider: (_sel, p) => { hoverProvider = p; return noop(); },
      onDidChangeDiagnostics: noop,
      getDiagnostics: () => [],
      createDiagnosticCollection: (name) => ({
        set: (_u, d) => { if (name === "panio-syntax") liveDiags = d; },
        delete: () => undefined, clear: () => undefined, dispose: () => undefined,
      }),
    },
    tasks: { onDidEndTaskProcess: noop, registerTaskProvider: noop },
    window: {
      activeTextEditor: undefined,
      onDidChangeActiveTextEditor: noop,
      createOutputChannel: () => ({ appendLine: () => undefined, show: () => undefined, dispose: () => undefined }),
      createStatusBarItem: () => ({ show: () => undefined, hide: () => undefined, dispose: () => undefined }),
    },
    workspace: {
      workspaceFolders: [{ uri: new Uri(root), name: "app", index: 0 }],
      textDocuments: [],
      getConfiguration: () => ({ get: (key, fallback) => (key === "binaryPath" ? "/nonexistent/panio" : fallback) }),
      findFiles: async () => [new Uri(path.join(root, "panio.config.ts"))],
      createFileSystemWatcher: () => ({ onDidCreate: noop, onDidChange: noop, onDidDelete: noop, dispose: () => undefined }),
      onDidSaveTextDocument: noop,
      onDidOpenTextDocument: (fn) => { openListener = fn; return noop(); },
      onDidChangeTextDocument: noop,
      onDidCloseTextDocument: noop,
      onDidChangeConfiguration: noop,
    },
  };
  const load = Module._load;
  Module._load = (id, ...rest) => (id === "vscode" ? mockVscode : load(id, ...rest));
  const ext = require("./dist/extension.js");
  (async () => {
    const subscriptions = [];
    const workspaceState = { get: (_k, f) => f, update: async () => undefined };
    await ext.activate({ subscriptions, workspaceState });
    const fileName = path.join(root, "src/main.ts");
    const pinText = 'import { board } from "@0xp/panio/board";\\nboard.pins.LED';
    const hover = await hoverProvider.provideHover(
      { uri: new Uri(fileName), fileName, version: 1, getText: () => pinText, offsetAt: () => pinText.length, positionAt: (o) => o },
      {},
      {},
    );
    openListener({ uri: new Uri(fileName), fileName, version: 2, getText: () => "var a = 1;\\n" });
    for (let i = 0; i < 200 && liveDiags.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    await ext.deactivate();
    for (const s of subscriptions) await s.dispose();
    console.log(JSON.stringify({ hover: hover?.contents?.value ?? "", diagCode: liveDiags[0]?.code ?? null }));
  })();
`;

test("the bundle loads and runs tsrs in Node without Bun", async () => {
  const build = Bun.spawn(["bun", "scripts/build-vscode.ts"], { cwd: ROOT, stdout: "ignore" });
  expect(await build.exited).toBe(0);
  const projectDir = await mkdtemp(path.join(workDir, "node-bundle-"));
  await linkPanio(projectDir);
  await Bun.write(path.join(projectDir, "panio.config.ts"), CONFIG);

  const node = Bun.spawn(["node", "-e", BUNDLE_NODE_SCRIPT], {
    cwd: EXTENSION,
    env: { ...process.env, BUNDLE_ROOT: projectDir },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    node.exited,
    new Response(node.stdout).text(),
    new Response(node.stderr).text(),
  ]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const result = JSON.parse(stdout) as { hover: string; diagCode: number | null };
  expect(result.hover).toContain("GP25");
  expect(result.diagCode).toBe(90_004);
  const text = await Bun.file(path.join(EXTENSION, "dist/extension.js")).text();
  expect(text).not.toMatch(/["']bun:/);
  expect(text).not.toContain("import.meta");
});
