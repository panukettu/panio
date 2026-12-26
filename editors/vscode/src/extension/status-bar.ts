import path from "node:path";

import * as vscode from "vscode";

import type { Checks } from "./checks.ts";
import type { Projects } from "./projects.ts";
import type { CheckState } from "./types.ts";

/** What one item shows. */
interface Label {
  readonly text: string;
  readonly tooltip: string;
}

const COMMANDS = [
  "panio.selectBoard",
  "panio.selectPort",
  "panio.check",
  "panio.build",
  "panio.flash",
  "panio.monitor",
] as const;
const FIRST_PRIORITY = 50;

function finishedLabel({ errors, sramPct }: CheckState): Label {
  if (errors > 0) {
    const tooltip = "Errors in the project. Problems lists them; build to print all of them.";
    return { text: `$(error) ${errors}`, tooltip };
  }
  const text = sramPct === undefined ? "$(check) Check" : `$(check) SRAM ${sramPct.toFixed(1)}%`;
  return { text, tooltip: "Check the project. Shows the estimated SRAM usage." };
}

function checkLabel(state: CheckState | undefined): Label {
  switch (state?.status) {
    case "checking": {
      return { text: "$(sync~spin) Check", tooltip: "Checking the project" };
    }
    case "failed": {
      return { text: "$(warning) Check", tooltip: state.failure ?? "The check failed" };
    }
    case "done": {
      return finishedLabel(state);
    }
    default: {
      return { text: "$(check) Check", tooltip: "Check the project" };
    }
  }
}

function labels(projects: Projects, checks: Checks, root: string): readonly Label[] {
  const { board, port } = projects.target(root);
  const source = board === undefined ? "Set in panio.config." : "Used instead of panio.config.";
  return [
    {
      text: `$(circuit-board) ${projects.board(root) ?? "board"}`,
      tooltip: `Select a board. ${source}`,
    },
    {
      text: `$(plug) ${port === undefined ? "auto" : path.basename(port)}`,
      tooltip: `Select a port. ${port ?? "The only connected board is used."}`,
    },
    checkLabel(checks.state(root)),
    { text: "$(tools)", tooltip: "Build the firmware" },
    { text: "$(zap)", tooltip: "Flash the board" },
    { text: "$(terminal)", tooltip: "Open the serial monitor" },
  ];
}

export class StatusBar {
  readonly #projects: Projects;
  readonly #checks: Checks;
  readonly #items: readonly vscode.StatusBarItem[];

  constructor(projects: Projects, checks: Checks) {
    this.#projects = projects;
    this.#checks = checks;
    this.#items = COMMANDS.map((command, index) => {
      const { Left } = vscode.StatusBarAlignment;
      const item = vscode.window.createStatusBarItem(command, Left, FIRST_PRIORITY - index);
      item.command = command;
      return item;
    });
  }

  update(): void {
    const root = this.#projects.active;
    const shown = root === undefined ? [] : labels(this.#projects, this.#checks, root);
    for (const [index, item] of this.#items.entries()) {
      const label = shown[index];
      if (label === undefined) {
        item.hide();
      } else {
        item.text = label.text;
        item.tooltip = label.tooltip;
        item.show();
      }
    }
  }

  dispose(): void {
    for (const item of this.#items) {
      item.dispose();
    }
  }
}
