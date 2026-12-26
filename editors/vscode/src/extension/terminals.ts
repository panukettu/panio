import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";

import * as vscode from "vscode";

import { readLines } from "./runner.ts";
import type { Launch, TerminalKind } from "./types.ts";

type LineListener = (line: string) => void;

interface OpenTerminal {
  readonly terminal: vscode.Terminal;
  readonly process: TerminalProcess;
}

const NAMES: Readonly<Record<TerminalKind, string>> = {
  monitor: "Panio Monitor",
  dev: "Panio Dev",
  simulator: "Panio Simulator",
};
/** These hold the serial port of the board. */
const SERIAL_KINDS = ["monitor", "dev"] as const;
const ALL_KINDS = [...SERIAL_KINDS, "simulator"] as const;
const CTRL_C = "\u0003";

/** A terminal around a child process, so that stopping it can wait until the port is released. */
class TerminalProcess implements vscode.Pseudoterminal {
  readonly #launch: Launch;
  readonly #onLine: LineListener;
  readonly #written = new vscode.EventEmitter<string>();
  readonly onDidWrite = this.#written.event;
  #child: ChildProcess | undefined;
  #ended: Promise<void> | undefined;
  #isStopped = false;

  constructor(launch: Launch, onLine: LineListener) {
    this.#launch = launch;
    this.#onLine = onLine;
  }

  /** VS Code opens a terminal once it is visible, which can be after `stop`. */
  open(): void {
    if (!this.#isStopped) {
      this.#ended = this.#run();
    }
  }

  close(): void {
    void this.stop();
  }

  handleInput(data: string): void {
    if (data === CTRL_C) {
      this.close();
    }
  }

  /** Resolves once the process has ended; a running flash is finished first. */
  async stop(): Promise<void> {
    this.#isStopped = true;
    this.#child?.kill();
    await this.#ended;
  }

  async #run(): Promise<void> {
    const { command, args, cwd, env } = this.#launch;
    try {
      const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      this.#child = child;
      const [exit] = await Promise.all([
        once(child, "close"),
        this.#print(child.stdout),
        this.#print(child.stderr),
      ]);
      this.#write(`\n[ended with code ${String(exit[0])}]`);
    } catch (error) {
      this.#write(`error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async #print(stream: Readable): Promise<void> {
    for await (const line of readLines(stream)) {
      this.#write(line);
      this.#onLine(line);
    }
  }

  #write(text: string): void {
    this.#written.fire(`${text.replaceAll("\n", "\r\n")}\r\n`);
  }
}

/** One terminal per kind; the serial kinds replace each other. */
export class Terminals {
  readonly #open = new Map<TerminalKind, OpenTerminal>();

  async start(
    kind: TerminalKind,
    launch: Launch,
    onLine: LineListener = () => undefined,
  ): Promise<void> {
    await (kind === "simulator" ? this.#stop([kind]) : this.stopSerial());
    const process = new TerminalProcess(launch, onLine);
    const terminal = vscode.window.createTerminal({ name: NAMES[kind], pty: process });
    this.#open.set(kind, { terminal, process });
    terminal.show();
  }

  async stopSerial(): Promise<void> {
    await this.#stop(SERIAL_KINDS);
  }

  async stopAll(): Promise<void> {
    await this.#stop(ALL_KINDS);
  }

  async #stop(kinds: readonly TerminalKind[]): Promise<void> {
    const open = kinds.flatMap((kind) => this.#open.get(kind) ?? []);
    for (const kind of kinds) {
      this.#open.delete(kind);
    }
    await Promise.all(open.map(async ({ process }) => process.stop()));
    for (const { terminal } of open) {
      terminal.dispose();
    }
  }
}
