import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type BoardId, getBoard } from "#boards";
import { type CompileResult, compileProject } from "#compiler";

const ROOT = join(import.meta.dir, "../..");
const INCLUDES = [
  ...[
    "runtime/include",
    "runtime/rt",
    "runtime/http",
    "runtime/gfx",
    "runtime/pulse",
    "runtime/persist",
  ],
  ...["test/runtime", "test/compiler"],
];
const STRICT = [
  ...["-std=c11", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-Os"],
  ...INCLUDES.map((path) => `-I${path}`),
];
const HOST = [
  ...["cc", ...STRICT, "-g", "-fsanitize=address,undefined", "-fno-sanitize-recover=all"],
  "-DPANIO_HOST_TEST",
];

export interface App {
  readonly board: BoardId;
  readonly source: string;
  /** Other modules, by their names. */
  readonly files?: Readonly<Record<string, string>>;
  readonly heapBytes?: number;
}

export interface HarnessedApp extends App {
  /** The C harness, from the root of the repository. */
  readonly harness: string;
  /** The HAL functions that the program calls as `spy_<name>` of the harness. */
  readonly spies?: readonly string[];
  readonly defines?: Readonly<Record<string, string>>;
}

/** The folder with the C of a program, and what the runtime has to have for it. */
interface Emitted {
  readonly dir: string;
  readonly source: string;
  readonly features: readonly string[];
}

/** Sends the calls of a HAL function to `spy_<name>` of the harness, which has the same type. */
export function spy(name: string): string {
  return `__typeof__(panio_hal_${name}) spy_${name};\n#define panio_hal_${name} spy_${name}`;
}

export function compile({ board, source, files, heapBytes }: App): Promise<CompileResult> {
  return compileProject({
    board: getBoard(board),
    entry: "main.ts",
    projectRoot: join(ROOT, "test/compiler/virtual"),
    virtualFiles: { ...files, "main.ts": source },
    ...(heapBytes !== undefined && { heapBytes }),
  });
}

export async function runCommand(command: readonly string[]): Promise<string> {
  const child = Bun.spawn([...command], { cwd: ROOT, timeout: 60_000, stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  if (exitCode !== 0 || stderr !== "") {
    throw new Error(`${command[0] ?? ""} ended with ${exitCode}\n${stdout}\n${stderr}`);
  }
  return stdout;
}

function featureFlag(name: string): string {
  return `-DPANIO_USE_${name.replace(/[A-Z]/gu, "_$&").toUpperCase()}=1`;
}

/** The spies come behind the headers that declare what they replace. */
async function emit(app: App, spies: readonly string[] = []): Promise<Emitted> {
  const { diagnostics, output } = await compile(app);
  if (output === undefined) {
    throw new Error(JSON.stringify(diagnostics, undefined, 2));
  }
  const { header, source, features } = output;
  const include = '#include "panio_gen.h"';
  const spied = source.replace(include, [include, ...spies.map(spy)].join("\n"));
  const dir = await mkdtemp(join(tmpdir(), "panio-c11-"));
  await Bun.write(join(dir, "panio_gen.h"), header);
  await Bun.write(join(dir, "app.c"), spied);
  const used = Object.entries(features).filter(([, isOn]) => isOn);
  return { dir, source, features: used.map(([name]) => featureFlag(name)) };
}

/** The C of a program, which a compiler takes without a warning. */
export async function compiledC(app: App, avrRoot?: string): Promise<string> {
  const { dir, source, features } = await emit(app);
  const avr = [join(avrRoot ?? "", "bin/avr-gcc"), "-mmcu=atmega328p", ...STRICT];
  const compiler = avrRoot === undefined ? HOST : avr;
  try {
    await runCommand([
      ...[...compiler, ...features, `-I${dir}`, "-c", join(dir, "app.c")],
      ...["-o", join(dir, "app.o")],
    ]);
    return source;
  } finally {
    await rm(dir, { recursive: true });
  }
}

/** Runs the C of a program against the mock HAL, where a freed array is gone for good. */
export async function execute(harnessed: HarnessedApp): Promise<string> {
  const { harness, spies, defines = {}, ...app } = harnessed;
  const { dir, features } = await emit(app, spies);
  const binary = join(dir, "app");
  const { hal } = getBoard(app.board);
  try {
    await runCommand([
      ...[...HOST, `-I${dir}`, ...features],
      ...Object.entries(defines).map(([name, value]) => `-D${name}=${value}`),
      ...["runtime/rt/panio_rt.c", "test/compiler/malloc-heap.c", "test/runtime/mock_hal.c"],
      ...(features.includes(featureFlag("http"))
        ? ["runtime/http/panio_http.c", "runtime/http/panio_json.c"]
        : []),
      ...(features.includes(featureFlag("jpeg")) ? ["runtime/gfx/panio_jpeg.c"] : []),
      ...(features.includes(featureFlag("pulse")) ? ["runtime/pulse/panio_pulse_proto.c"] : []),
      ...(features.includes(featureFlag("persist"))
        ? ["runtime/persist/panio_persist.c", `runtime/hal-${hal}/hal_${hal}_persist.c`]
        : []),
      ...[harness, join(dir, "app.c"), "-o", binary, "-lm"],
    ]);
    return await runCommand([binary]);
  } finally {
    await rm(dir, { recursive: true });
  }
}
