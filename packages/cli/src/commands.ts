import {
  BOARD_IDS,
  ConfigError,
  type CoreBuildResult,
  type CoreCheckResult,
  type CoreDoctorReport,
  build,
  check,
  describeBoard,
  dev,
  doctor,
  flash,
  listPorts,
  listProjectBoards,
  monitor,
  size,
} from "@0xp/panio";

import { formatBoard, formatBoardList } from "./boards.ts";
import { formatHttp } from "./events.ts";
import { runInitCommand } from "./init-flow.ts";
import { formatPorts } from "./ports.ts";
import type {
  CommandContext,
  CommandHandler,
  CommandName,
  ExitCodes,
  Outcome,
  Output,
} from "./types.ts";

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;
export const EXIT_INTERRUPTED = 130;

const INIT_EXIT_CODES: ExitCodes = {
  ok: EXIT_OK,
  failure: EXIT_FAILURE,
  interrupted: EXIT_INTERRUPTED,
};

function exitCode({ ok }: Outcome): number {
  return ok ? EXIT_OK : EXIT_FAILURE;
}

function printAnalysis(result: CoreCheckResult | CoreBuildResult, output: Output): number {
  const http = result.report?.http;
  if (http !== undefined) {
    output.print([], () => formatHttp(http));
  }
  return exitCode(result);
}

function printBoards({ options: { board }, output }: CommandContext): number {
  if (board === undefined) {
    const boards = listProjectBoards();
    output.print(boards, () => formatBoardList(boards));
  } else {
    const manifest = describeBoard(board);
    output.print([manifest], () => formatBoard(manifest));
  }
  return EXIT_OK;
}

async function printPorts({ options, output, onEvent }: CommandContext): Promise<number> {
  const result = await listPorts(options.board, options.flasherOptions);
  if (result.ok) {
    const { value: ports } = result;
    output.print([{ type: "ports", ports }], () => formatPorts(ports));
  } else {
    const { code, message } = result;
    onEvent({ type: "error", code, message });
  }
  return exitCode(result);
}

async function runMonitor({ options, onEvent }: CommandContext): Promise<number> {
  const { done } = await monitor(options, onEvent);
  const result = await done;
  return options.signal?.aborted === true ? EXIT_OK : exitCode(result);
}

/** Without a project, reports every board; installing for all of them has to be asked for. */
async function inspect({ options, onEvent }: CommandContext): Promise<CoreDoctorReport> {
  const { board, install } = options;
  const boards = board === undefined ? {} : { boards: [board] };
  try {
    return await doctor({ ...options, ...boards }, onEvent);
  } catch (error) {
    const isOutside = error instanceof ConfigError && error.code === "CONFIG_NOT_FOUND";
    if (install || !isOutside) {
      throw error;
    }
    return doctor({ ...options, boards: BOARD_IDS }, onEvent);
  }
}

async function runDoctor(context: CommandContext): Promise<number> {
  try {
    return exitCode(await inspect(context));
  } catch (error) {
    if (error instanceof ConfigError || !(error instanceof Error)) {
      throw error;
    }
    context.onEvent({ type: "error", code: "TOOLCHAIN_FAILED", message: error.message });
    return EXIT_FAILURE;
  }
}

async function runSize({ options, onEvent, json }: CommandContext) {
  const result = await size(options, (event) => {
    if (
      !json ||
      event.type === "size" ||
      event.type === "error" ||
      (event.type === "diagnostics" && event.diagnostics.some((d) => d.severity === "error"))
    ) {
      onEvent(event);
    }
  });
  return exitCode(result);
}

const HANDLERS: Readonly<Record<CommandName, CommandHandler>> = {
  init: async (context) => runInitCommand(context, INIT_EXIT_CODES),
  boards: async (context) => printBoards(context),
  ports: printPorts,
  check: async ({ options, onEvent, output }) =>
    printAnalysis(await check(options, onEvent), output),
  build: async ({ options, onEvent, output }) =>
    printAnalysis(await build(options, onEvent), output),
  size: runSize,
  flash: async ({ options, onEvent }) => exitCode(await flash(options, onEvent)),
  monitor: runMonitor,
  dev: async ({ options, onEvent }) => {
    const { done } = await dev(options, onEvent);
    await done;
    return EXIT_OK;
  },
  doctor: runDoctor,
};

/** These release the port before they end. */
const STOPPABLE: readonly CommandName[] = ["monitor", "dev"];

/** Abandons `running` when the signal comes first. */
async function interruptible(running: Promise<number>, signal: AbortSignal): Promise<number> {
  const settled = new AbortController();
  const interruption = new Promise<number>((resolve) => {
    const options = { once: true, signal: settled.signal };
    signal.addEventListener("abort", () => resolve(EXIT_INTERRUPTED), options);
  });
  try {
    return await Promise.race([running, interruption]);
  } finally {
    settled.abort();
  }
}

export async function runCommand(command: CommandName, context: CommandContext): Promise<number> {
  const { signal } = context.options;
  if (signal === undefined || STOPPABLE.includes(command)) {
    return HANDLERS[command](context);
  }
  return signal.aborted ? EXIT_INTERRUPTED : interruptible(HANDLERS[command](context), signal);
}
