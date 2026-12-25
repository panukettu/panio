import { listBoards } from "#boards";

import workbench from "../ui/index.html" with { type: "text" };
import { type SimRunner, startSimProject } from "./runner.ts";
import type { BoardInfo, SimServerOptions } from "./types.ts";
import { type ServerMessage, errorMessage, parseCommand } from "./worker-protocol.ts";

export const DEFAULT_PORT = 7264;
const HOSTNAME = "127.0.0.1";
const TOPIC = "sim";

export interface SimServer {
  readonly url: string;
  readonly port: number;
  readonly runner: SimRunner;
  readonly stop: () => Promise<void>;
}

type Client = Bun.ServerWebSocket;

const BOARD_INFOS: readonly BoardInfo[] = listBoards().map((board) => {
  const { id, name, mcu, hal, cores, sramBytes, flashBytes, wireless, pins, pinAliases } = board;
  const adcPins = pins.filter(({ capabilities }) => capabilities.includes("adc"));
  return {
    id,
    name,
    mcu,
    hal,
    cores,
    sramBytes,
    flashBytes,
    wireless,
    ledPinId: pinAliases["LED"] ?? null,
    adcPinIds: adcPins.map((pin) => pin.id),
    pinAliases,
  };
});

function send(client: Client, message: ServerMessage): void {
  if (client.readyState === WebSocket.OPEN) {
    client.send(JSON.stringify(message));
  }
}

function sendError(client: Client, error: unknown): void {
  send(client, { type: "app_error", source: "command", message: errorMessage(error) });
}

/** Subscribes before the snapshot is taken, so that no event falls between the two. */
async function welcome(client: Client, runner: SimRunner): Promise<void> {
  send(client, { type: "boards", boards: BOARD_INFOS });
  client.subscribe(TOPIC);
  if (runner.appError !== undefined) {
    send(client, runner.appError);
  }
  try {
    send(client, { type: "snapshot", snapshot: await runner.snapshot() });
  } catch (error) {
    sendError(client, error);
  }
}

async function execute(client: Client, json: string, runner: SimRunner): Promise<void> {
  try {
    await runner.send(parseCommand(json));
  } catch (error) {
    sendError(client, error);
  }
}

/** Browsers let any page open a WebSocket to localhost, but they do say which page it was. */
function isForeign({ headers }: Request): boolean {
  const origin = headers.get("origin");
  return origin !== null && URL.parse(origin)?.host !== headers.get("host");
}

function upgrade(request: Request, server: Bun.Server<undefined>): Response | undefined {
  if (isForeign(request)) {
    return new Response("foreign origin", { status: 403 });
  }
  return server.upgrade(request) ? undefined : new Response("WebSocket only", { status: 426 });
}

async function snapshotResponse(runner: SimRunner): Promise<Response> {
  try {
    return Response.json(await runner.snapshot());
  } catch (error) {
    return Response.json({ error: errorMessage(error) }, { status: 503 });
  }
}

function serve(runner: SimRunner, port: number): Bun.Server<undefined> {
  return Bun.serve({
    hostname: HOSTNAME,
    port,
    routes: {
      "/": {
        GET: () =>
          new Response(workbench, { headers: { "content-type": "text/html; charset=utf-8" } }),
      },
      "/api/snapshot": { GET: async () => snapshotResponse(runner) },
      "/api/boards": { GET: () => Response.json(BOARD_INFOS) },
      "/ws": { GET: upgrade },
    },
    fetch: () => new Response("not found", { status: 404 }),
    websocket: {
      open: async (client) => welcome(client, runner),
      message: async (client, json) => execute(client, String(json), runner),
    },
  });
}

/** Runs a project behind a web workbench that shows and controls it. */
export async function startSimServer(options: SimServerOptions = {}): Promise<SimServer> {
  const runner = await startSimProject(options);
  try {
    const server = serve(runner, options.port ?? DEFAULT_PORT);
    runner.subscribe((message) => server.publish(TOPIC, JSON.stringify(message)));
    const { port = 0 } = server;
    const stop = async (): Promise<void> => {
      try {
        await server.stop(true);
      } finally {
        await runner.stop();
      }
    };
    return { url: `http://${HOSTNAME}:${port}`, port, runner, stop };
  } catch (error) {
    await runner.stop();
    throw error;
  }
}
