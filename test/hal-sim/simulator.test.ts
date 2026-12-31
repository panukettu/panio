import { afterAll, beforeAll, describe, expect, jest, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Simulator, type SimulatorMessage } from "@0xp/panio/hal-sim";

const CONFIG = `export default { board: "picow" };\n`;

/** Runs `steps` before it starts its HTTP server. */
function serverApp(steps = ""): string {
  return `import { board } from "@0xp/panio/board";
import { Program, ms, sleep } from "@0xp/panio/std/core";
import { HttpServer } from "@0xp/panio/std/http";
import { Wifi } from "@0xp/panio/std/wifi";

const program = new Program(board, {
  devices: { wifi: new Wifi(board.wifi), server: new HttpServer(board.wifi) },
});
const { wifi, server } = program.devices;
program.spawn(async () => {
  await wifi.startAp("panio-setup", "password");
  ${steps}
  await server.start();
});
`;
}

let workDir: string;

beforeAll(async () => {
  workDir = await realpath(await mkdtemp(path.join(tmpdir(), "panio-simulator-")));
});

afterAll(async () => {
  await rm(workDir, { recursive: true });
});

async function createProject(app: string): Promise<string> {
  const projectRoot = await mkdtemp(path.join(workDir, "project-"));
  await Bun.write(path.join(projectRoot, "panio.config.ts"), CONFIG);
  await Bun.write(path.join(projectRoot, "src/web/public/index.html"), "home");
  await Bun.write(path.join(projectRoot, "src/main.ts"), app);
  return projectRoot;
}

async function readHome(url: string): Promise<string> {
  return (await fetch(url)).text();
}

test("leaving the scope stops the app and frees its port, also after stop()", async () => {
  const projectRoot = await createProject(serverApp());
  let left: { readonly sim: Simulator; readonly url: string };
  {
    await using sim = await Simulator.start({ projectRoot });
    left = { sim, url: await sim.serverUrl() };
    expect(await readHome(left.url)).toBe("home");
  }
  await expect(left.sim.snapshot()).rejects.toThrow("not running");
  await expect(fetch(left.url)).rejects.toThrow();
  {
    await using sim = await Simulator.start({ projectRoot });
    await Promise.all([sim.stop(), sim.stop()]);
  }
});

test("edits restart the app only with `watch`", async () => {
  const projectRoot = await createProject(serverApp());
  const seen = { ignoring: [] as string[], watching: [] as string[] };
  const record = (types: string[]) => (message: SimulatorMessage) => void types.push(message.type);
  await using _ignoring = await Simulator.start({
    projectRoot,
    onMessage: record(seen.ignoring),
  });
  await using _watching = await Simulator.start({
    projectRoot,
    watch: true,
    onMessage: record(seen.watching),
  });
  await Promise.all([_ignoring.serverUrl(), _watching.serverUrl()]);
  await Bun.sleep(20);
  await Bun.write(path.join(projectRoot, "src/main.ts"), `${serverApp()}// edited`);
  while (!seen.watching.includes("reloaded")) await Bun.sleep(5);
  expect(seen.ignoring).not.toContain("reloaded");
});

describe("serverUrl", () => {
  test("waits for a server that starts late, also across a reload", async () => {
    const projectRoot = await createProject(serverApp("await sleep(ms(100));"));
    await using sim = await Simulator.start({ projectRoot });
    const early = sim.serverUrl();
    await sim.reload();
    const url = await early;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    expect(await readHome(url)).toBe("home");

    const reload = sim.reload();
    expect(await readHome(await sim.serverUrl())).toBe("home");
    await reload;
  });

  test("waits for the steps of a stepped clock", async () => {
    const projectRoot = await createProject(serverApp("await sleep(ms(1000));"));
    await using sim = await Simulator.start({ projectRoot, clock: "stepped" });
    const url = sim.serverUrl();
    await sim.send({ type: "step", ms: 1000 });
    expect(await readHome(await url)).toBe("home");
  });

  test.each([
    ["fails to load", `throw new Error("no luck");\n${serverApp()}`, "no luck"],
    ["fails later", serverApp(`await sleep(ms(50)); throw new Error("too bad");`), "too bad"],
    ["exits", serverApp("await sleep(ms(50)); process.exit(3);"), "exited with code 3"],
  ])("rejects when the app %s", async (_, app, reason) => {
    await using sim = await Simulator.start({ projectRoot: await createProject(app) });
    await expect(sim.serverUrl()).rejects.toThrow(reason);
  });

  test("rejects when the app fails before its server is up", async () => {
    const app = `${serverApp("await sleep(ms(60));")}setTimeout(() => { throw new Error("too soon"); }, 5);`;
    await using sim = await Simulator.start({ projectRoot: await createProject(app) });
    await Bun.sleep(200);
    await expect(sim.serverUrl()).rejects.toThrow("too soon");
  });

  test("counts a reload towards the time to wait", async () => {
    const app = `await Bun.sleep(300);\n${serverApp("await sleep(ms(60_000));")}`;
    await using sim = await Simulator.start({ projectRoot: await createProject(app) });
    const reload = sim.reload();
    const startedAtMs = performance.now();
    await expect(sim.serverUrl()).rejects.toThrow("within 4 s");
    expect(performance.now() - startedAtMs).toBeLessThan(4200);
    await reload;
  });

  test("rejects once an app has exited whose server was up", async () => {
    const app = `${serverApp()}setTimeout(() => process.exit(3), 50);`;
    await using sim = await Simulator.start({ projectRoot: await createProject(app) });
    await sim.serverUrl();
    while (sim.appError === undefined) await Bun.sleep(5);
    await expect(sim.serverUrl()).rejects.toThrow("exited with code 3");
  });

  test("rejects while and after the simulator is stopped", async () => {
    const projectRoot = await createProject(serverApp("await sleep(ms(60_000));"));
    await using sim = await Simulator.start({ projectRoot });
    const waiting = expect(sim.serverUrl()).rejects.toThrow("the simulation was stopped");
    await sim.stop();
    await waiting;
    await expect(sim.serverUrl()).rejects.toThrow("the simulation was stopped");
  });

  test.each([
    ["realtime", /^the app has not started an HTTP server within 4 s$/u],
    ["stepped", /within 4 s\. With `clock: "stepped"`, time only moves when you send `step`$/u],
  ] as const)("gives up on an app without a server: %s", async (clock, message) => {
    const projectRoot = await createProject(serverApp("await sleep(ms(60_000));"));
    await using sim = await Simulator.start({ projectRoot, clock });
    jest.useFakeTimers();
    const waiting = expect(sim.serverUrl()).rejects.toThrow(message);
    await new Promise((resolve) => void setImmediate(resolve));
    jest.advanceTimersByTime(4000);
    jest.useRealTimers();
    await waiting;
  });
});

test("async `watch` and `when` follow a sensor, and report a run that fails", async () => {
  const app = `import { board } from "@0xp/panio/board";
import { Program, log, ms, now } from "@0xp/panio/std/core";
import { Analog } from "@0xp/panio/std/analog";

const program = new Program(board, { devices: { pot: new Analog(board.pins.GP26) } });
const { pot } = program.devices;
program.watch(async () => await pot.read(), (value, prev) => log(\`\${prev} -> \${value} @\${now()}\`));
program.when(
  async () => {
    if (now() === 200) throw new Error("sensor is gone");
    return (await pot.readRatio()) > 0.8;
  },
  () => log(\`high @\${now()}\`),
  { interval: ms(20) },
);
`;
  await using sim = await Simulator.start({
    projectRoot: await createProject(app),
    clock: "stepped",
  });
  await sim.send({ type: "step", ms: 50 });
  await sim.send({ type: "setAdc", pin: "GP26", value: 60_000 });
  await sim.send({ type: "step", ms: 60 });
  const { logs } = await sim.snapshot();
  expect(logs.map(({ message }) => message)).toEqual(["high @60", "0 -> 60000 @100"]);
  await sim.send({ type: "step", ms: 100 });
  await expect(sim.snapshot()).rejects.toThrow("sensor is gone");
});
