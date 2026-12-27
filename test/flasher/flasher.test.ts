import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { BoardId } from "#boards";
import {
  type FlashProgressEvent,
  FlasherClient,
  type FlasherClientOptions,
  type SerialDataEvent,
  type SerialStateEvent,
  detectPorts,
  flashBoard,
  openMonitor,
  resetBoard,
  resolveFlasherBinary,
} from "#flasher";

type SerialEvent = SerialStateEvent | SerialDataEvent;

const PORT = "/dev/cu.usbmodem101";
const SESSION = [
  { type: "serial_state", connected: true, port: PORT },
  { type: "serial_data", timestampMs: 1, line: "boot ✓" },
  { type: "serial_state", connected: false, port: PORT },
  { type: "serial_state", connected: true, port: PORT },
  { type: "serial_data", timestampMs: 2, line: "back" },
] as const;
const SESSION_END = [
  { type: "serial_data", timestampMs: 3, line: "unfinished" },
  { type: "serial_state", connected: false, port: PORT },
] as const;

let directory: string;
let options: FlasherClientOptions;
let client: FlasherClient;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "panio-flasher-"));
  options = {
    binaryPath: process.execPath,
    args: ["run", join(import.meta.dir, "fake-flasher.ts")],
    env: { FAKE_FLASHER_LOG: join(directory, "commands.ndjson") },
  };
  client = new FlasherClient(options);
});

afterEach(async () => {
  await client.close();
  await rm(directory, { recursive: true });
});

async function sentCommands(): Promise<unknown[]> {
  const log = await Bun.file(join(directory, "commands.ndjson")).text();
  return log
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
}

/** Collects serial events and exposes the moment a given line arrives. */
function recordSerial(awaitedLine: string) {
  const events: SerialEvent[] = [];
  let arrived = () => {};
  const seen = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const onEvent = (event: SerialEvent) => {
    events.push(event);
    if (event.type === "serial_data" && event.line === awaitedLine) {
      arrived();
    }
  };
  return { events, seen, onEvent };
}

describe("version and detect", () => {
  test("share one session and keep nullable USB fields", async () => {
    const [version, ports] = await Promise.all([client.version(), client.detect()]);

    expect(version).toEqual({ ok: true, value: "9.8.7" });
    expect(ports).toMatchObject({
      ok: true,
      value: [
        { port: PORT, kind: "serial", vid: 0x303a, pid: 0x1001, serialNumber: "AA:BB" },
        {
          port: "/Volumes/RPI-RP2",
          kind: "uf2_volume",
          vid: null,
          pid: null,
          manufacturer: null,
          product: null,
          serialNumber: null,
          boardHints: ["pico", "picow"],
        },
      ],
    });
  });

  test("detect filters by board", async () => {
    expect(await client.detect("esp32-c3")).toMatchObject({ ok: true, value: [{ port: PORT }] });
    expect(await client.detect("arduino-micro")).toEqual({ ok: true, value: [] });
  });

  test.each([
    [
      [
        "esp32-s3",
        "future-board",
        "esp32-c3",
        "xiao-esp32-s3",
        "esp32-s3-n16r8",
        "esp32-s3-supermini",
      ],
      ["esp32-s3", "esp32-c3", "xiao-esp32-s3", "esp32-s3-n16r8", "esp32-s3-supermini"],
    ],
    [["future-board"], []],
  ])("detect keeps the port and known board hints from %p", async (hints, known) => {
    const env = { ...options.env, FAKE_FLASHER_BOARD_HINTS: JSON.stringify(hints) };
    expect(await detectPorts(undefined, { ...options, env })).toMatchObject({
      ok: true,
      value: [{ port: PORT, boardHints: known }, { kind: "uf2_volume" }],
    });
  });

  test("detect rejects non-string board hints", async () => {
    const hints = ["esp32-c3", 42];
    const env = { ...options.env, FAKE_FLASHER_BOARD_HINTS: JSON.stringify(hints) };
    expect(await detectPorts("esp32-c3", { ...options, env })).toMatchObject({
      ok: false,
      code: "PROTOCOL_ERROR",
    });
  });
});

describe("flash", () => {
  test.each<[BoardId, string, number | null, number]>([
    ["esp32-c3", "espflash", 460_800, 4 << 20],
    ["esp32-s3", "espflash", 460_800, 8 << 20],
    ["esp32-s3-n16r8", "espflash", 460_800, 16 << 20],
    ["esp32-s3-supermini", "espflash", 460_800, 4 << 20],
    ["beetle-rp2350", "uf2-picoboot", null, 2 << 20],
    ["arduino-micro", "avr109", 57_600, 32_768],
    ["arduino-nano", "stk500v1", null, 32_768],
    ["pico", "uf2-picoboot", null, 2 << 20],
  ])("%s sends %s, %p baud and %i flash bytes", async (board, protocol, baud, flashBytes) => {
    const progress: FlashProgressEvent[] = [];
    const artifact = "app.bin";
    const result = await client.flash({ board, artifact }, (event) => progress.push(event));

    expect(result).toEqual({
      ok: true,
      value: { type: "flash_complete", bytes: 4096, durationMs: 1200, port: "/dev/auto" },
    });
    expect(progress.map(({ stage, percent }) => [stage, percent])).toEqual([
      ["connect", 100],
      ["write", 0],
      ["write", 100],
      ["verify", 100],
    ]);
    expect(await sentCommands()).toEqual([
      { cmd: "flash", board, protocol, artifact, port: null, baud, flashBytes, verify: true },
    ]);
  });

  test("explicit options win over board defaults", async () => {
    const overrides = { port: "/dev/ttyUSB0", baud: 57_600, verify: false } as const;
    await client.flash({ board: "arduino-nano", artifact: "app.hex", ...overrides });
    const mismatch = await client.flash({ board: "pico", artifact: "app.uf2", protocol: "updi" });

    expect(await sentCommands()).toMatchObject([overrides, { protocol: "updi" }]);
    expect(mismatch).toMatchObject({ ok: false, code: "PROTOCOL_ERROR" });
  });

  test("reported errors leave the session usable", async () => {
    const missing = { board: "pico", artifact: "app.uf2", port: "/dev/missing" } as const;
    expect(await client.flash(missing)).toEqual({
      ok: false,
      code: "PORT_NOT_FOUND",
      message: "/dev/missing does not exist",
    });
    expect(await client.flash({ board: "pico", artifact: "corrupt.bin" })).toEqual({
      ok: false,
      code: "FLASH_FAILED",
      message: "verify mismatch at 0x1000",
    });
    expect(await client.version()).toEqual({ ok: true, value: "9.8.7" });
  });

  test.each([
    ["not-json.bin", "{oops"],
    ["bad-percent.bin", '"percent" must be'],
  ])("malformed output from %s ends the session", async (artifact, detail) => {
    const result = await client.flash({ board: "pico", artifact });

    expect(result).toMatchObject({ ok: false, code: "PROTOCOL_ERROR" });
    expect(result).toHaveProperty("message", expect.stringContaining(detail));
    expect(await client.version()).toMatchObject({ ok: false, code: "PROCESS_EXITED" });
  });

  test("a crash reports exit code and stderr", async () => {
    expect(await client.flash({ board: "pico", artifact: "crash.bin" })).toEqual({
      ok: false,
      code: "PROCESS_EXITED",
      message: 'flasher exited (code 101) before finishing "flash" panicked at flash.rs',
    });
  });

  test("a throwing listener rejects and ends the session", async () => {
    const flashing = client.flash({ board: "pico", artifact: "app.uf2" }, () => {
      throw new Error("listener bug");
    });

    await expect(flashing).rejects.toThrow("listener bug");
    expect(await client.version()).toMatchObject({ ok: false, code: "PROCESS_EXITED" });
  });
});

describe("reset", () => {
  test("takes the protocol directly or from the board", async () => {
    expect(await client.reset({ board: "arduino-micro", port: PORT })).toEqual({
      ok: true,
      value: PORT,
    });
    expect(await client.reset({ protocol: "updi", port: PORT })).toEqual({ ok: true, value: PORT });
    expect(await sentCommands()).toEqual([
      { cmd: "reset", protocol: "avr109", port: PORT },
      { cmd: "reset", protocol: "updi", port: PORT },
    ]);
  });
});

describe("monitor", () => {
  test("streams across a reconnect, stops, then runs the next command", async () => {
    const { events, seen, onEvent } = recordSerial("back");
    const session = client.monitor({ port: PORT }, onEvent);
    const version = client.version();
    await seen;
    expect(events).toEqual([...SESSION]);

    await session.stop();
    expect(events).toEqual([...SESSION, ...SESSION_END]);
    expect(await session.done).toEqual({ ok: true, value: undefined });
    expect(await version).toEqual({ ok: true, value: "9.8.7" });
    expect(await sentCommands()).toEqual([
      { cmd: "monitor", port: PORT, baud: 115_200, reconnect: true },
      { cmd: "stop" },
      { cmd: "version" },
    ]);
  });

  test("without reconnect it ends on its own", async () => {
    const { events, onEvent } = recordSerial("boot ✓");
    const once = client.monitor({ port: PORT, baud: 9600, reconnect: false }, onEvent);
    const missing = client.monitor({ port: "/dev/missing", reconnect: false }, onEvent);

    expect(await once.done).toEqual({ ok: true, value: undefined });
    expect(events).toEqual(SESSION.slice(0, 3));
    expect(await missing.done).toMatchObject({ ok: false, code: "PORT_NOT_FOUND" });
  });

  test("stopping a finished or queued monitor leaves the running one alone", async () => {
    const running = recordSerial("back");
    const queued = recordSerial("back");
    const finished = client.monitor({ port: PORT, reconnect: false }, () => {});
    const active = client.monitor({ port: PORT }, running.onEvent);
    const waiting = client.monitor({ port: PORT }, queued.onEvent);
    await running.seen;

    await finished.stop();
    const waitingStopped = waiting.stop();
    await client.close();
    await waitingStopped;

    expect(await active.done).toEqual({ ok: true, value: undefined });
    expect(running.events).toEqual([...SESSION, ...SESSION_END]);
    expect(queued.events).toEqual([]);
    expect(await sentCommands()).not.toContainEqual({ cmd: "stop" });
  });
});

test("one-shot helpers run in their own process", async () => {
  const { events, seen, onEvent } = recordSerial("back");
  const session = openMonitor({ port: PORT }, onEvent, options);
  await seen;
  await session.stop();

  expect(events).toEqual([...SESSION, ...SESSION_END]);
  expect(await detectPorts("pico", options)).toMatchObject({
    ok: true,
    value: [{ kind: "uf2_volume" }],
  });
  expect(
    await flashBoard({ board: "pico", artifact: "app.uf2" }, undefined, options),
  ).toMatchObject({ ok: true, value: { bytes: 4096 } });
  expect(await resetBoard({ board: "pico", port: PORT }, options)).toEqual({
    ok: true,
    value: PORT,
  });
});

describe("resolveFlasherBinary", () => {
  const { PANIO_FLASHER_BIN, PANIO_CACHE_DIR } = process.env;

  function restoreEnv(name: string, value: string | undefined): void {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  afterEach(() => {
    restoreEnv("PANIO_FLASHER_BIN", PANIO_FLASHER_BIN);
    restoreEnv("PANIO_CACHE_DIR", PANIO_CACHE_DIR);
  });

  test("prefers the override, then PANIO_FLASHER_BIN", () => {
    process.env["PANIO_FLASHER_BIN"] = "/bin/sh";

    expect(resolveFlasherBinary(process.execPath)).toEqual({ ok: true, value: process.execPath });
    expect(resolveFlasherBinary()).toEqual({ ok: true, value: "/bin/sh" });
  });

  test("finds the binary in PANIO_CACHE_DIR", async () => {
    delete process.env["PANIO_FLASHER_BIN"];
    process.env["PANIO_CACHE_DIR"] = directory;
    const name = process.platform === "win32" ? "panio-flasher.exe" : "panio-flasher";
    const cached = join(directory, "bin", name);
    await Bun.write(cached, "#!/bin/sh\n");
    await chmod(cached, 0o755);
    /* A binary built in this repository comes first. */
    const { which } = Bun;
    const lookup = spyOn(Bun, "which").mockImplementation((file) =>
      file.includes("native/flasher") ? null : which(file),
    );
    try {
      expect(resolveFlasherBinary()).toEqual({ ok: true, value: cached });
    } finally {
      lookup.mockRestore();
    }
  });

  test("a missing explicit binary fails every command", async () => {
    const missing = join(directory, "panio-flasher");
    process.env["PANIO_FLASHER_BIN"] = missing;
    const failure = { ok: false, code: "BINARY_NOT_FOUND" } as const;

    expect(resolveFlasherBinary()).toMatchObject(failure);
    expect(await detectPorts()).toMatchObject(failure);
    expect(resolveFlasherBinary()).toHaveProperty("message", expect.stringContaining(missing));
  });
});
