import path from "node:path";

import * as vscode from "vscode";

import type { BoardId } from "#boards";

import { activeBoard, findConfigFile, isWebFile } from "../shared/config-reader.ts";
import { currentHost } from "./binary.ts";
import type { ProjectFiles, Target } from "./types.ts";

export const CONFIG_GLOB = "**/panio.config.{ts,json}";
const EXCLUDE_GLOB = "**/node_modules/**";

function isInside(folder: string, file: string): boolean {
  return file === folder || file.startsWith(folder + path.sep);
}

/** The Panio projects of the workspace and what the user selected for them. */
export class Projects {
  readonly #memory: vscode.Memento;
  readonly #changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.#changed.event;
  readonly #host = currentHost();
  #roots: readonly string[] = [];
  #current: string | undefined;

  constructor(memory: vscode.Memento) {
    this.#memory = memory;
  }

  get roots(): readonly string[] {
    return this.#roots;
  }

  /** The project that was edited last. */
  get active(): string | undefined {
    return this.#current ?? this.#roots[0];
  }

  async refresh(): Promise<void> {
    const files = await vscode.workspace.findFiles(CONFIG_GLOB, EXCLUDE_GLOB);
    const roots = files.map(({ fsPath }) => path.dirname(fsPath));
    this.#roots = [...new Set(roots)].toSorted((a, b) => a.localeCompare(b));
    this.#current = this.#roots.find((root) => root === this.#current);
    this.#changed.fire();
  }

  /** The innermost project around `file`. */
  containing(file: string): string | undefined {
    return this.#roots.findLast((root) => isInside(root, file));
  }

  isWeb(root: string, file: string): boolean {
    return isWebFile(root, file, this.#host.readText);
  }

  /** The innermost project around `file`, unless the file is for the browser. */
  containingFirmware(file: string): string | undefined {
    const root = this.containing(file);
    return root === undefined || this.isWeb(root, file) ? undefined : root;
  }

  /** The project in `folder` that was edited last. */
  within(folder: string): string | undefined {
    return [this.active ?? [], this.#roots].flat().find((root) => isInside(folder, root));
  }

  follow(file: string): void {
    const root = this.containing(file);
    if (root !== undefined && root !== this.#current) {
      this.#current = root;
      this.#changed.fire();
    }
  }

  files(root: string): ProjectFiles {
    const { readText } = this.#host;
    const configFile = findConfigFile(root, readText) ?? path.join(root, "panio.config.ts");
    return { root, configFile, readText };
  }

  target(root: string): Target {
    return this.#memory.get<Target>(`target:${root}`, {});
  }

  /** Only `panio` can tell which board a config computes; it generates the types for it. */
  board(root: string): BoardId | undefined {
    return this.target(root).board ?? activeBoard(root, this.#host.readText);
  }

  /** `undefined` uses the board of the config. */
  async selectBoard(root: string, board: BoardId | undefined): Promise<void> {
    await this.#select(root, { board });
  }

  /** `undefined` lets `panio` find the port. */
  async selectPort(root: string, port: string | undefined, portKind?: string): Promise<void> {
    await this.#select(root, { port, portKind });
  }

  dispose(): void {
    this.#changed.dispose();
  }

  async #select(root: string, target: Target): Promise<void> {
    await this.#memory.update(`target:${root}`, { ...this.target(root), ...target });
    this.#changed.fire();
  }
}
