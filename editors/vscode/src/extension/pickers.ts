import * as vscode from "vscode";

import { type BoardId, getBoard, listBoards } from "#boards";

import { formatMemory } from "../shared/format.ts";
import type { BoardSummary, DetectedPort, Services, Target } from "./types.ts";

const CONFIGURED = "Use panio.config";

interface BoardItem extends vscode.QuickPickItem {
  readonly board: BoardId;
}

interface PortItem extends vscode.QuickPickItem {
  readonly port: string;
}

/** The boards of the installed `panio`, or the ones known to the extension without it. */
async function availableBoards(
  { cli, output }: Services,
  root: string,
): Promise<readonly BoardSummary[]> {
  try {
    return await cli.boards(root);
  } catch (error) {
    output.appendLine(`Using the built-in list of boards: ${String(error)}`);
    return listBoards();
  }
}

async function boardItems(
  services: Services,
  root: string,
  current?: BoardId,
): Promise<readonly BoardItem[]> {
  const boards = await availableBoards(services, root);
  return boards.map(({ id, name, mcu, ...memory }): BoardItem => ({
    board: id,
    label: id,
    description: id === current ? `${name} (current)` : name,
    detail: `${mcu} · ${formatMemory(memory)}`,
  }));
}

export async function pickBoard(services: Services, root: string): Promise<BoardId | undefined> {
  const options = { placeHolder: "Select a board", matchOnDescription: true };
  const choice = await vscode.window.showQuickPick(await boardItems(services, root), options);
  return choice?.board;
}

/** Undefined when nothing was picked; without a `board` when the config should decide. */
export async function pickOverride(
  services: Services,
  root: string,
): Promise<Pick<Target, "board"> | undefined> {
  const current = services.projects.board(root);
  const placeHolder =
    current === undefined
      ? "Select a board"
      : `Select a board instead of ${getBoard(current).name}`;
  const items = [
    { board: undefined, label: CONFIGURED },
    ...(await boardItems(services, root, current)),
  ];
  return vscode.window.showQuickPick(items, { placeHolder, matchOnDescription: true });
}

export function portItems(ports: readonly DetectedPort[]): readonly PortItem[] {
  return ports.map(({ port, manufacturer, product }) => ({
    port,
    label: port,
    description: [manufacturer, product].filter((text) => text !== null).join(" "),
  }));
}

export async function pickPort(ports: readonly DetectedPort[]): Promise<string | undefined> {
  const placeHolder = "Select the port of the board";
  const choice = await vscode.window.showQuickPick(portItems(ports), { placeHolder });
  return choice?.port;
}
