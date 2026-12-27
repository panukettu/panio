#!/usr/bin/env bun
import path from "node:path";

import { ConfigError } from "@0xp/panio";
import pkg from "@0xp/panio/package.json" with { type: "json" };

import { UsageError, parseCommandLine } from "./command-line.ts";
import { EXIT_FAILURE, EXIT_INTERRUPTED, EXIT_OK, EXIT_USAGE, runCommand } from "./commands.ts";
import { createProgress } from "./events.ts";
import { createEventSink, createOutput } from "./output.ts";
import type { CliRequest, CliRuntime, CommandRequest, Output } from "./types.ts";
import { usage } from "./usage.ts";

export type { CliRuntime } from "./types.ts";

async function execute(
  { command, flags }: CommandRequest,
  output: Output,
  runtime: CliRuntime,
  json: boolean,
): Promise<number> {
  const { cwd = process.cwd(), signal } = runtime;
  const projectRoot = path.resolve(cwd, flags.dir ?? ".");
  const createSink = (root: string) =>
    createEventSink(output, { cwd, projectRoot: root, progress: createProgress() }, signal);
  return runCommand(command, {
    cwd,
    json,
    flags,
    runtime,
    options: { ...flags, ...runtime, projectRoot },
    output,
    onEvent: createSink(projectRoot),
    createSink,
  });
}

async function respond(
  request: CliRequest,
  output: Output,
  runtime: CliRuntime,
  json: boolean,
): Promise<number> {
  if (request.kind === "command") {
    return execute(request, output, runtime, json);
  }
  if (request.kind === "version") {
    const { version } = pkg;
    output.print([{ type: "version", version }], () => [version]);
  } else {
    const lines = usage(request.command);
    output.print([{ type: "help", text: lines.join("\n") }], () => lines);
  }
  return EXIT_OK;
}

/** Runs one command and returns its exit code: 1 when it failed, 2 when it was called wrongly. */
export async function runCli(argv: readonly string[], runtime: CliRuntime = {}): Promise<number> {
  const json = argv.includes("--json");
  const output = createOutput(json, runtime);
  try {
    return await respond(parseCommandLine(argv), output, runtime, json);
  } catch (error) {
    if (error instanceof UsageError) {
      output.fail({ code: "INVALID_ARGS", message: error.message });
      return EXIT_USAGE;
    }
    if (error instanceof ConfigError) {
      output.fail({ code: error.code, message: error.message });
      return EXIT_FAILURE;
    }
    throw error;
  }
}

async function main(): Promise<void> {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  try {
    process.exitCode = await runCli(process.argv.slice(2), { signal: controller.signal });
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
  if (process.exitCode === EXIT_INTERRUPTED) {
    /* The abandoned command would keep the process alive. */
    process.kill(process.pid, "SIGINT");
  }
}

if (import.meta.main) {
  await main();
}
