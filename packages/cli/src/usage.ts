import { COMMANDS, FLAGS, GLOBAL_FLAGS } from "./command-line.ts";
import { formatTable } from "./text.ts";
import type { CommandName, FlagName, Lines } from "./types.ts";

function describeFlags(flags: readonly FlagName[]): Lines {
  return formatTable(flags.map((name) => [`  ${FLAGS[name].usage}`, FLAGS[name].summary]));
}

function synopsis(name: string, argument: string | undefined): string {
  return argument === undefined ? name : `${name} [${argument}]`;
}

function overview(): Lines {
  const commands = Object.entries(COMMANDS).map(([name, { argument, summary }]) => [
    `  ${synopsis(name, argument)}`,
    summary,
  ]);
  return [
    "Usage: panio <command> [flags]",
    "",
    ...formatTable(commands),
    "",
    ...describeFlags(GLOBAL_FLAGS),
  ];
}

export function usage(command?: CommandName): Lines {
  if (command === undefined) {
    return overview();
  }
  const { argument, flags, summary } = COMMANDS[command];
  return [
    `Usage: panio ${synopsis(command, argument)} [flags]`,
    "",
    summary,
    "",
    ...describeFlags([...flags, ...GLOBAL_FLAGS]),
  ];
}
