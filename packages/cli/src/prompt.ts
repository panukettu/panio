import { createInterface } from "node:readline/promises";

import type { PromptChoice, PromptUi } from "./types.ts";

const ESC = "\x1b";
const HIDE_CURSOR = `${ESC}[?25l`;
const SHOW_CURSOR = `${ESC}[?25h`;
const CLEAR_BELOW = `${ESC}[0J`;
const UP_KEY = `${ESC}[A`;
const DOWN_KEY = `${ESC}[B`;
const CTRL_C = "\x03";

interface MenuState<T extends string> {
  cursor: number;
  readonly selected: Set<T>;
  warning: string;
}

interface MenuRender {
  readonly lines: readonly string[];
  readonly summary: string;
}

interface MenuConfig<T extends string> {
  readonly question: string;
  readonly choices: readonly PromptChoice<T>[];
  readonly multi: boolean;
}

type KeyAction = "up" | "down" | "toggle" | "submit" | "cancel" | "ignore";
type StepOutcome = "continue" | "done" | "cancel";

const KEY_ACTIONS: Readonly<Record<string, KeyAction>> = {
  [CTRL_C]: "cancel",
  [ESC]: "cancel",
  "\r": "submit",
  "\n": "submit",
  " ": "toggle",
  [UP_KEY]: "up",
  k: "up",
  [DOWN_KEY]: "down",
  j: "down",
};

function tokenizeKeys(chunk: string): readonly string[] {
  const tokens: string[] = [];
  let index = 0;
  while (index < chunk.length) {
    const isCsi = chunk[index] === ESC && chunk[index + 1] === "[" && index + 2 < chunk.length;
    const width = isCsi ? 3 : 1;
    tokens.push(chunk.slice(index, index + width));
    index += width;
  }
  return tokens;
}

function classifyKey(token: string): KeyAction {
  return KEY_ACTIONS[token] ?? "ignore";
}

function redraw(previousLines: number, lines: readonly string[]): number {
  const rewind = previousLines > 0 ? `${ESC}[${previousLines}A\r` : "\r";
  process.stdout.write(`${rewind}${CLEAR_BELOW}${lines.join("\n")}\n`);
  return lines.length;
}

function checkbox(checked: boolean | undefined): string {
  if (checked === undefined) {
    return "";
  }
  return checked ? "[x] " : "[ ] ";
}

function formatOption<T extends string>(
  choice: PromptChoice<T>,
  active: boolean,
  checked: boolean | undefined,
): string {
  const pointer = active ? ">" : " ";
  const hint = choice.hint === undefined ? "" : ` (${choice.hint})`;
  return `  ${pointer} ${checkbox(checked)}${choice.label}${hint}`;
}

function renderMenu<T extends string>(config: MenuConfig<T>, state: MenuState<T>): MenuRender {
  const { question, choices, multi } = config;
  const items = choices.map((choice, index) =>
    formatOption(
      choice,
      index === state.cursor,
      multi ? state.selected.has(choice.value) : undefined,
    ),
  );
  if (!multi) {
    return {
      lines: [`? ${question}`, ...items],
      summary: `? ${question} ${choices[state.cursor]?.label ?? ""}`,
    };
  }
  const picked = choices.filter(({ value }) => state.selected.has(value));
  const footer = state.warning.length > 0 ? [`  ${state.warning}`] : [];
  return {
    lines: [`? ${question} (space to toggle, enter to confirm)`, ...items, ...footer],
    summary: `? ${question} ${picked.map(({ label }) => label).join(", ")}`,
  };
}

function toggleCursor<T extends string>(
  choices: readonly PromptChoice<T>[],
  state: MenuState<T>,
): void {
  const item = choices[state.cursor];
  if (item === undefined) {
    return;
  }
  if (state.selected.has(item.value)) {
    state.selected.delete(item.value);
  } else {
    state.selected.add(item.value);
  }
}

function submitMenu<T extends string>(multi: boolean, state: MenuState<T>): StepOutcome {
  if (multi && state.selected.size === 0) {
    state.warning = "Select at least one";
    return "continue";
  }
  return "done";
}

function applyAction<T extends string>(
  action: KeyAction,
  { choices, multi }: MenuConfig<T>,
  state: MenuState<T>,
): StepOutcome {
  state.warning = "";
  switch (action) {
    case "cancel": {
      return "cancel";
    }
    case "submit": {
      return submitMenu(multi, state);
    }
    case "up":
    case "down": {
      const delta = action === "up" ? -1 : 1;
      state.cursor = (state.cursor + delta + choices.length) % choices.length;
      return "continue";
    }
    case "toggle": {
      if (multi) {
        toggleCursor(choices, state);
      }
      return "continue";
    }
    default: {
      return "continue";
    }
  }
}

function enterRawMode(): void {
  process.stdout.write(HIDE_CURSOR);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
}

function exitRawMode(): void {
  process.stdin.setRawMode(false);
  process.stdin.pause();
  process.stdout.write(SHOW_CURSOR);
}

function stepChunk<T extends string>(
  chunk: string,
  config: MenuConfig<T>,
  state: MenuState<T>,
): StepOutcome {
  for (const token of tokenizeKeys(chunk)) {
    const result = applyAction(classifyKey(token), config, state);
    if (result !== "continue") {
      return result;
    }
  }
  return "continue";
}

async function driveMenu<T extends string>(
  config: MenuConfig<T>,
  state: MenuState<T>,
  initialLines: number,
): Promise<{ readonly outcome: "done" | "cancel"; readonly painted: number }> {
  let painted = initialLines;
  const outcome = await new Promise<"done" | "cancel">((resolve) => {
    const onData = (chunk: string): void => {
      const result = stepChunk(chunk, config, state);
      if (result === "continue") {
        painted = redraw(painted, renderMenu(config, state).lines);
        return;
      }
      process.stdin.off("data", onData);
      resolve(result);
    };
    process.stdin.on("data", onData);
  });
  return { outcome, painted };
}

function collectResult<T extends string>(
  { choices, multi }: MenuConfig<T>,
  state: MenuState<T>,
): readonly T[] {
  if (multi) {
    return choices.filter(({ value }) => state.selected.has(value)).map(({ value }) => value);
  }
  const active = choices[state.cursor];
  return active === undefined ? [] : [active.value];
}

async function runMenu<T extends string>(
  config: MenuConfig<T>,
  initial: readonly T[],
): Promise<readonly T[] | undefined> {
  const state: MenuState<T> = { cursor: 0, selected: new Set(initial), warning: "" };
  enterRawMode();
  const initialLines = redraw(0, renderMenu(config, state).lines);
  try {
    const { outcome, painted } = await driveMenu(config, state, initialLines);
    if (outcome === "cancel") {
      redraw(painted, [`? ${config.question} (cancelled)`]);
      return undefined;
    }
    redraw(painted, [renderMenu(config, state).summary]);
    return collectResult(config, state);
  } finally {
    exitRawMode();
  }
}

async function askText(question: string, fallback: string): Promise<string | undefined> {
  const controller = new AbortController();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on("SIGINT", () => controller.abort());
  try {
    const answer = await rl.question(`? ${question} (${fallback}) `, { signal: controller.signal });
    const trimmed = answer.trim();
    return trimmed.length > 0 ? trimmed : fallback;
  } catch {
    process.stdout.write("\n");
    return undefined;
  } finally {
    rl.close();
  }
}

export function canPrompt(json: boolean, customStdout: boolean): boolean {
  return !json && !customStdout && process.stdin.isTTY && process.stdout.isTTY;
}

export function createTerminalPrompt(): PromptUi {
  return {
    text: askText,
    select: async (question, choices) => {
      const result = await runMenu({ question, choices, multi: false }, []);
      return result?.[0];
    },
    multiSelect: async (question, choices, initial = []) =>
      runMenu({ question, choices, multi: true }, initial),
  };
}
