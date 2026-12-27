/** Scriptable `panio-flasher --ndjson` double. Ports and artifacts select the scenario. */
import { appendFileSync } from "node:fs";

import { type BoardId, type FlashProtocol, getBoard, isBoardId } from "#boards";

interface Command {
  readonly cmd: string;
  readonly board?: BoardId | null;
  readonly protocol?: FlashProtocol;
  readonly artifact?: string;
  readonly port?: string | null;
  readonly baud?: number | null;
  readonly flashBytes?: number | null;
  readonly verify?: boolean;
  readonly reconnect?: boolean;
}

const FIELDS: Record<string, { required: string[]; optional: string[] }> = {
  detect: { required: [], optional: ["board"] },
  flash: {
    required: ["board", "protocol", "artifact"],
    optional: ["port", "baud", "flashBytes", "verify"],
  },
  monitor: { required: ["port"], optional: ["baud", "reconnect"] },
  reset: { required: ["protocol", "port"], optional: [] },
  version: { required: [], optional: [] },
};

const hintOverride = process.env["FAKE_FLASHER_BOARD_HINTS"];
const serialHints: unknown[] = hintOverride
  ? JSON.parse(hintOverride)
  : ["esp32-s3", "esp32-c3", "esp32-c6", "esp32-c5"];
const PORTS = [
  {
    port: "/dev/cu.usbmodem101",
    kind: "serial",
    vid: 0x303a,
    pid: 0x1001,
    manufacturer: "Espressif",
    product: "USB JTAG/serial debug unit",
    serialNumber: "AA:BB",
    boardHints: serialHints,
  },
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
];

if (process.env["FAKE_FLASHER_EXTRA_PORT"]) {
  PORTS.push({ ...PORTS[0]!, port: process.env["FAKE_FLASHER_EXTRA_PORT"] });
}

const queued: Command[] = [];
let monitored: string | undefined;

function emit(event: object): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function succeed(): void {
  emit({ type: "done", ok: true });
}

function fail(code: string, message: string): void {
  emit({ type: "error", code, message });
  emit({ type: "done", ok: false });
}

function isValid(command: Command): boolean {
  const fields = FIELDS[command.cmd];
  const names = Object.keys(command).filter((name) => name !== "cmd");
  return (
    fields !== undefined &&
    fields.required.every((name) => names.includes(name)) &&
    names.every((name) => fields.required.includes(name) || fields.optional.includes(name))
  );
}

function progress(stage: string, percent: number): void {
  emit({ type: "progress", stage, percent, message: `${stage} ${percent}` });
}

function flash({ board, protocol, artifact, port }: Command): void {
  if (!board || !isBoardId(board) || getBoard(board).flashProtocol !== protocol) {
    return fail("PROTOCOL_ERROR", `${board} does not use ${protocol}`);
  }
  if (port === "/dev/missing") {
    return fail("PORT_NOT_FOUND", "/dev/missing does not exist");
  }
  progress("connect", 100);
  progress("write", 0);
  switch (artifact) {
    case "crash.bin":
      process.stderr.write("panicked at flash.rs\n");
      return process.exit(101);
    case "not-json.bin":
      process.stdout.write("{oops\n");
      return succeed();
    case "bad-percent.bin":
      progress("write", 101);
      return succeed();
    case "corrupt.bin":
      return fail("FLASH_FAILED", "verify mismatch at 0x1000");
    default:
      progress("write", 100);
      progress("verify", 100);
      emit({ type: "flash_complete", bytes: 4096, durationMs: 1200, port: port ?? "/dev/auto" });
      return succeed();
  }
}

function monitor({ port, reconnect = true }: Command): void {
  if (port === "/dev/missing" && !reconnect) {
    return fail("PORT_NOT_FOUND", "/dev/missing does not exist");
  }
  emit({ type: "serial_state", connected: true, port });
  emit({ type: "serial_data", timestampMs: 1, line: "boot ✓" });
  if (!reconnect) {
    emit({ type: "serial_state", connected: false, port });
    return succeed();
  }
  emit({ type: "serial_state", connected: false, port });
  emit({ type: "serial_state", connected: true, port });
  emit({ type: "serial_data", timestampMs: 2, line: "back" });
  monitored = port ?? undefined;
}

function endMonitor(): void {
  if (monitored === undefined) {
    return;
  }
  emit({ type: "serial_data", timestampMs: 3, line: "unfinished" });
  emit({ type: "serial_state", connected: false, port: monitored });
  monitored = undefined;
  succeed();
}

function execute(command: Command): void {
  if (!isValid(command)) {
    return fail("PROTOCOL_ERROR", `rejected ${JSON.stringify(command)}`);
  }
  switch (command.cmd) {
    case "detect": {
      const { board } = command;
      emit({
        type: "ports",
        ports: PORTS.filter(({ boardHints }) => !board || boardHints.includes(board)),
      });
      return succeed();
    }
    case "flash":
      return flash(command);
    case "monitor":
      return monitor(command);
    case "reset":
      emit({ type: "reset_complete", port: command.port });
      return succeed();
    default:
      emit({ type: "version", version: "9.8.7" });
      return succeed();
  }
}

if (process.argv.at(-1) !== "--ndjson") {
  process.exit(2);
}
for await (const line of console) {
  if (line.trim() === "") {
    continue;
  }
  if (process.env["FAKE_FLASHER_LOG"]) {
    appendFileSync(process.env["FAKE_FLASHER_LOG"], `${line}\n`);
  }
  const command: Command = JSON.parse(line);
  if (command.cmd === "stop") {
    endMonitor();
  } else {
    queued.push(command);
  }
  while (monitored === undefined && queued.length > 0) {
    execute(queued.shift()!);
  }
}
endMonitor();
