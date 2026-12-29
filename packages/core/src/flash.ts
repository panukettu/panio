import { type FlashCompleteEvent, FlasherClient } from "#flasher";

import { build, findFreshArtifact } from "./build.ts";
import { discardEvent, emitFailure } from "./events.ts";
import { openProject } from "./project.ts";
import type { CoreFlashResult, CoreResult, EventSink, Firmware, FlashOptions } from "./types.ts";

interface PreparedFirmware extends Firmware {
  readonly rebuilt: boolean;
}

async function prepareFirmware(
  options: FlashOptions,
  onEvent: EventSink,
): Promise<CoreResult<PreparedFirmware>> {
  const project = await openProject(options);
  const { id } = project.board;
  const fresh = options.forceBuild === true ? undefined : await findFreshArtifact(project, options);
  if (fresh !== undefined) {
    return { ok: true, value: { board: id, artifactPath: fresh, rebuilt: false } };
  }
  const { projectRoot, search } = options;
  const result = await build({ projectRoot, board: id, ...(search && { search }) }, onEvent);
  return result.ok
    ? {
        ok: true,
        value: { board: id, artifactPath: result.firmware.artifactPath, rebuilt: true },
      }
    : result;
}

/** Without a port, the flasher takes the only connected candidate. */
export async function flashFirmware(
  client: FlasherClient,
  { board, artifactPath }: Firmware,
  port: string | undefined,
  onEvent: EventSink,
): Promise<CoreResult<FlashCompleteEvent>> {
  const result = await client.flash(
    { board, artifact: artifactPath, ...(port !== undefined && { port }) },
    (event) => onEvent({ type: "flash_progress", board, event }),
  );
  if (result.ok) {
    onEvent({ type: "flash_complete", board, event: result.value });
  } else {
    emitFailure(result, onEvent);
  }
  return result;
}

/** Flashes the project's firmware and builds it first when it is missing or out of date. */
export async function flash(
  options: FlashOptions,
  onEvent: EventSink = discardEvent,
): Promise<CoreFlashResult> {
  const prepared = await prepareFirmware(options, onEvent);
  if (!prepared.ok) {
    return prepared;
  }
  const client = new FlasherClient(options.flasherOptions);
  try {
    const flashed = await flashFirmware(client, prepared.value, options.port, onEvent);
    return flashed.ok ? { ok: true, ...prepared.value, completed: flashed.value } : flashed;
  } finally {
    await client.close();
  }
}
