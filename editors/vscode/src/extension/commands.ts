import path from "node:path";

import * as vscode from "vscode";

import { formatBytes } from "../shared/format.ts";
import { boardFlags, projectArguments } from "./arguments.ts";
import { runDoctor } from "./doctor.ts";
import { runOperation } from "./operations.ts";
import { pickBoard, pickOverride, pickPort, portItems } from "./pickers.ts";
import { listPorts } from "./ports.ts";
import type {
  Command,
  DetectedPort,
  ErrorEvent,
  OperationResult,
  PanioEvent,
  Services,
  Target,
  TerminalKind,
} from "./types.ts";

const WORKBENCH_URL =
  /^Workbench:\s+(?<url>http:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/\S*)?)\s*$/u;
const AUTO_DETECT = "Auto-detect";
const ENTER_PORT = "Enter port manually…";

function activeProject({ projects }: Services): string {
  const { active } = projects;
  if (active === undefined) {
    throw new Error('There is no panio.config in this workspace. Run "Panio: Create Project".');
  }
  return active;
}

function showProblems(): void {
  void vscode.commands.executeCommand("workbench.actions.view.problems");
}

/** Throws what the diagnostics do not explain. */
function reportFailure({ failure, isOk, cancelled }: OperationResult): void {
  if (failure !== undefined) {
    throw new Error(failure.message);
  }
  if (!isOk && !cancelled) {
    showProblems();
  }
}

async function check(services: Services): Promise<void> {
  const root = activeProject(services);
  await services.checks.run(root);
  const { errors = 0, failure } = services.checks.state(root) ?? {};
  if (failure !== undefined) {
    throw new Error(failure);
  }
  if (errors > 0) {
    showProblems();
  }
}

async function build(services: Services): Promise<void> {
  const root = activeProject(services);
  const args = projectArguments("build", root, services.projects.target(root));
  const result = await runOperation(services, { title: "Building firmware", root, args });
  reportFailure(result);
  for (const event of result.events) {
    if (event.type === "build_complete") {
      const { flashBytes, sramBytes } = event;
      const sizes = `${formatBytes(flashBytes)} flash, ${formatBytes(sramBytes)} SRAM`;
      void vscode.window.showInformationMessage(`Built the firmware: ${sizes}`);
    }
  }
}

/** An interrupted flash can leave the board without firmware. */
async function runFlash(
  services: Services,
  root: string,
  target: Target,
): Promise<OperationResult> {
  const args = projectArguments("flash", root, target);
  return runOperation(services, { title: "Flashing", root, args, cancellable: false });
}

/** Without the flasher, a port can still be entered. */
async function detectedPorts(services: Services, root: string): Promise<readonly DetectedPort[]> {
  try {
    return await listPorts(services, root);
  } catch (error) {
    services.output.appendLine(String(error));
    return [];
  }
}

/** The flasher reports several matching ports as `PORT_NOT_FOUND`, without the candidates. */
async function flashCandidates(
  services: Services,
  root: string,
  failure: ErrorEvent | undefined,
): Promise<readonly DetectedPort[]> {
  if (failure?.code === "PORT_AMBIGUOUS") {
    return failure.candidates;
  }
  return failure?.code === "PORT_NOT_FOUND" ? detectedPorts(services, root) : [];
}

/** Undefined when the user did not choose another port. */
async function flashToPort(services: Services, root: string): Promise<OperationResult | undefined> {
  const target = services.projects.target(root);
  const result = await runFlash(services, root, target);
  const candidates = await flashCandidates(services, root, result.failure);
  /* The flasher has tried the only candidate already, unless it was told to use another port. */
  if (candidates.length <= (target.port === undefined ? 1 : 0)) {
    return result;
  }
  const port = await pickPort(candidates);
  return port === undefined ? undefined : runFlash(services, root, { ...target, port });
}

async function flash(services: Services): Promise<void> {
  const root = activeProject(services);
  const result = await services.terminals.withSerial(async () => flashToPort(services, root));
  if (result === undefined) {
    return;
  }
  reportFailure(result);
  for (const event of result.events) {
    if (event.type === "flash_complete") {
      void vscode.window.showInformationMessage(`Flashed the board on ${event.port}`);
    }
  }
}

function openSerial(kind: TerminalKind): Command {
  return async (services) => {
    const root = activeProject(services);
    const args = projectArguments(kind, root, services.projects.target(root));
    await services.terminals.start(kind, services.cli.launch("panio", root, args));
  };
}

async function pickFolder(): Promise<string> {
  const { workspaceFolders = [] } = vscode.workspace;
  const folder =
    workspaceFolders.length > 1
      ? await vscode.window.showWorkspaceFolderPick()
      : workspaceFolders[0];
  if (folder === undefined) {
    throw new Error("Open the folder in which the project should be created first.");
  }
  return folder.uri.fsPath;
}

async function openSources(events: readonly PanioEvent[]): Promise<void> {
  const sources = events.flatMap((event) =>
    event.type === "init_file" && event.path.includes(`${path.sep}src${path.sep}`)
      ? event.path
      : [],
  );
  for (const source of sources) {
    await vscode.window.showTextDocument(vscode.Uri.file(source));
  }
}

async function init(services: Services): Promise<void> {
  const root = await pickFolder();
  const board = await pickBoard(services, root);
  if (board === undefined) {
    return;
  }
  const args = ["init", "--board", board, "--dir", root];
  const result = await runOperation(services, { title: "Creating project", root, args });
  if (result.cancelled) {
    return;
  }
  reportFailure(result);
  await services.projects.refresh();
  await openSources(result.events);
}

async function doctor(services: Services): Promise<void> {
  await runDoctor(services, services.projects.active ?? (await pickFolder()));
}

async function selectBoard(services: Services): Promise<void> {
  const root = activeProject(services);
  const override = await pickOverride(services, root);
  if (override !== undefined) {
    await services.projects.selectBoard(root, override.board);
    await services.checks.run(root);
  }
}

/** Undefined when no port was chosen or entered. */
async function chosenPort(choice: vscode.QuickPickItem | undefined): Promise<string | undefined> {
  const port =
    choice?.label === ENTER_PORT
      ? await vscode.window.showInputBox({ prompt: "Device path or COM port" })
      : choice?.label;
  return port === "" ? undefined : port;
}

async function selectPort(services: Services): Promise<void> {
  const root = activeProject(services);
  const ports = await detectedPorts(services, root);
  const items: vscode.QuickPickItem[] = [
    { label: AUTO_DETECT, description: "Use the only connected board" },
    ...portItems(ports),
    { label: ENTER_PORT },
  ];
  const choice = await vscode.window.showQuickPick(items, { placeHolder: "Select a port" });
  if (choice?.label === AUTO_DETECT) {
    await services.projects.selectPort(root, undefined);
    return;
  }
  const port = await chosenPort(choice);
  if (port !== undefined) {
    const kind = ports.find((detected) => detected.port === port)?.kind;
    await services.projects.selectPort(root, port, kind);
  }
}

async function openSimulator(services: Services): Promise<void> {
  const root = activeProject(services);
  const args = [root, ...boardFlags(services.projects.target(root))];
  const launch = services.cli.launch("panio-sim", root, args);
  let isOpen = false;
  await services.terminals.start("simulator", launch, (line) => {
    const url = isOpen ? undefined : WORKBENCH_URL.exec(line)?.groups?.["url"];
    if (url !== undefined) {
      isOpen = true;
      void vscode.env.openExternal(vscode.Uri.parse(url));
    }
  });
}

const COMMANDS: Readonly<Record<string, Command>> = {
  "panio.check": check,
  "panio.build": build,
  "panio.flash": flash,
  "panio.monitor": openSerial("monitor"),
  "panio.dev": openSerial("dev"),
  "panio.init": init,
  "panio.doctor": doctor,
  "panio.selectBoard": selectBoard,
  "panio.selectPort": selectPort,
  "panio.openSimulator": openSimulator,
};

async function runCommand(command: Command, services: Services): Promise<void> {
  try {
    await command(services);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    services.output.appendLine(`error: ${message}`);
    void vscode.window.showErrorMessage(message);
  }
}

export function registerCommands(services: Services): readonly vscode.Disposable[] {
  return Object.entries(COMMANDS).map(([id, command]) =>
    vscode.commands.registerCommand(id, async () => runCommand(command, services)),
  );
}
