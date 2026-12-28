import path from "node:path";

import {
  type BoardId,
  ConfigError,
  type InitOptions,
  TEMPLATES,
  type TemplateId,
  describeBoard,
  initProject,
  listProjectBoards,
  loadConfig,
  supportsTemplate,
} from "@0xp/panio";

import { canPrompt, createTerminalPrompt } from "./prompt.ts";
import type { CommandContext, CommandFlags, ExitCodes, PromptChoice, PromptUi } from "./types.ts";

const DEFAULT_PROJECT_NAME = "my-panio-app";
const DEFAULT_BOARD: BoardId = "pico";
const CONFIG_FILES = ["panio.config.ts", "panio.config.json"] as const;

interface TargetPlan {
  readonly projectRoot: string;
  readonly name?: string;
}

interface BoardSelection {
  readonly board?: BoardId;
  readonly targets?: readonly BoardId[];
}

async function fileExists(file: string): Promise<boolean> {
  return Bun.file(file).exists();
}

async function hasConfig(root: string): Promise<boolean> {
  const checks = await Promise.all(
    CONFIG_FILES.map(async (file) => fileExists(path.join(root, file))),
  );
  return checks.some(Boolean);
}

function boardChoices(template: TemplateId | undefined): readonly PromptChoice<BoardId>[] {
  return listProjectBoards()
    .filter((board) => template === undefined || supportsTemplate(template, board))
    .map(({ id, name }) => ({ value: id, label: id, hint: name }));
}

function templateChoices(board: BoardId): readonly PromptChoice<TemplateId>[] {
  const manifest = describeBoard(board);
  return TEMPLATES.filter(({ id }) => supportsTemplate(id, manifest)).map(({ id, label }) => ({
    value: id,
    label,
  }));
}

function resolveNamedTarget(baseDir: string, rawName: string, keepDir: boolean): TargetPlan {
  const name = rawName.trim();
  if (keepDir || name === ".") {
    return {
      projectRoot: baseDir,
      name: name === "." ? path.basename(baseDir) : name,
    };
  }
  const projectRoot = path.resolve(baseDir, name);
  return { projectRoot, name: path.basename(projectRoot) };
}

async function resolveTarget(
  context: CommandContext,
  prompt: PromptUi | undefined,
): Promise<TargetPlan | undefined> {
  const { cwd, flags } = context;
  const baseDir = path.resolve(cwd, flags.dir ?? ".");
  if (flags.name !== undefined) {
    return resolveNamedTarget(baseDir, flags.name, false);
  }
  if (await fileExists(path.join(baseDir, "package.json"))) {
    return { projectRoot: baseDir };
  }
  if (prompt === undefined) {
    return { projectRoot: baseDir, name: path.basename(baseDir) };
  }
  const inPlace = flags.dir !== undefined || (await hasConfig(baseDir));
  const fallback = inPlace ? path.basename(baseDir) : DEFAULT_PROJECT_NAME;
  const answer = await prompt.text("Project name?", fallback);
  return answer === undefined ? undefined : resolveNamedTarget(baseDir, answer, inPlace);
}

function toBoardSelection(boards: readonly BoardId[]): BoardSelection {
  const [board = DEFAULT_BOARD] = boards;
  return {
    board,
    ...(boards.length > 1 && { targets: boards }),
  };
}

async function resolveBoards(
  { boards, template }: CommandFlags,
  prompt: PromptUi | undefined,
): Promise<BoardSelection | undefined> {
  if (boards !== undefined && boards.length > 0) {
    return toBoardSelection(boards);
  }
  if (prompt === undefined) {
    return {};
  }
  const choices = boardChoices(template);
  const initial = choices.find(({ value }) => value === DEFAULT_BOARD) ?? choices[0];
  const selected = await prompt.multiSelect("Boards?", choices, initial ? [initial.value] : []);
  return selected === undefined ? undefined : toBoardSelection(selected);
}

async function configuredProject(projectRoot: string) {
  try {
    return await loadConfig(projectRoot);
  } catch (error) {
    const cause = error instanceof ConfigError ? error.cause : undefined;
    if (cause instanceof ResolveMessage && cause.specifier === "@0xp/panio") {
      // initProject can install the missing dependency before retrying the config.
      return undefined;
    }
    throw error;
  }
}

async function resolveTemplate(
  projectRoot: string,
  { board }: BoardSelection,
  given: TemplateId | undefined,
  prompt: PromptUi | undefined,
): Promise<TemplateId | undefined | null> {
  if (given !== undefined || prompt === undefined) {
    return given;
  }
  const project =
    board === undefined ? await configuredProject(projectRoot) : { board, entry: "src/main.ts" };
  if (project === undefined || (await fileExists(path.join(projectRoot, project.entry)))) {
    return undefined;
  }
  const selected = await prompt.select("Template?", templateChoices(project.board));
  return selected ?? null;
}

function resolvePrompt({ runtime, json }: CommandContext): PromptUi | undefined {
  if (runtime.prompt !== undefined) {
    return runtime.prompt;
  }
  return canPrompt(json, runtime.stdout !== undefined) ? createTerminalPrompt() : undefined;
}

function buildInitOptions(
  target: TargetPlan,
  boards: BoardSelection,
  template: TemplateId | undefined,
  { runtime }: CommandContext,
): InitOptions {
  return {
    projectRoot: target.projectRoot,
    ...(target.name !== undefined && { name: target.name }),
    ...boards,
    ...(template !== undefined && { template }),
    ...(runtime.installPackages !== undefined && { installPackages: runtime.installPackages }),
  };
}

async function gatherInitOptions(context: CommandContext): Promise<InitOptions | undefined> {
  const prompt = resolvePrompt(context);
  const target = await resolveTarget(context, prompt);
  if (target === undefined) {
    return undefined;
  }
  const boards = (await hasConfig(target.projectRoot))
    ? {}
    : await resolveBoards(context.flags, prompt);
  if (boards === undefined) {
    return undefined;
  }
  const template = await resolveTemplate(
    target.projectRoot,
    boards,
    context.flags.template,
    prompt,
  );
  return template === null ? undefined : buildInitOptions(target, boards, template, context);
}

export async function runInitCommand(
  context: CommandContext,
  exitCodes: ExitCodes,
): Promise<number> {
  const initOptions = await gatherInitOptions(context);
  if (initOptions === undefined) {
    return exitCodes.interrupted;
  }
  const onEvent = context.createSink(initOptions.projectRoot);
  try {
    await initProject(initOptions, onEvent);
    return exitCodes.ok;
  } catch (error) {
    if (error instanceof ConfigError || !(error instanceof Error)) {
      throw error;
    }
    onEvent({ type: "error", code: "INSTALL_FAILED", message: error.message });
    return exitCodes.failure;
  }
}
