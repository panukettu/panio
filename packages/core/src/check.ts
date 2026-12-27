import { checkProject } from "#compiler";

import { discardEvent } from "./events.ts";
import { compilerOptions, emitAnalysis, openProject, writeBoardDts } from "./project.ts";
import type { CheckOptions, CoreCheckResult, EventSink } from "./types.ts";

export async function check(
  options: CheckOptions,
  onEvent: EventSink = discardEvent,
): Promise<CoreCheckResult> {
  const project = await openProject(options);
  await writeBoardDts(project.root, project.board, onEvent);
  const result = await checkProject(await compilerOptions(project, options));
  emitAnalysis(project, result, onEvent);
  const ok = result.diagnostics.every(({ severity }) => severity !== "error");
  return { ok, board: project.board.id, ...result };
}
