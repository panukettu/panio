import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";

import * as vscode from "vscode";

import { readLines } from "./runner.ts";
import type { Launch, TerminalKind } from "./types.ts";

/** Called with the lines of stdout. */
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
    this.#written.dispose();
  }

  async #run(): Promise<void> {
    const { command, args, cwd, env } = this.#launch;
    try {
      const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      this.#child = child;
      const [exit] = await Promise.all([
        once(child, "close"),
        this.#print(child.stdout, this.#onLine),
        this.#print(child.stderr),
      ]);
      this.#write(`\n[ended with code ${String(exit[0])}]`);
    } catch (error) {
      this.#write(`error: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.#written.dispose();
    }
  }

  async #print(stream: Readable, onLine?: LineListener): Promise<void> {
    for await (const line of readLines(stream)) {
      this.#write(line);
      onLine?.(line);
    }
  }

  #write(text: string): void {
    this.#written.fire(`${text.replaceAll("\n", "\r\n")}\r\n`);
  }
}

/** Holds one terminal at a time. Its users take turns, also when several ask for it at once. */
class TerminalSlot {
  #open: OpenTerminal | undefined;
  #turn: Promise<unknown> = Promise.resolve();

  /** Ends the open terminal, then runs `action` before anything else can use the slot. */
  async use<T>(action: () => Promise<T>): Promise<T> {
    const result = this.#runAfter(this.#turn, action);
    this.#turn = Promise.allSettled([result]);
    return result;
  }

  async open(kind: TerminalKind, launch: Launch, onLine: LineListener): Promise<void> {
    await this.use(async () => {
      const process = new TerminalProcess(launch, onLine);
      const terminal = vscode.window.createTerminal({ name: NAMES[kind], pty: process });
      this.#open = { terminal, process };
      terminal.show();
    });
  }

  async stop(): Promise<void> {
    await this.use(async () => undefined);
  }

  async #runAfter<T>(turn: Promise<unknown>, action: () => Promise<T>): Promise<T> {
    await turn;
    await this.#open?.process.stop();
    this.#open?.terminal.dispose();
    this.#open = undefined;
    return action();
  }
}

/** The monitor, a dev session and a flash all need the serial port of the board. */
export class Terminals {
  readonly #serial = new TerminalSlot();
  readonly #simulator = new TerminalSlot();

  async start(
    kind: TerminalKind,
    launch: Launch,
    onLine: LineListener = () => undefined,
  ): Promise<void> {
    const slot = kind === "simulator" ? this.#simulator : this.#serial;
    await slot.open(kind, launch, onLine);
  }

  /** Runs `action` while no terminal holds the serial port. */
  async withSerial<T>(action: () => Promise<T>): Promise<T> {
    return this.#serial.use(action);
  }

  async stopAll(): Promise<void> {
    await Promise.all([this.#serial.stop(), this.#simulator.stop()]);
  }
}
