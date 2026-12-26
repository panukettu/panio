import * as vscode from "vscode";

import { projectArguments } from "./arguments.ts";
import type { PanioCli } from "./cli.ts";
import type { ProblemList } from "./diagnostics.ts";
import type { Projects } from "./projects.ts";
import { SingleFlight } from "./runner.ts";
import type { CheckState, Diagnostic, ErrorEvent, Flight, PanioEvent } from "./types.ts";

const DEBOUNCE_MS = 300;
const CHECKING: CheckState = {
  status: "checking",
  errors: 0,
  sramPct: undefined,
  failure: undefined,
};

/** Errors of the project as a whole, such as an invalid config, are shown on the config. */
function toDiagnostic({ code, message }: ErrorEvent): Diagnostic {
  return { file: "", line: 1, col: 1, code, severity: "error", message };
}

/** Runs `panio check`, at most once at a time per project. */
export class Checks {
  readonly #cli: PanioCli;
  readonly #projects: Projects;
  readonly #problems: ProblemList;
  readonly #changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.#changed.event;
  readonly #flights = new SingleFlight();
  readonly #states = new Map<string, CheckState>();
  readonly #timers = new Map<string, NodeJS.Timeout>();

  constructor(cli: PanioCli, projects: Projects, problems: ProblemList) {
    this.#cli = cli;
    this.#projects = projects;
    this.#problems = problems;
  }

  state(root: string): CheckState | undefined {
    return this.#states.get(root);
  }

  schedule(root: string): void {
    clearTimeout(this.#timers.get(root));
    this.#timers.set(
      root,
      setTimeout(() => void this.run(root), DEBOUNCE_MS),
    );
  }

  /** Never rejects: a check that cannot run is a state too. */
  async run(root: string): Promise<void> {
    clearTimeout(this.#timers.get(root));
    const flight = this.#flights.start(root);
    this.#update(root, CHECKING);
    try {
      await this.#check(root, flight);
      if (flight.isCurrent()) {
        this.#update(root, { status: "done" });
      }
    } catch (error) {
      if (flight.isCurrent()) {
        const failure = error instanceof Error ? error.message : String(error);
        this.#update(root, { status: "failed", failure });
      }
    }
  }

  /** Drops everything about a project that is gone. */
  forget(root: string): void {
    clearTimeout(this.#timers.get(root));
    this.#flights.abort(root);
    this.#timers.delete(root);
    this.#states.delete(root);
    this.#problems.forget(root);
    this.#changed.fire();
  }

  /** `build` and `flash` report the same analysis as `check`. */
  observe(root: string, event: PanioEvent): void {
    if (event.type === "diagnostics") {
      this.#publish(root, event.diagnostics);
    } else if (event.type === "memory_report") {
      this.#update(root, { sramPct: event.report.sramPct });
    }
  }

  dispose(): void {
    for (const timer of this.#timers.values()) {
      clearTimeout(timer);
    }
    this.#flights.abortAll();
    this.#changed.dispose();
  }

  async #check(root: string, { signal, isCurrent }: Flight): Promise<void> {
    const args = projectArguments("check", root, this.#projects.target(root));
    let hasResult = false;
    const onEvent = (event: PanioEvent): void => {
      if (isCurrent()) {
        hasResult ||= event.type === "diagnostics" || event.type === "error";
        this.observe(root, event);
        this.#observeError(root, event);
      }
    };
    const { code, stderr } = await this.#cli.run(root, args, onEvent, signal);
    if (!hasResult) {
      throw new Error(stderr.trim() || `panio check ended with code ${code}`);
    }
  }

  #observeError(root: string, event: PanioEvent): void {
    if (event.type === "error") {
      this.#publish(root, [toDiagnostic(event)]);
    }
  }

  #publish(root: string, diagnostics: readonly Diagnostic[]): void {
    this.#problems.publish(this.#projects.files(root), diagnostics);
    const { length } = diagnostics.filter(({ severity }) => severity === "error");
    this.#update(root, { errors: length, sramPct: undefined });
  }

  /** Outside of a check, a result also replaces how the last check ended. */
  #update(root: string, change: Partial<CheckState>): void {
    const { status: before, errors = 0, sramPct } = this.#states.get(root) ?? {};
    const status = before === "checking" ? before : "done";
    this.#states.set(root, { status, errors, sramPct, failure: undefined, ...change });
    this.#changed.fire();
  }
}
