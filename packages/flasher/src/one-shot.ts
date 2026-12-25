import type { BoardId } from "@panio/boards";

import { FlasherClient } from "./client.ts";
import type {
  DetectedPort,
  FlashCompleteEvent,
  FlashOptions,
  FlashProgressListener,
  FlasherClientOptions,
  FlasherResult,
  MonitorOptions,
  MonitorSession,
  ResetOptions,
  SerialEventListener,
} from "./types.ts";

export async function detectPorts(
  board?: BoardId,
  clientOptions?: FlasherClientOptions,
): Promise<FlasherResult<readonly DetectedPort[]>> {
  const client = new FlasherClient(clientOptions);
  return closeAfter(client, client.detect(board));
}

export async function flashBoard(
  options: FlashOptions,
  onProgress?: FlashProgressListener,
  clientOptions?: FlasherClientOptions,
): Promise<FlasherResult<FlashCompleteEvent>> {
  const client = new FlasherClient(clientOptions);
  return closeAfter(client, client.flash(options, onProgress));
}

export async function resetBoard(
  options: ResetOptions,
  clientOptions?: FlasherClientOptions,
): Promise<FlasherResult<string>> {
  const client = new FlasherClient(clientOptions);
  return closeAfter(client, client.reset(options));
}

export function openMonitor(
  options: MonitorOptions,
  onEvent: SerialEventListener,
  clientOptions?: FlasherClientOptions,
): MonitorSession {
  const client = new FlasherClient(clientOptions);
  const session = client.monitor(options, onEvent);
  const done = closeAfter(client, session.done);
  const stop = async (): Promise<void> => {
    await session.stop();
    await done;
  };
  return { stop, done };
}

async function closeAfter<T>(client: FlasherClient, result: Promise<T>): Promise<T> {
  try {
    return await result;
  } finally {
    await client.close();
  }
}
