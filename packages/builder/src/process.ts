import { availableParallelism } from "node:os";

export class CommandError extends Error {
  readonly command: readonly string[];
  readonly output: string;

  constructor(command: readonly string[], output: string) {
    super(`${command[0]} failed:\n${output.trim()}`);
    this.name = "CommandError";
    this.command = command;
    this.output = output;
  }
}

/** Runs a tool to completion and returns its stdout. */
export async function run(command: readonly string[], input?: string): Promise<string> {
  const child = Bun.spawn([...command], {
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    throw new CommandError(command, stderr || stdout);
  }
  return stdout;
}

/** Runs `task` for every item, at most one per CPU at a time. */
export async function forEachParallel<T>(
  items: readonly T[],
  task: (item: T) => Promise<void>,
): Promise<void> {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: availableParallelism() }, async () => {
      for (const item of queue) {
        await task(item);
      }
    }),
  );
}
