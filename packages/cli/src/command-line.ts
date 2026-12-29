import { type ParseArgsOptionsConfig, parseArgs } from "node:util";

import {
  BOARD_IDS,
  type BoardId,
  TEMPLATE_IDS,
  type TemplateId,
  isBoardId,
  isTemplateId,
} from "@0xp/panio";

import type {
  CliRequest,
  CommandFlags,
  CommandName,
  CommandSpec,
  FlagHelp,
  FlagName,
} from "./types.ts";

export const COMMANDS: Readonly<Record<CommandName, CommandSpec>> = {
  init: { summary: "Create a project", argument: "name", flags: ["board", "template", "dir"] },
  boards: { summary: "List the boards, or show the pinout of one", argument: "id", flags: [] },
  ports: { summary: "List the connected ports, or those of one board", flags: ["board"] },
  check: { summary: "Report errors and the SRAM estimate", flags: ["board", "dir"] },
  build: { summary: "Compile the firmware", flags: ["board", "dir"] },
  size: { summary: "Show flash and SRAM by group and largest item", flags: ["board", "dir"] },
  flash: {
    summary: "Flash the firmware, after a build if it is out of date",
    flags: ["board", "port", "dir", "force"],
  },
  monitor: { summary: "Stream the serial log", flags: ["board", "port", "baud", "dir"] },
  dev: { summary: "Build, flash and monitor after every change", flags: ["board", "port", "dir"] },
  doctor: { summary: "Report toolchains and SDKs", flags: ["board", "install", "dir"] },
};

export const FLAGS: Readonly<Record<FlagName, FlagHelp>> = {
  board: { usage: "--board <id>", summary: "Board to use instead of the configured one" },
  template: {
    usage: "--template <id>",
    summary: `Starter template (${TEMPLATE_IDS.join(", ")})`,
  },
  port: { usage: "--port <port>", summary: "Port to use instead of the only match" },
  baud: { usage: "--baud <rate>", summary: "Baud rate to use instead of the configured one" },
  dir: { usage: "--dir <path>", summary: "Project directory instead of the current one" },
  force: { usage: "--force", summary: "Build even if the firmware is up to date" },
  install: { usage: "--install", summary: "Download what is missing" },
  json: { usage: "--json", summary: "Print one JSON object per line" },
  help: { usage: "-h, --help", summary: "Show the usage" },
  version: { usage: "-v, --version", summary: "Show the version" },
};

export const GLOBAL_FLAGS: readonly FlagName[] = ["json", "help", "version"];

const OPTIONS = {
  board: { type: "string", multiple: true },
  template: { type: "string" },
  port: { type: "string" },
  baud: { type: "string" },
  dir: { type: "string" },
  force: { type: "boolean" },
  install: { type: "boolean" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const satisfies Record<FlagName, ParseArgsOptionsConfig[string]>;

/** Advice that `parseArgs` appends to its messages. */
const PARSER_ADVICE = /(?:\. To specify|\n)[\s\S]*$/u;
const POSITIVE_INTEGER = /^0*[1-9]\d*$/u;

export class UsageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UsageError";
  }
}

function parseTokens(args: readonly string[]) {
  try {
    return parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new UsageError(message.replace(PARSER_ADVICE, ""), { cause: error });
  }
}

type FlagValues = ReturnType<typeof parseTokens>["values"];

function isCommand(name: string): name is CommandName {
  return Object.hasOwn(COMMANDS, name);
}

function toCommand(name: string | undefined): CommandName {
  if (name === undefined || !isCommand(name)) {
    const problem = name === undefined ? "missing command" : `unknown command "${name}"`;
    throw new UsageError(`${problem}, expected one of ${Object.keys(COMMANDS).join(", ")}`);
  }
  return name;
}

function toBoardId(value: string): BoardId {
  if (!isBoardId(value)) {
    throw new UsageError(`unknown board "${value}", expected one of ${BOARD_IDS.join(", ")}`);
  }
  return value;
}

function toTemplateId(value: string): TemplateId {
  if (!isTemplateId(value)) {
    throw new UsageError(`unknown template "${value}", expected one of ${TEMPLATE_IDS.join(", ")}`);
  }
  return value;
}

function toBaud(value: string): number {
  if (!POSITIVE_INTEGER.test(value)) {
    throw new UsageError(`--baud is "${value}", expected a positive integer`);
  }
  return Number(value);
}

function parseBoardList(values: readonly string[]): readonly BoardId[] {
  const parts = values.flatMap((entry) => entry.split(",")).map((part) => part.trim());
  return [...new Set(parts.map(toBoardId))];
}

function parseSingleBoard(values: readonly string[] | undefined): BoardId | undefined {
  if (values === undefined || values.length === 0) {
    return undefined;
  }
  if (values.length > 1) {
    throw new UsageError("--board may only be specified once");
  }
  const [first] = values;
  return first === undefined ? undefined : toBoardId(first);
}

function rejectUnused(command: CommandName, values: FlagValues, operands: readonly string[]): void {
  const { argument, flags } = COMMANDS[command];
  const accepted: readonly string[] = [...flags, ...GLOBAL_FLAGS];
  const flag = Object.keys(values).find((name) => !accepted.includes(name));
  if (flag !== undefined) {
    throw new UsageError(`"${command}" does not accept --${flag}`);
  }
  const extra = operands[argument === undefined ? 0 : 1];
  if (extra !== undefined) {
    throw new UsageError(`"${command}" does not accept the argument "${extra}"`);
  }
}

function toInitFlags(
  values: FlagValues,
  operand: string | undefined,
): Pick<CommandFlags, "board" | "boards" | "name"> {
  const boards = values.board === undefined ? undefined : parseBoardList(values.board);
  const [board] = boards ?? [];
  return {
    ...(operand !== undefined && { name: operand }),
    ...(board !== undefined && { board }),
    ...(boards !== undefined && { boards }),
  };
}

function toBoardFlags(
  command: CommandName,
  values: FlagValues,
  operand: string | undefined,
): Pick<CommandFlags, "board" | "boards" | "name"> {
  if (command === "init") {
    return toInitFlags(values, operand);
  }
  const board =
    command === "boards" && operand !== undefined
      ? toBoardId(operand)
      : parseSingleBoard(values.board);
  return board === undefined ? {} : { board };
}

function toFlags(
  command: CommandName,
  values: FlagValues,
  operand: string | undefined,
): CommandFlags {
  const { template, port, baud, dir, force = false, install = false } = values;
  return {
    forceBuild: force,
    install,
    ...toBoardFlags(command, values, operand),
    ...(dir !== undefined && { dir }),
    ...(template !== undefined && { template: toTemplateId(template) }),
    ...(port !== undefined && { port }),
    ...(baud !== undefined && { baud: toBaud(baud) }),
  };
}

/** Flags may come before or after the command. Throws `UsageError`. */
export function parseCommandLine(args: readonly string[]): CliRequest {
  const { values, positionals } = parseTokens(args);
  const [name, ...operands] = positionals;
  if (values.version === true) {
    return { kind: "version" };
  }
  if (values.help === true && name === undefined) {
    return { kind: "help" };
  }
  const command = toCommand(name);
  if (values.help === true) {
    return { kind: "help", command };
  }
  rejectUnused(command, values, operands);
  return { kind: "command", command, flags: toFlags(command, values, operands[0]) };
}
