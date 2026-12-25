import path from "node:path";

import { type BoardId, type BoardManifest, getBoard } from "#boards";

import { DEFAULT_ENTRY, findConfig, loadConfig } from "./config.ts";
import { discardEvent } from "./events.ts";
import { writeBoardDts } from "./project.ts";
import type { EventSink, InitFile, InitOptions, InitResult } from "./types.ts";

const DEFAULT_BOARD: BoardId = "pico";
const TSCONFIG = `{
  "extends": "@0xp/panio/tsconfig.base.json"
}
`;

interface ProjectPlan {
  readonly configFile: string;
  readonly entry: string;
  readonly board: BoardId;
}

function configSource({ id }: BoardManifest): string {
  return `import { defineConfig } from "@0xp/panio";

export default defineConfig({
  board: "${id}",
});
`;
}

function mainSource({ name }: BoardManifest): string {
  return `import { board } from "@0xp/panio/board";
import { Program, log, ms } from "@0xp/panio/std/core";
import { Led } from "@0xp/panio/std/led";

const program = new Program(board, {
  state: { ledOn: false },
  devices: { led: new Led(board.pins.LED) },
});

log("Hello from ${name}");

program.every(ms(500), () => {
  program.state.ledOn = !program.state.ledOn;
});

program.watch("ledOn", (ledOn) => {
  if (ledOn) {
    program.devices.led.on();
    log("led on");
  } else {
    program.devices.led.off();
    log("led off");
  }
});
`;
}

async function scaffold(file: string, content: string, onEvent: EventSink): Promise<InitFile> {
  const created = !(await Bun.file(file).exists());
  if (created) {
    await Bun.write(file, content);
  }
  onEvent({ type: "init_file", path: file, created });
  return { path: file, created };
}

/** A new config is not loaded: `@0xp/panio` may not be installed in the project yet. */
async function planProject(root: string, board: BoardId): Promise<ProjectPlan> {
  const configFile = await findConfig(root);
  if (configFile === undefined) {
    return { configFile: path.join(root, "panio.config.ts"), entry: DEFAULT_ENTRY, board };
  }
  const { entry, board: configured } = await loadConfig(root);
  return { configFile, entry, board: configured };
}

/** Creates the files a project needs and keeps the ones that exist. */
export async function initProject(
  options: InitOptions,
  onEvent: EventSink = discardEvent,
): Promise<InitResult> {
  const root = path.resolve(options.projectRoot);
  const plan = await planProject(root, options.board ?? DEFAULT_BOARD);
  const board = getBoard(plan.board);
  const files = [
    await scaffold(plan.configFile, configSource(board), onEvent),
    await scaffold(path.join(root, "tsconfig.json"), TSCONFIG, onEvent),
    await scaffold(path.join(root, plan.entry), mainSource(board), onEvent),
  ];
  await writeBoardDts(root, board, onEvent);
  return { board: board.id, files };
}
