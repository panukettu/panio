import * as vscode from "vscode";

import { type BoardId, getBoard, listBoards } from "#boards";

import { formatMemory } from "../shared/format.ts";
import type { BoardSummary, DetectedPort, Services } from "./types.ts";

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

export async function pickBoard(
  services: Services,
  root: string,
  current: BoardId | undefined,
): Promise<BoardId | undefined> {
  const boards = await availableBoards(services, root);
  const items = boards.map(({ id, name, mcu, ...memory }): BoardItem => ({
    board: id,
    label: id,
    description: id === current ? `${name} (current)` : name,
    detail: `${mcu} · ${formatMemory(memory)}`,
  }));
  const placeHolder =
    current === undefined
      ? "Select a board"
      : `Select a board instead of ${getBoard(current).name}`;
  const choice = await vscode.window.showQuickPick(items, {
    placeHolder,
    matchOnDescription: true,
  });
  return choice?.board;
}

export function portItems(ports: readonly DetectedPort[]): readonly PortItem[] {
  return ports.map(({ port, manufacturer, product }) => ({
    port,
    label: port,
    description: [manufacturer, product].filter((text) => text !== null).join(" "),
  }));
}

export async function pickPort(ports: readonly DetectedPort[]): Promise<string | undefined> {
  const placeHolder = "Several boards are connected. Which one?";
  const choice = await vscode.window.showQuickPick(portItems(ports), { placeHolder });
  return choice?.port;
}
