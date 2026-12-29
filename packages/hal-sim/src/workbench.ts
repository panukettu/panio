import { listBoards } from "#boards";

import page from "../ui/index.html" with { type: "text" };
import { Simulator } from "./simulator.ts";
import type { BoardInfo, WorkbenchOptions } from "./types.ts";
import { type ServerMessage, errorMessage, parseCommand } from "./worker-protocol.ts";

export const DEFAULT_PORT = 7264;
/** TypeScript before 7.1 ignores `type: "text"` and takes the page for a bundle of Bun. */
const PAGE: unknown = page;
const HOSTNAME = "127.0.0.1";
const TOPIC = "sim";

export interface Workbench {
  readonly url: string;
  readonly port: number;
  readonly sim: Simulator;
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
async function welcome(client: Client, sim: Simulator): Promise<void> {
  send(client, { type: "boards", boards: BOARD_INFOS });
  client.subscribe(TOPIC);
  for (const error of sim.errors) {
    send(client, error);
  }
  try {
    send(client, { type: "snapshot", snapshot: await sim.snapshot() });
  } catch (error) {
    sendError(client, error);
  }
}

async function execute(client: Client, json: string, sim: Simulator): Promise<void> {
  try {
    await sim.send(parseCommand(json));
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

async function snapshotResponse(sim: Simulator): Promise<Response> {
  try {
    return Response.json(await sim.snapshot());
  } catch (error) {
    return Response.json({ error: errorMessage(error) }, { status: 503 });
  }
}

function serve(sim: Simulator, port: number): Bun.Server<undefined> {
  return Bun.serve({
    hostname: HOSTNAME,
    port,
    routes: {
      "/": {
        GET: () =>
          new Response(String(PAGE), { headers: { "content-type": "text/html; charset=utf-8" } }),
      },
      "/api/snapshot": { GET: async () => snapshotResponse(sim) },
      "/api/boards": { GET: () => Response.json(BOARD_INFOS) },
      "/ws": { GET: upgrade },
    },
    fetch: () => new Response("not found", { status: 404 }),
    websocket: {
      open: async (client) => welcome(client, sim),
      message: async (client, json) => execute(client, String(json), sim),
    },
  });
}

/** Runs a project behind a web workbench that shows and controls it. */
export async function startWorkbench(options: WorkbenchOptions = {}): Promise<Workbench> {
  const sim = await Simulator.start(options);
  try {
    const server = serve(sim, options.port ?? DEFAULT_PORT);
    sim.subscribe((message) => server.publish(TOPIC, JSON.stringify(message)));
    const { port = 0 } = server;
    const stop = async (): Promise<void> => {
      try {
        await server.stop(true);
      } finally {
        await sim.stop();
      }
    };
    return { url: `http://${HOSTNAME}:${port}`, port, sim, stop };
  } catch (error) {
    await sim.stop();
    throw error;
  }
}
