import type { Analysis, ProgramModel } from "../types.ts";
import { checkBlocking } from "./blocking.ts";
import { checkClocks } from "./clocks.ts";
import { checkSlowHandlers } from "./slow-handlers.ts";
import { checkWatchers } from "./watch-cycles.ts";

/** Reports code that keeps a core busy, or that compares times in a way that fails after a while. */
export function checkScheduling(analysis: Analysis, model: ProgramModel): void {
  checkClocks(analysis);
  checkBlocking(analysis, model);
  checkSlowHandlers(analysis, model);
  checkWatchers(analysis, model);
}
