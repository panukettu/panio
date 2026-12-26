import path from "node:path";

import * as vscode from "vscode";

import { childEnvironment, currentHost, resolveBinary } from "./binary.ts";
import { decodeBoard, decodeEvent } from "./protocol.ts";
import { runProcess } from "./runner.ts";
import type { BinaryName, BoardSummary, EventSink, Launch, ProcessExit } from "./types.ts";

const SETTINGS: Readonly<Record<BinaryName, string>> = {
  panio: "binaryPath",
  "panio-sim": "simBinaryPath",
};

/** `root` and the folders around it, up to the workspace folder. */
function searchDirectories(root: string, folder: string): readonly string[] {
  const parent = path.dirname(root);
  return root === folder || parent === root ? [root] : [root, ...searchDirectories(parent, folder)];
}

/** Finds and starts `panio` for a project. */
export class PanioCli {
  readonly #host = currentHost();

  /** Throws `BinaryNotFoundError`. */
  launch(name: BinaryName, root: string, args: readonly string[]): Launch {
    const uri = vscode.Uri.file(root);
    const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath ?? root;
    const configured = vscode.workspace.getConfiguration("panio", uri).get(SETTINGS[name], "");
    const setting = configured === "" ? "" : path.resolve(folder, configured);
    const directories = searchDirectories(root, folder);
    const invocation = resolveBinary({ name, setting, directories }, this.#host);
    return {
      command: invocation.command,
      args: [...invocation.args, ...args],
      cwd: root,
      env: childEnvironment(this.#host),
    };
  }

  async run(
    root: string,
    args: readonly string[],
    onRecord: EventSink,
    signal?: AbortSignal,
  ): Promise<ProcessExit> {
    const launch = this.launch("panio", root, [...args, "--json"]);
    return runProcess({ ...launch, decode: decodeEvent, onRecord, signal });
  }

  /** Throws when the installed `panio` does not list any. */
  async boards(root: string): Promise<readonly BoardSummary[]> {
    const boards: BoardSummary[] = [];
    const launch = this.launch("panio", root, ["boards", "--json"]);
    const { code, stderr } = await runProcess({
      ...launch,
      decode: decodeBoard,
      onRecord: (board) => {
        boards.push(board);
      },
    });
    if (code !== 0 || boards.length === 0) {
      throw new Error(stderr.trim() || `panio boards ended with code ${code}`);
    }
    return boards;
  }

  /** Talks to `panio-flasher` directly. */
  async flasher(command: string, request: object, onRecord: EventSink): Promise<ProcessExit> {
    return runProcess({
      command,
      args: ["--ndjson"],
      cwd: path.dirname(command),
      env: childEnvironment(this.#host),
      decode: decodeEvent,
      onRecord,
      input: `${JSON.stringify(request)}\n`,
    });
  }
}
