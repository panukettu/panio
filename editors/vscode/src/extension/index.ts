import path from "node:path";

import * as vscode from "vscode";

import { Checks } from "./checks.ts";
import { PanioCli } from "./cli.ts";
import { registerCommands } from "./commands.ts";
import { ProblemList } from "./diagnostics.ts";
import { registerLanguageFeatures } from "./language.ts";
import { CONFIG_GLOB, Projects } from "./projects.ts";
import { StatusBar } from "./status-bar.ts";
import { TASK_TYPE, TaskProvider } from "./tasks.ts";
import { Terminals } from "./terminals.ts";
import type { Services } from "./types.ts";

const terminals = new Terminals();

function onSave({ projects, checks }: Services, { uri, fileName }: vscode.TextDocument): void {
  const root = projects.containing(fileName);
  const isEnabled = vscode.workspace.getConfiguration("panio", uri).get("checkOnSave", true);
  if (root === undefined || !isEnabled) {
    return;
  }
  if (fileName.endsWith(".ts") || projects.isWeb(root, fileName)) {
    checks.schedule(root);
  }
}

async function onConfigChange({ projects, checks }: Services, uri: vscode.Uri): Promise<void> {
  const known = projects.roots;
  await projects.refresh();
  for (const gone of known.filter((root) => !projects.roots.includes(root))) {
    checks.forget(gone);
  }
  const root = path.dirname(uri.fsPath);
  if (projects.roots.includes(root)) {
    checks.schedule(root);
  }
}

function onTaskEnd({ projects, checks }: Services, { definition, scope }: vscode.Task): void {
  const root = typeof scope === "object" ? projects.within(scope.uri.fsPath) : projects.active;
  if (definition.type === TASK_TYPE && root !== undefined) {
    checks.schedule(root);
  }
}

function watchFiles(services: Services): readonly vscode.Disposable[] {
  const { window, workspace } = vscode;
  const { projects } = services;
  const configs = workspace.createFileSystemWatcher(CONFIG_GLOB);
  const onChange = (uri: vscode.Uri): void => void onConfigChange(services, uri);
  return [
    configs,
    configs.onDidCreate(onChange),
    configs.onDidChange(onChange),
    configs.onDidDelete(onChange),
    workspace.onDidSaveTextDocument((document) => onSave(services, document)),
    window.onDidChangeActiveTextEditor((editor) => {
      if (editor !== undefined) {
        projects.follow(editor.document.fileName);
      }
    }),
  ];
}

function showState({ projects, checks }: Services): readonly vscode.Disposable[] {
  const statusBar = new StatusBar(projects, checks);
  const update = (): void => statusBar.update();
  return [statusBar, projects.onDidChange(update), checks.onDidChange(update)];
}

function createServices(context: vscode.ExtensionContext): Services {
  const projects = new Projects(context.workspaceState);
  const problems = new ProblemList();
  const cli = new PanioCli();
  const checks = new Checks(cli, projects, problems);
  const output = vscode.window.createOutputChannel("panio");
  const onDiagnostics = vscode.languages.onDidChangeDiagnostics(({ uris }) => {
    for (const uri of uris) {
      problems.refresh(uri);
    }
  });
  context.subscriptions.push(onDiagnostics, checks, projects, problems, output);
  return { projects, cli, checks, terminals, output };
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const services = createServices(context);
  const { projects, checks, cli } = services;
  context.subscriptions.push(
    ...showState(services),
    ...registerCommands(services),
    ...registerLanguageFeatures(projects),
    ...watchFiles(services),
    vscode.tasks.onDidEndTaskProcess(({ execution }) => onTaskEnd(services, execution.task)),
    vscode.tasks.registerTaskProvider(TASK_TYPE, new TaskProvider(cli, projects)),
  );
  await projects.refresh();
  const file = vscode.window.activeTextEditor?.document.fileName;
  if (file !== undefined) {
    projects.follow(file);
  }
  for (const root of projects.roots) {
    void checks.run(root);
  }
}

export async function deactivate(): Promise<void> {
  await terminals.stopAll();
}
