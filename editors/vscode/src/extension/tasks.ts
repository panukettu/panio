import * as vscode from "vscode";

import { portFlags, projectArguments } from "./arguments.ts";
import type { PanioCli } from "./cli.ts";
import type { Projects } from "./projects.ts";
import type { Launch } from "./types.ts";

export const TASK_TYPE = "panio";
const TASK_COMMANDS = ["check", "build", "flash", "monitor", "dev", "doctor"] as const;
/** The extension checks the project after a task; `$panio` would list every problem twice. */
const NO_MATCHERS: string[] = [];

function option(definition: vscode.TaskDefinition, name: string): string | undefined {
  const value: unknown = definition[name];
  return typeof value === "string" ? value : undefined;
}

function taskArguments(definition: vscode.TaskDefinition, root: string): readonly string[] {
  const command = option(definition, "command") ?? "check";
  const target = { board: option(definition, "board"), port: option(definition, "port") };
  const force = definition["force"] === true ? ["--force"] : [];
  return [...projectArguments(command, root, target), ...portFlags(target), ...force];
}

function toExecution({ command, args, env }: Launch, cwd: string): vscode.ProcessExecution {
  const { PATH = "" } = env;
  return new vscode.ProcessExecution(command, [...args], { cwd, env: { PATH } });
}

export class TaskProvider implements vscode.TaskProvider {
  readonly #cli: PanioCli;
  readonly #projects: Projects;

  constructor(cli: PanioCli, projects: Projects) {
    this.#cli = cli;
    this.#projects = projects;
  }

  provideTasks(): vscode.Task[] {
    return (vscode.workspace.workspaceFolders ?? []).flatMap((folder) =>
      TASK_COMMANDS.flatMap((command) => this.#create({ type: TASK_TYPE, command }, folder) ?? []),
    );
  }

  resolveTask({ definition, scope }: vscode.Task): vscode.Task | undefined {
    const folder = typeof scope === "object" ? scope : vscode.workspace.workspaceFolders?.[0];
    return folder && this.#create(definition, folder);
  }

  /** `panio` prints paths from its working directory, which `$panio` resolves in the folder. */
  #create(
    definition: vscode.TaskDefinition,
    folder: vscode.WorkspaceFolder,
  ): vscode.Task | undefined {
    const root = this.#projects.within(folder.uri.fsPath);
    if (root === undefined) {
      return undefined;
    }
    const command = option(definition, "command") ?? "check";
    const launch = this.#cli.launch("panio", root, taskArguments(definition, root));
    const execution = toExecution(launch, folder.uri.fsPath);
    const task = new vscode.Task(definition, folder, command, "panio", execution, NO_MATCHERS);
    if (command === "build") {
      task.group = vscode.TaskGroup.Build;
    }
    return task;
  }
}
