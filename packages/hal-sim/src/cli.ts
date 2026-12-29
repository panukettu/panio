#!/usr/bin/env bun
import path from "node:path";
import { parseArgs } from "node:util";

import { BOARD_IDS, getBoard, isBoardId } from "#boards";

import { DEFAULT_HTTP_PORT, startSimProject } from "./runner.ts";
import { DEFAULT_PORT, startSimServer } from "./server.ts";
import type { SimProject, SimServerOptions } from "./types.ts";
import { type RunnerListener, type RunnerMessage, errorMessage } from "./worker-protocol.ts";

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;
const MAX_PORT = 65_535;

const USAGE = `Usage: bun run sim [dir] [flags]

Runs a panio project on a virtual board and serves a live workbench for it.

  --board <id>       Board to use instead of the configured one
  --entry <path>     Entry module to use instead of the configured one
  --port <n>         Port of the workbench, ${DEFAULT_PORT} by default, 0 for a free one
  --http-port <n>    Port of this machine for the HTTP server of the app, 0 for a free one.
                     By default the one the app asks for or, if below 1024, ${DEFAULT_HTTP_PORT}
  --no-watch         Do not follow changes of the app and its pages
  --no-auto-devices  Do not attach virtual displays and sensors
  --headless         Print the serial log without serving the workbench
  -h, --help         Show the usage
`;

type Print = (text: string) => void;

export interface SimCliRuntime {
  /** Defaults to the working directory of the process. */
  readonly cwd?: string;
  readonly stdout?: Print;
  readonly stderr?: Print;
  /** Ends the simulation. Without it, it runs until the process ends. */
  readonly signal?: AbortSignal;
}

interface SimCliSession {
  readonly stdout: Print;
  readonly stderr: Print;
  readonly signal: AbortSignal | undefined;
}

interface SimCliRequest {
  readonly isHelp: boolean;
  readonly isHeadless: boolean;
  readonly options: SimServerOptions;
}

interface RunningSim {
  readonly project: SimProject | undefined;
  readonly url?: string;
  readonly stop: () => Promise<void>;
}

function writeStdout(text: string): void {
  process.stdout.write(text);
}

function writeStderr(text: string): void {
  process.stderr.write(text);
}

function parseTokens(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      board: { type: "string" },
      entry: { type: "string" },
      port: { type: "string" },
      "http-port": { type: "string" },
      "no-watch": { type: "boolean", default: false },
      "no-auto-devices": { type: "boolean", default: false },
      headless: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
}

function toBoard(value: string | undefined): Pick<SimServerOptions, "board"> {
  if (value !== undefined && !isBoardId(value)) {
    throw new TypeError(`unknown board "${value}", expected one of ${BOARD_IDS.join(", ")}`);
  }
  return value === undefined ? {} : { board: value };
}

function toPort(flag: string, value: string): number {
  if (!/^\d+$/u.test(value) || Number(value) > MAX_PORT) {
    throw new TypeError(`${flag} is "${value}", expected 0 to ${MAX_PORT}`);
  }
  return Number(value);
}

function toPorts(
  port: string | undefined,
  httpPort: string | undefined,
): Pick<SimServerOptions, "port" | "httpPort"> {
  return {
    ...(port !== undefined && { port: toPort("--port", port) }),
    ...(httpPort !== undefined && { httpPort: toPort("--http-port", httpPort) }),
  };
}

function parseCommandLine(argv: readonly string[], cwd: string): SimCliRequest {
  const { values, positionals } = parseTokens(argv);
  const [directory = ".", extra] = positionals;
  if (extra !== undefined) {
    throw new TypeError(`unexpected argument "${extra}"`);
  }
  return {
    isHelp: values.help,
    isHeadless: values.headless,
    options: {
      projectRoot: path.resolve(cwd, directory),
      ...toBoard(values.board),
      ...toPorts(values.port, values["http-port"]),
      ...(values.entry !== undefined && { entry: values.entry }),
      watch: !values["no-watch"],
      liveReload: !values["no-watch"],
      autoDevices: !values["no-auto-devices"],
    },
  };
}

/** A reload mostly gets the same port again, which is no news. */
function createPrinter(stdout: Print, stderr: Print): RunnerListener {
  let shownUrl: string | null = null;
  return (message) => {
    printMessage(message, stdout, stderr);
    if (message.type === "http_server" && message.url !== null && message.url !== shownUrl) {
      shownUrl = message.url;
      stdout(`HTTP server: ${message.url} (port ${message.firmwarePort} of the board)\n`);
    }
  };
}

function printMessage(message: RunnerMessage, stdout: Print, stderr: Print): void {
  if (message.type === "uart_log") {
    stdout(`[${(message.timestampMs / 1000).toFixed(3)}] ${message.message}\n`);
  } else if (message.type === "app_error") {
    stderr(`error: ${message.message}\n`);
  } else if (message.type === "reloaded") {
    stdout(`Reloaded on ${getBoard(message.boardId).name}\n`);
  } else if (message.type === "assets_changed") {
    stdout(`Updated ${message.paths.join(", ")}\n`);
  }
}

async function open({ isHeadless, options }: SimCliRequest): Promise<RunningSim> {
  if (isHeadless) {
    const runner = await startSimProject(options);
    return { project: runner.project, stop: async () => runner.stop() };
  }
  const { runner, url, stop } = await startSimServer(options);
  return { project: runner.project, url, stop };
}

function describe({ project, url }: RunningSim): string {
  const board = project === undefined ? "" : ` on ${getBoard(project.boardId).name}`;
  const app = `Simulating ${project?.entry ?? "nothing"}${board}\n`;
  return url === undefined ? app : `${app}Workbench: ${url}\n`;
}

async function simulate(request: SimCliRequest, session: SimCliSession): Promise<number> {
  const { signal, stdout, stderr } = session;
  const onMessage = createPrinter(stdout, stderr);
  try {
    const running = await open({ ...request, options: { ...request.options, onMessage } });
    stdout(describe(running));
    await untilAborted(signal);
    await running.stop();
    return EXIT_OK;
  } catch (error) {
    stderr(`error: ${errorMessage(error)}\n`);
    return EXIT_FAILURE;
  }
}

async function untilAborted(signal: AbortSignal | undefined): Promise<void> {
  await new Promise<void>((resolve) => {
    signal?.addEventListener("abort", () => resolve(), { once: true });
    if (signal?.aborted === true) {
      resolve();
    }
  });
}

/** Runs until `signal` aborts. Returns the exit code: 1 when it failed, 2 when it was called wrongly. */
export async function runSimCli(
  argv: readonly string[],
  runtime: SimCliRuntime = {},
): Promise<number> {
  const { cwd = process.cwd(), signal, stdout = writeStdout, stderr = writeStderr } = runtime;
  let request: SimCliRequest;
  try {
    request = parseCommandLine(argv, cwd);
  } catch (error) {
    stderr(`error: ${errorMessage(error)}\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (request.isHelp) {
    stdout(USAGE);
    return EXIT_OK;
  }
  return simulate(request, { signal, stdout, stderr });
}

async function main(): Promise<void> {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  try {
    process.exitCode = await runSimCli(process.argv.slice(2), { signal: controller.signal });
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
}

if (import.meta.main) {
  await main();
}
