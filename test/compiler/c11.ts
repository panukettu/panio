import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type BoardId, getBoard } from "#boards";
import { type CompileResult, compileProject } from "#compiler";

const ROOT = join(import.meta.dir, "../..");
const FLAGS = [
  ...["-std=c11", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-Os", "-g"],
  ...["-fsanitize=address,undefined", "-fno-sanitize-recover=all", "-DPANIO_HOST_TEST"],
  ...["runtime/include", "runtime/rt", "test/runtime", "test/compiler"].map((path) => `-I${path}`),
];

export interface App {
  readonly board: BoardId;
  readonly source: string;
  readonly heapBytes?: number;
}

export interface HarnessedApp extends App {
  /** The C harness, from the root of the repository. */
  readonly harness: string;
}

export function compile({ board, source, heapBytes }: App): Promise<CompileResult> {
  return compileProject({
    board: getBoard(board),
    entry: "main.ts",
    projectRoot: join(ROOT, "test/compiler/virtual"),
    virtualFiles: { "main.ts": source },
    ...(heapBytes !== undefined && { heapBytes }),
  });
}

async function run(command: readonly string[]): Promise<string> {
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

/** Runs the C of a program against the mock HAL, where a freed array is gone for good. */
export async function execute({ harness, ...app }: HarnessedApp): Promise<string> {
  const { diagnostics, output } = await compile(app);
  if (output === undefined) {
    throw new Error(JSON.stringify(diagnostics, undefined, 2));
  }
  const features = Object.entries(output.features).filter(([, isOn]) => isOn);
  const dir = await mkdtemp(join(tmpdir(), "panio-c11-"));
  const binary = join(dir, "app");
  try {
    await Bun.write(join(dir, "panio_gen.h"), output.header);
    await Bun.write(join(dir, "app.c"), output.source);
    await run([
      ...["cc", ...FLAGS, `-I${dir}`],
      ...features.map(([name]) => `-DPANIO_USE_${name.toUpperCase()}=1`),
      ...["runtime/rt/panio_rt.c", "test/compiler/malloc-heap.c", "test/runtime/mock_hal.c"],
      ...[harness, join(dir, "app.c"), "-o", binary, "-lm"],
    ]);
    return await run([binary]);
  } finally {
    await rm(dir, { recursive: true });
  }
}
