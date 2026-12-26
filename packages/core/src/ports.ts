import type { BoardId } from "#boards";
import {
  type DetectedPort,
  type FlasherClientOptions,
  type FlasherResult,
  detectPorts,
} from "#flasher";

/** Without a board, lists every port. */
export async function listPorts(
  board?: BoardId,
  options?: FlasherClientOptions,
): Promise<FlasherResult<readonly DetectedPort[]>> {
  return detectPorts(board, options);
}
