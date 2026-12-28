import { expect, test } from "bun:test";

import { type Hal, type HalError, type PulseHal, type Result, createPin } from "@0xp/panio/hal";
import { VirtualPulse, createSimBoard } from "@0xp/panio/hal-sim";
import { Canvas, type PixelFormat } from "@0xp/panio/std/gfx";
import { decodeJpegToCanvas } from "@0xp/panio/std/jpeg";
import { DHT11, DS18B20, DShot, IrNec, Ook433 } from "@0xp/panio/std/pulse";

import { type HarnessedApp, execute } from "./c11.ts";
import {
  BYTES,
  CAMERA_PINS,
  JPEG,
  type Rejection,
  S3,
  expectRejection,
  program,
  testFirmwares,
} from "./track-b.ts";

type Runnable = Omit<HarnessedApp, "harness">;

async function run(app: Runnable): Promise<readonly string[]> {
  const stdout = await execute({ ...app, harness: "test/compiler/track-b-part2.c" });
  return stdout.split("\n");
}

const HIGH = 0x80_00;

const HEAPS = [
  ["without a heap", {}],
  ["with a heap", { heapBytes: 4096 }],
] as const;

/* ---- Protocols: the C sends the same pulses as the simulator and reads the same out of them ---- */

const PROTOCOLS = { DShot, IrNec, DHT11, DS18B20, Ook433 };
type Protocol = InstanceType<(typeof PROTOCOLS)[keyof typeof PROTOCOLS]>;
type Value = number | Readonly<Record<string, unknown>> | undefined;
type Words = readonly number[];

interface Exchange {
  readonly kind: keyof typeof PROTOCOLS;
  readonly option?: string | Readonly<Record<string, number>>;
  readonly call: string;
  readonly args?: readonly (number | boolean)[];
  /** The value is a record with these fields. */
  readonly fields?: readonly string[];
  readonly hasValue?: boolean;
  /** What the line answers to the calls that listen; an empty answer is a quiet line. */
  readonly answers?: readonly Words[];
}

/** A line that begins low, with runs of so many bits. */
function gcr(runs: Words, rateHz: number): Words {
  return runs.map((bits, i) => ((i % 2) * HIGH) | Math.round((bits * 8_000_000) / rateHz));
}

function nec(data: number): Words {
  const bits = Array.from({ length: 32 }, (_, i) => ((data >>> i) & 1) === 1);
  return [9000, HIGH | 4500, ...bits.flatMap((one) => [562, HIGH | (one ? 1687 : 562)]), 562];
}

function dht(bytes: Words): Words {
  const bits = bytes.flatMap((byte) => [7, 6, 5, 4, 3, 2, 1, 0].map((i) => (byte >> i) & 1));
  return [HIGH | 25, 83, HIGH | 87, ...bits.flatMap((bit) => [54, HIGH | (bit ? 71 : 24)]), 50];
}

function ook(bits: string): Words {
  const pulses = [...bits].flatMap((bit) =>
    bit === "1" ? [HIGH | 1000, 380] : [HIGH | 380, 1000],
  );
  return [...pulses, HIGH | 350];
}

const PRESENT = [HIGH | 30, 120];
const COLD = [0x5e, 0xff, 0x4b, 0x46, 0x7f, 0xff, 0x0c, 0x10, 0x6a];

function scratchpad(bytes: Words): readonly Words[] {
  const slots = bytes.flatMap((byte) => [0, 1, 2, 3, 4, 5, 6, 7].map((i) => (byte >> i) & 1));
  return [PRESENT, PRESENT, ...slots.map((one) => (one ? [] : [45, HIGH | 25]))];
}

const NEC_FIELDS = ["address", "command", "extended", "repeat"];
const DHT_FIELDS = ["humidity", "tempC"];
const PERIOD = [2, 1, 1, 1, 1, 1, 3, 1, 1, 2, 1, 1, 1, 2, 1];
const BAD_PERIOD = [2, 1, 1, 1, 1, 1, 3, 1, 1, 2, 1, 1, 1, 3, 1];

const EXCHANGES: Readonly<Record<string, Exchange>> = {
  "a throttle": { kind: "DShot", call: "sendThrottle", args: [1046] },
  "a throttle that asks for telemetry": {
    ...{ kind: "DShot", option: "DShot150", call: "sendThrottle", args: [2047, true] },
  },
  "a throttle and the speed of the motor": {
    ...{ kind: "DShot", option: "DShot300", call: "sendBidirectional", args: [1046] },
    hasValue: true,
    answers: [[HIGH | 280, ...gcr(PERIOD, 300_000)]],
  },
  "a speed with a bad checksum": {
    ...{ kind: "DShot", call: "sendBidirectional", args: [0], hasValue: true },
    answers: [gcr(BAD_PERIOD, 600_000)],
  },
  "a motor that does not answer": {
    ...{ kind: "DShot", call: "sendBidirectional", args: [120], hasValue: true },
  },
  "a key": { kind: "IrNec", call: "send", args: [0x04, 0x08] },
  "a key with an extended address": { kind: "IrNec", call: "send", args: [0xbe_ef, 0x42, true] },
  "a received key": {
    ...{ kind: "IrNec", call: "receive", fields: NEC_FIELDS },
    answers: [nec(0xbd_42_be_41)],
  },
  "a received key with an extended address": {
    ...{ kind: "IrNec", call: "receive", args: [250], fields: NEC_FIELDS },
    answers: [nec(0xbd_42_be_ef)],
  },
  "a key that is held down": {
    ...{ kind: "IrNec", call: "receive", fields: NEC_FIELDS },
    answers: [[9000, HIGH | 2250, 562]],
  },
  "a key with a broken command": {
    ...{ kind: "IrNec", call: "receive", fields: NEC_FIELDS },
    answers: [nec(0xbc_42_be_41)],
  },
  "no key": { kind: "IrNec", call: "receive", args: [40], fields: NEC_FIELDS },
  "humidity and a temperature below zero": {
    ...{ kind: "DHT11", call: "read", fields: DHT_FIELDS },
    answers: [dht([61, 2, 4, 0x85, 200])],
  },
  "a reading with a bad checksum": {
    ...{ kind: "DHT11", call: "read", fields: DHT_FIELDS },
    answers: [dht([61, 2, 4, 0x85, 201])],
  },
  "a temperature on 1-Wire": {
    ...{ kind: "DS18B20", call: "readTempC", hasValue: true },
    answers: scratchpad(COLD),
  },
  "a scratchpad with a bad checksum": {
    ...{ kind: "DS18B20", call: "readTempC", hasValue: true },
    answers: scratchpad([...COLD.slice(0, 8), 0x6b]),
  },
  "a 1-Wire bus that is held low too long": {
    ...{ kind: "DS18B20", call: "readTempC", hasValue: true },
    answers: [[12, HIGH | 480]],
  },
  "a code": { kind: "Ook433", call: "send", args: [0x12_34_56] },
  "a short code without a sync": {
    ...{ kind: "Ook433", option: { shortUs: 300, longUs: 900, syncLowUs: 0 } },
    ...{ call: "send", args: [5, 4] },
  },
  "a code that is too long": { kind: "Ook433", call: "send", args: [42, 33] },
  "a received code": {
    ...{ kind: "Ook433", call: "receive", args: [8, 300], hasValue: true },
    answers: [ook("10110010")],
  },
  "a received code of another length": {
    ...{ kind: "Ook433", call: "receive", args: [4], hasValue: true },
    answers: [ook("10110010")],
  },
};

/** Has a line for each call like the harness, which writes no pulses for one that only listens. */
function recorded(hal: PulseHal, calls: string[]): PulseHal {
  const record = (name: string, numbers: readonly unknown[], pulses?: Uint16Array): void => {
    const sent = pulses === undefined ? "" : `: ${pulses.join(" ")}`;
    calls.push(`${name} ${numbers.map(Number).join(" ")}${sent}`);
  };
  return {
    tx: async (pin, tickHz, carrierHz, idle, pulses) => {
      record("tx", [pin.id, tickHz, carrierHz, idle], pulses);
      return hal.tx(pin, tickHz, carrierHz, idle, pulses);
    },
    rx: async (pin, tickHz, idle, config, into) => {
      record("rx", [pin.id, tickHz, 0, idle, config.idleTicks, config.timeoutMs]);
      return hal.rx(pin, tickHz, idle, config, into);
    },
    txRx: async (pin, tickHz, idle, pulses, config, into) => {
      record("txrx", [pin.id, tickHz, 0, idle, config.idleTicks, config.timeoutMs], pulses);
      return hal.txRx(pin, tickHz, idle, pulses, config, into);
    },
  };
}

function shown(result: Result<Value, HalError>, fields: readonly string[] | undefined): string {
  if (!result.ok) return result.error;
  if (typeof result.value !== "object") return String(result.value ?? "sent");
  const { value } = result;
  return (fields ?? []).map((field) => String(value[field])).join(" ");
}

/** The calls and the result of the class itself. */
async function simulated(exchange: Exchange): Promise<readonly string[]> {
  const { kind, option, call, args = [], fields, answers = [] } = exchange;
  const { board, sim } = createSimBoard("pico");
  const pin = createPin(4, "GP4", ["gpio"]);
  const pulse = new VirtualPulse(board.hal.clock);
  for (const answer of answers) pulse.inject(pin, Uint16Array.from(answer));
  const calls: string[] = [];
  const hal: Hal = { ...board.hal, pulse: recorded(pulse.hal, calls) };
  const device: Protocol = Reflect.construct(PROTOCOLS[kind], [pin, option]);
  device.attachHal(hal);
  const pending: Promise<Result<Value, HalError>> = Reflect.apply(
    Reflect.get(device, call),
    device,
    args,
  );
  await sim.advance(3000);
  const result = await pending;
  await sim.dispose();
  return [...calls, shown(result, fields)];
}

function exchangeProgram({ kind, option, call, args = [], fields, hasValue }: Exchange): string {
  const options = option === undefined ? "" : `, ${JSON.stringify(option)}`;
  const value = hasValue ? "${result.value}" : "sent";
  const record = fields?.map((field) => `\${result.value.${field}}`).join(" ");
  return program({
    devices: `dev: new ${kind}(board.pins.GP4${options})`,
    task: `const result = await p.devices.dev.${call}(${args.join(", ")});
      if (result.ok) log(\`${record ?? value}\`);
      else log(result.error);`,
  });
}

function answersOf(answers: readonly Words[]): string {
  return answers.flatMap((answer) => [answer.length, ...answer]).join(",");
}

test.each(Object.entries(EXCHANGES))(
  "exchanges %s on a pin like the simulator",
  async (_, exchange) => {
    const { answers = [] } = exchange;
    const [output, expected] = await Promise.all([
      run({
        board: "pico",
        source: exchangeProgram(exchange),
        ...(answers.length > 0 && { defines: { ANSWERS: answersOf(answers) } }),
      }),
      simulated(exchange),
    ]);
    expect(output).toEqual(expected);
  },
  15_000,
);

test.each(["return await", "return"])(
  "preserves the DS18B20 temperature through an async helper with %s",
  async (statement) => {
    const output = await run({
      board: "pico",
      defines: { ANSWERS: answersOf(scratchpad(COLD)) },
      source: program({
        devices: "water: new DS18B20(board.pins.GP4)",
        before: `async function read() { ${statement} p.devices.water.readTempC(); }`,
        task: `const result = await read();
          if (result.ok) log(\`\${result.value}\`);
          else log(result.error);`,
      }),
    });
    expect(output.at(-1)).toBe("-10.125");
  },
  15_000,
);

/* ---- Raw pulses ---- */

const LINE = `line: new PulsePin(board.pins.GP2, { tickHz: 2_000_000, carrierHz: 38_000, idleLevel: true })`;
const BURST = "const BURST = new Uint16Array([0x8064, 50, 0x8064]);";

/** Logs an array, because `join` is only for the arrays of TypeScript. */
function show(type: "Uint8Array" | "Uint16Array" | "Int16Array"): string {
  return `function show(values: ${type}): void { for (const value of values) log(\`\${value} \`); }`;
}

test.each(HEAPS)(
  "sends and captures raw pulses %s",
  async (_, heap) => {
    const output = await run({
      ...{ board: "pico", ...heap },
      defines: { ANSWERS: "2,32868,60,3,1,2,3,4,1,2,3,4" },
      source: program({
        devices: LINE,
        state: "got: new Uint16Array(3), pattern: new Uint16Array(2), quiet: 5",
        before: `${BURST} ${show("Uint16Array")}
        const { line } = p.devices;
        p.watch("got", (got) => { log("got "); show(got); });`,
        task: `p.state.pattern[0] = 0x8000 + 7;
        p.state.pattern[1] = 9;
        await line.tx(BURST);
        await line.tx(p.state.pattern);
        const first = await line.rx({ idleTicks: 200, timeoutMs: 5 }, p.state.got);
        if (first.ok) log(\`\${first.value};\`);
        await line.txRx(BURST, { timeoutMs: p.state.quiet, idleTicks: 300 }, p.state.got, false);
        const long = await line.rx({ idleTicks: 200, timeoutMs: 5 }, p.state.got);
        if (!long.ok) log(\`\${long.error};\`);
        await sleep(ms(1));
        const none = await line.txRx(p.state.pattern, { idleTicks: 200, timeoutMs: 5 }, p.state.got);
        if (!none.ok) log(\`\${none.error};\`);
        p.state.pattern[1] = 0;
        const empty = await line.tx(p.state.pattern);
        const forever = await line.rx({ idleTicks: 0, timeoutMs: 5 }, p.state.got);
        if (!empty.ok && !forever.ok) log(\`\${empty.error} \${forever.error}\`);`,
      }),
    });
    expect(output).toEqual([
      "tx 2 2000000 38000 1: 32868 50 32868",
      "tx 2 2000000 38000 1: 32775 9",
      "rx 2 2000000 0 1 200 5",
      "txrx 2 2000000 0 0 300 5: 32868 50 32868",
      "rx 2 2000000 0 1 200 5",
      "txrx 2 2000000 0 1 200 5: 32775 9",
      "2;got 32868 60 0 got 1 2 3 overrun;timeout;invalid invalid",
    ]);
  },
  15_000,
);

test("rejects an empty heap txRx without consuming the next frame", async () => {
  const output = await run({
    board: "pico",
    heapBytes: 4096,
    // The mock shares TX/RX with RX. Both hardware HALs reject a null TX argument.
    spies: ["pulse_tx_rx_async"],
    defines: {
      ANSWERS: "1,50",
      "spy_pulse_tx_rx_async(pin, hz, idle, tx, count, ...)":
        "((tx) == NULL && (count) == 0 ? PANIO_ERR_INVALID : PANIO_ERR_BUS)",
    },
    source: program({
      devices: LINE,
      state: "tx: new Uint16Array(0), rx: new Uint16Array(2)",
      before: "p.every(ms(10), () => { p.state.tx = new Uint16Array(1); });",
      task: `const { line } = p.devices;
        const sent = await line.txRx(p.state.tx, { idleTicks: 200, timeoutMs: 5 }, p.state.rx);
        if (!sent.ok) log(sent.error);
        const got = await line.rx({ idleTicks: 200, timeoutMs: 5 }, p.state.rx);
        if (got.ok) log(\` \${p.state.rx[0] ?? 0}\`);`,
    }),
  });
  expect(output).toEqual(["rx 2 2000000 0 1 200 5", "invalid 50"]);
}, 15_000);

test("keeps the pulses of an array that a timer replaces meanwhile", async () => {
  const outputOf = (rounds: number) =>
    run({
      ...{ board: "pico", heapBytes: 4096 },
      defines: { ANSWERS: "2,5,6,2,5,6,2,5,6,2,5,6", SHOW_HEAP: "1" },
      source: program({
        devices: LINE,
        state: "out: new Uint16Array([7, 8]), into: new Uint16Array(2)",
        before: `${show("Uint16Array")} p.every(ms(1), () => {
          p.state.out = new Uint16Array([7, 8]);
          p.state.into = new Uint16Array(2);
        });`,
        task: `const { line } = p.devices;
          const { into } = p.state;
          for (let i = 0; i < ${rounds}; i++) {
            await line.txRx(p.state.out, { idleTicks: 200, timeoutMs: 5 }, into);
          }
          show(into);`,
      }),
    });
  const [once = [], often = []] = await Promise.all([outputOf(1), outputOf(4)]);
  expect(once.slice(0, 1)).toEqual(["txrx 2 2000000 0 1 200 5: 7 8"]);
  expect(once.at(-1)).toBe("5 6 ");
  expect(often.slice(-2)).toEqual(once.slice(-2));
}, 30_000);

/* ---- BLE central ---- */

const CENTRAL = "ble: new BleCentral(board.ble)";

test.each(HEAPS)(
  "finds a peripheral and uses its values %s",
  async (_, heap) => {
    const output = await run({
      ...{ board: "picow", ...heap },
      defines: { VALUE: "11,12,13" },
      source: program({
        devices: CENTRAL,
        state: "short: new Uint8Array(2), id: 0x2a19, wait: 20",
        before: `const { ble } = p.devices;
        const HELLO = new Uint8Array([1, 2]);
        ${show("Uint8Array")}
        p.watch("short", (short) => { log("short "); show(short); });`,
        task: `const found = await ble.scan(ms(100), 8);
        if (!found.ok) return;
        log(\`\${found.value.length};\`);
        for (const { name, rssi, addrType } of found.value) log(\`\${name} \${rssi} \${addrType};\`);
        const first = found.value[0];
        if (first === undefined) return;
        const linked = await ble.connect(first.addr, first.addrType, ms(p.state.wait));
        log(\`\${linked.ok} \${ble.isConnected()};\`);
        const again = await ble.connect(first.addr);
        if (!again.ok) log(\`\${again.error};\`);
        const buf = new Uint8Array(4);
        const read = await ble.read("180f", "2a19", buf);
        if (read.ok) { log(\`\${read.value}: \`); show(buf); }
        const cut = await ble.read("180f", \`\${p.state.id}\`, p.state.short);
        if (!cut.ok) log(\`\${cut.error};\`);
        await sleep(ms(1));
        await ble.write("180f", "2a19", HELLO);
        await ble.write("180f", "2a19", buf, false);
        const heard = await ble.subscribe("180f", "2a1a", buf);
        if (heard.ok) log(\`\${heard.value};\`);
        const polled = await ble.subscribe("180f", \`\${p.state.id}\`, buf, ms(0));
        if (polled.ok) log(\`\${polled.value};\`);
        ble.disconnect();
        const gone = await ble.read("180f", "2a19", buf);
        if (!gone.ok) log(\`\${gone.error} \${ble.isConnected()}\`);`,
      }),
    });
    expect(output).toEqual([
      "central 1 2 3 4 5 6 type 1 timeout 0 180f/2a19 response 0 connected 0 sent 1 2 11 12 13 0",
      [
        "2;thérmo -70 1;cut? -90 0;true true;busy;3: 11 12 13 0 buffer_overflow;short 11 12 ",
        "3;3;not_connected false",
      ].join(""),
    ]);
  },
  15_000,
);

test.each(HEAPS)(
  "keeps scan results and UUIDs that change apart %s",
  async (_, heap) => {
    const output = await run({
      ...{ board: "picow", ...heap },
      defines: { VALUE: "1" },
      source: program({
        devices: CENTRAL,
        state: "round: 0, found: 0",
        before: `const { ble } = p.devices;
        function service(battery: boolean): string { return battery ? "180f" : "1810"; }`,
        task: `const buf = new Uint8Array(1);
        for (let i = 0; i < 3; i++) {
          p.state.round = i;
          const found = await ble.scan(ms(100), 1);
          if (!found.ok) return;
          p.state.found += found.value.length;
          for (const { addr, addrType } of found.value) {
            await ble.connect([addr[0], addr[1], addr[2], addr[3], addr[4], 7], addrType);
          }
          const uuid = service(i === 2);
          await ble.write(uuid, \`0000\${p.state.round}a19-0000-1000-8000-00805f9b34fb\`, buf);
          ble.disconnect();
        }
        log(\`\${p.state.found}\`);`,
      }),
    });
    expect(output).toEqual([
      "central 1 2 3 4 5 7 type 1 timeout 10000 180f/00002a19-0000-1000-8000-00805f9b34fb response 1 connected 0 sent 0 0 0",
      "3",
    ]);
  },
  15_000,
);

test("refuses a second scan until the first is over", async () => {
  const output = await run({
    board: "picow",
    source: program({
      devices: CENTRAL,
      before: `async function scan(): Promise<void> {
          const found = await p.devices.ble.scan(ms(100), undefined);
          if (found.ok) log(\`\${found.value.length};\`);
          else log(\`\${found.error};\`);
        }
        p.spawn(async () => { await sleep(ms(50)); await scan(); });`,
      task: "await scan(); await scan();",
    }),
  });
  expect(output.at(-1)).toBe("busy;2;2;");
}, 15_000);

test("keeps the borrowed list length when a scan is busy", async () => {
  const output = await run({
    board: "picow",
    // TypeScript cannot retain a borrowed list across scans. Observe it when the task logs.
    spies: ["uart_log"],
    defines: {
      "spy_uart_log(msg)": '__builtin_printf("%s %u\\n", msg, (unsigned)dev_ble.list.length)',
    },
    source: program({
      devices: CENTRAL,
      before: "p.spawn(async () => { await sleep(ms(50)); await p.devices.ble.scan(ms(100)); });",
      task: `const first = await p.devices.ble.scan(ms(5));
        if (!first.ok) return;
        await sleep(ms(60));
        const second = await p.devices.ble.scan(ms(100));
        if (!second.ok) log(second.error);`,
    }),
  });
  expect(output[0]).toBe("busy 2");
}, 15_000);

test("rejects runtime addresses of the wrong length before connecting", async () => {
  const output = await run({
    board: "picow",
    source: program({
      devices: CENTRAL,
      before: `import type { BleAddress } from "@0xp/panio/hal";
        async function connect(addr: readonly u8[]) {
          const result = await p.devices.ble.connect(addr as BleAddress);
          if (!result.ok) log(\`\${result.error};\`);
        }`,
      task: `await connect([1, 2, 3, 4, 5]);
        await connect([1, 2, 3, 4, 5, 6, 7]);`,
    }),
  });
  expect(output).toEqual([
    "central 0 0 0 0 0 0 type 0 timeout 0 / response 0 connected 0 sent",
    "io_error;io_error;",
  ]);
}, 15_000);

test.each([
  ["io_error", "IO_ERROR"],
  ["not_connected", "NOT_CONNECTED"],
  ["invalid_uuid", "INVALID_UUID"],
])(
  "passes on that a peripheral fails with %s",
  async (error, code) => {
    const output = await run({
      board: "picow",
      defines: { FAILURE: `PANIO_BLE_${code}` },
      source: program({
        devices: CENTRAL,
        task: `const linked = await p.devices.ble.connect([1, 2, 3, 4, 5, 6]);
        if (!linked.ok && linked.error === "${error}") log(linked.error);`,
      }),
    });
    expect(output.at(-1)).toBe(error);
  },
  15_000,
);

test("receives into arrays that a timer replaces and frees all of its copies", async () => {
  const outputOf = (rounds: number) =>
    run({
      ...{ board: "picow", heapBytes: 8192, defines: { VALUE: "1,2,3", SHOW_HEAP: "1" } },
      source: program({
        devices: CENTRAL,
        state: "into: new Uint8Array(3), names: [] as string[]",
        before: `${show("Uint8Array")}
          p.every(ms(1), () => { p.state.into = new Uint8Array(3); });`,
        task: `const { ble } = p.devices;
          const { into } = p.state;
          for (let i = 0; i < ${rounds}; i++) {
            const found = await ble.scan(ms(5));
            await ble.scan(ms(5));
            if (!found.ok) return;
            p.state.names = found.value.map((peripheral) => peripheral.name);
            await ble.connect([1, 2, 3, 4, 5, 6]);
            await ble.read("180f", "2a19", into);
            await ble.write("180f", "2a19", into);
            ble.disconnect();
          }
          show(into);
          log(p.state.names.join(" "));`,
      }),
    });
  const [once = [], often = []] = await Promise.all([outputOf(1), outputOf(4)]);
  expect(once.at(-1)).toBe("1 2 3 thérmo cut?");
  expect([often[0], often.at(-1)]).toEqual([once[0], once.at(-1)]);
}, 30_000);

/* ---- Audio ---- */

const I2S_PINS = "clkPin: board.pins.GP10, wsPin: board.pins.GP11";
const MIC = `mic: new AudioInput(0, { mode: "pdm_rx", sampleRateHz: 16_000, channels: 1,
  clkPin: board.pins.GP8, dataPin: board.pins.GP9 })`;
const LINE_IN = `mic: new AudioInput(0, { mode: "i2s_rx", sampleRateHz: 44_100, channels: 2,
  clkPin: board.pins.GP6, wsPin: board.pins.GP7, dataPin: board.pins.GP8 })`;
const AMP = `amp: new AudioOutput(1, { sampleRateHz: 48_000, channels: 2, ${I2S_PINS},
  dataPin: board.pins.GP12 })`;
const NO_PIN = 255;

test.each(
  HEAPS.flatMap(([name, heap]) => [
    { name, heap, mic: MIC, line: `pdm_rx 16000 Hz 1 pins 8 ${NO_PIN} 9` },
    { name, heap, mic: LINE_IN, line: "i2s_rx 44100 Hz 2 pins 6 7 8" },
  ]),
)(
  "records with $line and plays it $name",
  async ({ heap, mic, line }) => {
    const output = await run({
      ...{ board: "pico", ...heap },
      source: program({
        devices: `${mic}, ${AMP}`,
        state: "samples: new Int16Array(4)",
        before: `${show("Int16Array")}
        const TONE = new Int16Array([100, -100, 32_767, -32_768]);
        p.watch("samples", (samples) => { log("heard "); show(samples); });`,
        task: `const { mic, amp } = p.devices;
        const early = await mic.read(p.state.samples);
        if (!early.ok) log(\`\${early.error};\`);
        const opened = mic.open();
        const again = mic.open();
        if (opened.ok && !again.ok) log(\`\${again.error};\`);
        amp.open();
        await amp.write(TONE);
        await mic.read(p.state.samples);
        await mic.read(p.state.samples);
        await amp.write(p.state.samples);
        const odd = await amp.write(new Int16Array(3));
        if (!odd.ok) log(\`\${odd.error};\`);
        amp.close();
        const late = await amp.write(TONE);
        if (!late.ok) log(late.error);`,
      }),
    });
    expect(output).toEqual([
      `audio0 ${line} open 1 played`,
      "audio1 i2s_tx 48000 Hz 2 pins 10 11 12 open 0 played 100 -100 32767 -32768 4 5 6 7",
      "invalid;busy;heard 0 1 2 3 heard 4 5 6 7 invalid;invalid",
    ]);
  },
  15_000,
);

/* ---- Diagnostics ---- */

const NANO_PIN = "board.pins.D4";
const SCAN = `const { ble } = p.devices; const found = await ble.scan(); if (!found.ok) return;`;

function onNano(device: string): Rejection {
  return { code: "UNSUPPORTED", board: "arduino-nano", devices: `dev: ${device}`, task: "" };
}

/** What the PIO and DMA of the chip cannot drive, because it is a pin of the radio. */
function onRadio(device: string, task = ""): Rejection {
  return { code: "PIN_CAPABILITY", board: "picow", devices: `dev: ${device}`, task };
}

const REJECTIONS: Readonly<Record<string, Rejection>> = {
  "DShot on the LED behind the radio": onRadio("new DShot(board.pins.LED)"),
  "infrared for the LED behind the radio": onRadio(
    "new IrNec(board.pins.LED)",
    "await p.devices.dev.send(4, 8);",
  ),
  "a DHT11 on the LED behind the radio": onRadio("new DHT11(board.pins.LED)"),
  "a DS18B20 on the LED behind the radio": onRadio("new DS18B20(board.pins.LED)"),
  "433 MHz codes for the LED behind the radio": onRadio(
    "new Ook433(board.pins.LED)",
    "await p.devices.dev.send(5);",
  ),
  "the clock of a microphone on the LED behind the radio": onRadio(
    `new AudioInput(0, { mode: "pdm_rx", sampleRateHz: 16_000, channels: 1,
      clkPin: board.pins.LED, dataPin: board.pins.GP9 })`,
  ),
  "samples for the LED behind the radio": onRadio(
    `new AudioOutput(1, { sampleRateHz: 48_000, channels: 2, ${I2S_PINS},
      dataPin: board.pins.LED })`,
  ),
  "settings of a capture that depend on their order": {
    code: "EVALUATION_ORDER",
    devices: LINE,
    state: "count: 0, got: new Uint16Array(4)",
    before: "function next(): number { p.state.count += 1; return p.state.count; }",
    task: "await p.devices.line.rx({ timeoutMs: next(), idleTicks: p.state.count }, p.state.got);",
  },
  "raw pulses on an AVR": onNano(`new PulsePin(${NANO_PIN})`),
  "DShot on an AVR": onNano(`new DShot(${NANO_PIN})`),
  "infrared on an AVR": onNano(`new IrNec(${NANO_PIN})`),
  "a DHT11 on an AVR": onNano(`new DHT11(${NANO_PIN})`),
  "a DS18B20 on an AVR": onNano(`new DS18B20(${NANO_PIN})`),
  "a 433 MHz radio on an AVR": onNano(`new Ook433(${NANO_PIN})`),
  "a microphone on an AVR": onNano(
    `new AudioInput(0, { mode: "pdm_rx", sampleRateHz: 16_000, channels: 1,
      clkPin: board.pins.D3, dataPin: board.pins.D4 })`,
  ),
  "two protocols on one pin": {
    code: "PIN_CONFLICT",
    devices: "a: new IrNec(board.pins.GP4), b: new DHT11(board.pins.GP4)",
    task: "",
  },
  "pulses for a pin that is only an input": {
    code: "PIN_CAPABILITY",
    board: "esp32",
    devices: "esc: new DShot(board.pins.GPIO34)",
    task: "await p.devices.esc.sendThrottle(0);",
  },
  "pulses for the LED behind the radio": {
    code: "PIN_CAPABILITY",
    board: "picow",
    devices: "line: new PulsePin(board.pins.LED)",
    before: BURST,
    task: "await p.devices.line.tx(BURST);",
  },
  "code widths that cannot be told apart": {
    code: "DEVICE_OPTION",
    devices: "rf: new Ook433(board.pins.GP4, { shortUs: 500, longUs: 400 })",
    task: "",
  },
  "a capture into an array that cannot change": {
    code: "UNSUPPORTED",
    devices: LINE,
    task: "await p.devices.line.rx({ idleTicks: 9, timeoutMs: 9 }, new Uint16Array(4));",
  },
  "pulses that nothing waits for": {
    code: "FLOATING_PROMISE",
    devices: LINE,
    before: BURST,
    task: "p.devices.line.tx(BURST);",
  },
  "two devices in one audio slot": {
    code: "PIN_CONFLICT",
    devices: `${MIC}, ${AMP.replace("AudioOutput(1", "AudioOutput(0")}`,
    task: "",
  },
  "I2S without a word select": {
    code: "DEVICE_OPTION",
    devices: MIC.replace("pdm_rx", "i2s_rx"),
    task: "",
  },
  "a PDM microphone in stereo": {
    code: "DEVICE_OPTION",
    devices: MIC.replace("channels: 1", "channels: 2"),
    task: "",
  },
  "a central on a board without BLE": {
    code: "NO_RADIO",
    devices: "ble: new BleCentral({ kind: 'ble' } as never)",
    task: "",
  },
  "a second central": {
    code: "PROGRAM_SHAPE",
    board: "picow",
    devices: "a: new BleCentral(board.ble), b: new BleCentral(board.ble)",
    task: "",
  },
  "a list of a length that only shows at runtime": {
    code: "NOT_CONSTANT",
    board: "picow",
    devices: CENTRAL,
    state: "most: 4",
    task: "await p.devices.ble.scan(ms(5), p.state.most);",
  },
  "the names of a scan after the next one, without a heap": {
    code: "BORROWED_TEXT",
    board: "picow",
    devices: CENTRAL,
    task: `${SCAN} await ble.scan(); for (const { name } of found.value) log(name);`,
  },
  "the names of a scan that another task can replace meanwhile, without a heap": {
    code: "BORROWED_TEXT",
    board: "picow",
    devices: CENTRAL,
    before: "p.spawn(async () => { await p.devices.ble.scan(); });",
    task: `${SCAN} await sleep(ms(5)); for (const { name } of found.value) log(name);`,
  },
  "a name in the state, without a heap": {
    code: "BORROWED_TEXT",
    board: "picow",
    devices: CENTRAL,
    state: `name: ""`,
    task: `${SCAN} for (const { name } of found.value) p.state.name = name;`,
  },
};

test.each(Object.entries(REJECTIONS))("rejects %s", async (_, rejection) => {
  await expectRejection(rejection);
});

/* ---- Programs with several features ---- */

const BRIDGE = `wifi: new Wifi(board.wifi),
  udp: new UdpSocket(board.wifi, { port: 4210, maxPacketSize: 24 }),
  ble: new Ble(board.ble, { name: "bridge", service: "ff00", characteristics: {
    command: { uuid: "ff01", type: "bytes", maxLength: 8, write: true },
    telemetry: { uuid: "ff02", type: "bytes", maxLength: 24, notify: true },
  } })`;
const FORWARD = `p.on(p.devices.ble.chars.command.write, async (data) => {
  const sent = await p.devices.udp.send("10.0.0.2", 4000, data);
  if (sent.ok) log(\`sent \${data.length};\`);
});`;
const LISTEN = `const { wifi, udp, ble } = p.devices;
  const visible = await ble.startAdvertising();
  if (!visible.ok) return;
  const joined = await wifi.connect("home", "secret");
  if (joined.ok && udp.bind().ok) log("online;");
  while (true) {
    const got = await udp.recv(p.state.packet);
    if (got.ok) ble.chars.telemetry.set(p.state.packet.slice(0, got.value.length));
  }`;
const PACKET = `packet: [${Array.from({ length: 24 }, () => 0).join(", ")}] as u8[]`;

test.each(HEAPS)(
  "forwards bytes between BLE and UDP %s",
  async (_, heap) => {
    await execute({
      ...{ board: "esp32-c6", ...heap, harness: "test/compiler/ble-udp.c" },
      source: program({ devices: BRIDGE, state: PACKET, before: FORWARD, task: LISTEN }),
    });
  },
  15_000,
);

interface Panel {
  readonly format: PixelFormat;
  readonly width: number;
  readonly height: number;
  readonly device: string;
}

const S3_SPI = `board.spi0, { sck: board.pins.GPIO39, mosi: board.pins.GPIO40`;
const PANELS: Readonly<Record<string, Panel>> = {
  st7789: {
    ...{ format: "rgb565", width: 40, height: 24 },
    device: `new ST7789(${S3_SPI}, dc: board.pins.GPIO41, cs: board.pins.GPIO42,
      width: 40, height: 24 })`,
  },
  ili9486: {
    ...{ format: "rgb565", width: 32, height: 20 },
    device: `new ILI9486(${S3_SPI}, dc: board.pins.GPIO38, cs: board.pins.GPIO47,
      width: 32, height: 20 })`,
  },
  ssd1306: {
    ...{ format: "mono1", width: 128, height: 32 },
    device: `new SSD1306(board.i2c0, { sda: board.pins.GPIO1, scl: board.pins.GPIO2,
      width: 128, height: 32 })`,
  },
  ssd1680: {
    ...{ format: "mono1", width: 40, height: 24 },
    device: `new SSD1680(${S3_SPI}, dc: board.pins.GPIO14, cs: board.pins.GPIO48,
      busy: board.pins.GPIO21, width: 40, height: 24 })`,
  },
};
const PANEL_DEVICES = Object.entries(PANELS)
  .map(([name, { device }]) => `${name}: ${device}`)
  .join(", ");
const CAMERA = `cam: new Camera({ ${CAMERA_PINS}, usePsram: true })`;

/** Draws the frame on a panel. The sum depends on the color and the place of each pixel. */
function drawOn(name: string): string {
  const { width, height } = PANELS[name] ?? { width: 0, height: 0 };
  return `const ${name} = decodeJpegToCanvas(p.state.frame, p.devices.${name}.canvas, { x: 2, y: -3 });
    if (!${name}.ok) return;
    let ${name}Sum = 0;
    for (let y = 0; y < ${height}; y++) for (let x = 0; x < ${width}; x++) {
      ${name}Sum = (${name}Sum * 31 + p.devices.${name}.canvas.getPixel(x, y)) % 65_521;
    }
    if (!(await p.devices.${name}.init()).ok) return;
    const ${name}Shown = await p.devices.${name}.flush();
    log(\`${name} \${${name}Sum} \${${name}Shown.ok};\`);`;
}

function pictureSum({ format, width, height }: Panel): number {
  const canvas = new Canvas(width, height, format);
  expect(decodeJpegToCanvas(JPEG, canvas, { x: 2, y: -3 }).ok).toBe(true);
  const pixels = Array.from({ length: width * height }, (_, i) =>
    canvas.getPixel(i % width, Math.floor(i / width)),
  );
  return pixels.reduce((sum, pixel) => (sum * 31 + pixel) % 65_521, 0);
}

test("shows what a camera takes on color and mono displays like the simulator", async () => {
  const stdout = await execute({
    ...{ board: S3, harness: "test/compiler/track-b.c", defines: { FRAME: BYTES } },
    source: program({
      devices: `${CAMERA}, ${PANEL_DEVICES}`,
      state: "frame: new Uint8Array(1000)",
      task: `if (!p.devices.cam.init().ok) return;
        const taken = await p.devices.cam.capture(p.state.frame);
        if (!taken.ok) return;
        ${Object.keys(PANELS).map(drawOn).join("\n")}`,
    }),
  });
  const expected = Object.entries(PANELS).map(
    ([name, panel]) => `${name} ${pictureSum(panel)} true;`,
  );
  expect(stdout.split("\n").at(-1)).toBe(expected.join(""));
}, 15_000);

/* ---- Firmware ---- */

const FIND = `const buf = new Uint8Array(20);
  const found = await p.devices.ble.scan(sec(2), 4);
  if (!found.ok) return;
  for (const { addr, addrType, name } of found.value) {
    log(name);
    const linked = await p.devices.ble.connect(addr, addrType);
    if (!linked.ok) continue;
    const level = await p.devices.ble.read("180f", "2a19", buf);
    if (level.ok) await p.devices.ble.write("180f", "2a19", buf, false);
    await p.devices.ble.subscribe("180f", "2a19", buf, ms(100));
    p.devices.ble.disconnect();
  }`;
const HEAR = `if (p.devices.mic.open().ok) await p.devices.mic.read(p.state.samples);`;
const SAMPLES = "samples: new Int16Array(256), got: new Uint16Array(64)";
const CENTRAL_SYMBOLS = ["panio_hal_ble_scan_async", "panio_hal_ble_gatt_subscribe_async"];

await testFirmwares({
  "esp32-c6": {
    symbols: [...CENTRAL_SYMBOLS, "panio_dshot_encode", "panio_hal_audio_read_async"],
    source: program({
      devices: `${CENTRAL}, line: new PulsePin(board.pins.GPIO2), esc: new DShot(board.pins.GPIO3),
        air: new DHT11(board.pins.GPIO4), water: new DS18B20(board.pins.GPIO5),
        mic: new AudioInput(0, { mode: "i2s_rx", sampleRateHz: 16_000, channels: 1,
          clkPin: board.pins.GPIO6, wsPin: board.pins.GPIO7, dataPin: board.pins.GPIO10 })`,
      state: SAMPLES,
      before: BURST,
      task: `await p.devices.line.txRx(BURST, { idleTicks: 500, timeoutMs: 20 }, p.state.got);
        const period = await p.devices.esc.sendBidirectional(1000);
        if (period.ok) log(\`\${period.value}\`);
        const air = await p.devices.air.read();
        const water = await p.devices.water.readTempC();
        if (air.ok && water.ok) log(\`\${air.value.tempC} \${water.value}\`);
        ${HEAR} ${FIND}`,
    }),
  },
  picow: {
    symbols: [...CENTRAL_SYMBOLS, "panio_ir_nec_decode", "panio_hal_audio_write_async"],
    source: program({
      devices: `${CENTRAL}, ${LINE}, ir: new IrNec(board.pins.GP3), rf: new Ook433(board.pins.GP4),
        ${MIC}, ${AMP}`,
      state: SAMPLES,
      before: BURST,
      task: `await p.devices.line.tx(BURST);
        await p.devices.line.rx({ idleTicks: 500, timeoutMs: 20 }, p.state.got);
        await p.devices.ir.send(4, 8);
        const key = await p.devices.ir.receive();
        if (key.ok) log(\`\${key.value.address} \${key.value.command}\`);
        const code = await p.devices.rf.receive(24);
        if (code.ok) await p.devices.rf.send(code.value);
        ${HEAR}
        if (p.devices.amp.open().ok) await p.devices.amp.write(p.state.samples);
        ${FIND}`,
    }),
  },
  "m5stickc-plus2": {
    symbols: ["panio_ir_nec_encode", "panio_hal_audio_read_async"],
    source: program({
      devices: `ir: new IrNec(board.pins.IR), mic: new AudioInput(0, { mode: "pdm_rx",
        sampleRateHz: 16_000, channels: 1, clkPin: board.pins.MIC_CLK, dataPin: board.pins.MIC_DATA })`,
      state: SAMPLES,
      task: `${HEAR} if ((p.state.samples[0] ?? 0) > 1000) await p.devices.ir.send(4, 8);`,
    }),
  },
  [S3]: {
    symbols: [
      "panio_jpeg_decode",
      "esp_camera_init",
      "panio_hal_udp_send_async",
      "panio_hal_ble_char_write",
    ],
    source: program({
      devices: `${BRIDGE}, ${CAMERA}, ${PANEL_DEVICES}`,
      state: `${PACKET}, frame: new Uint8Array(20_000)`,
      before: `${FORWARD} p.spawn(async () => { ${LISTEN} });`,
      task: `if (!p.devices.cam.init().ok) return;
        const taken = await p.devices.cam.capture(p.state.frame);
        if (!taken.ok) return;
        ${Object.keys(PANELS).map(drawOn).join("\n")}`,
    }),
  },
});
