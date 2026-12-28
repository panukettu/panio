import { describe, expect, test } from "bun:test";

import { compile, execute } from "./c11.ts";

const PRELUDE = `import { board } from "@0xp/panio/board";
import { Ble, Buzzer, type Duration, Program, UdpSocket, Wifi, log, ms, sleep } from "@0xp/panio/std";
import type { u8 } from "@0xp/panio/hal";
`;

function bleWith(characteristics: string): string {
  return `new Ble(board.ble, { name: "bytes", service: "ff00", characteristics: { ${characteristics} } })`;
}

const CHARS = bleWith(`
  midi: { uuid: "ff01", type: "bytes", maxLength: 4, write: true, notify: true },
  keys: { uuid: "ff02", type: "bytes", write: true },
  config: { uuid: "ff03", type: "bytes", write: true },
  quiet: { uuid: "ff04", type: "bytes", maxLength: 1, write: true },
  pings: { uuid: "ff05", type: "bytes", write: true },
`);

/** Handlers of a state field `last`, which keeps `kept` of each write to `midi`. */
function bytesApp(field: string, kept: string): string {
  return `${PRELUDE}
    const program = new Program(board, { state: { last: ${field} }, devices: { ble: ${CHARS} } });
    const { midi, keys, config, pings } = program.devices.ble.chars;
    const PRESET: readonly u8[] = [9, 8, 7];
    program.on(midi.write, (data) => log(\`now \${data.join(",")};\`));
    program.on(midi.write, async (data) => {
      await sleep(ms(5));
      log(\`late \${data.join(",")};\`);
      program.state.last = ${kept};
      log(\`kept \${program.state.last.join(",")} config \${config.get().slice(0, 1).join(",")};\`);
    });
    program.on(keys.write, (data) => log(\`key \${data.join(",")} \${data.length};\`));
    program.on(pings.write, () => log("ping;"));
    program.spawn(async () => {
      log(\`[\${midi.get().join(",")}] \`);
      config.set(PRESET);
      const saved = config.get();
      midi.set([1, 2, 3, 4, 5]);
      log(\`\${saved.join(",")} \${saved[0] ?? 0} \${midi.get().join(",")} \`);
      const own: u8[] = [5];
      own.push(6);
      midi.set(own);
      await sleep(ms(1));
      log(\`\${midi.get().join(",")} done;\`);
    });`;
}

/** Values that are cut, copied, returned, passed on, empty, and read again. */
const SNAPSHOTS = `${PRELUDE}
  const ble = ${bleWith(`
    a: { uuid: "ff01", type: "bytes", maxLength: 6 },
    b: { uuid: "ff02", type: "bytes", maxLength: 4, notify: true },
  `)};
  const program = new Program(board, {
    state: { xs: [1, 2] as u8[], ring: [1, 2] as u8[] },
    devices: { ble },
  });
  const { a, b } = program.devices.ble.chars;
  const BOOT = a.get();
  function read(): readonly u8[] { return a.get(); }
  function tail(): readonly u8[] { return a.get().slice(-2); }
  function total(xs: readonly u8[]): number { return xs.reduce((sum, x) => sum + x, 0); }
  function send(xs: readonly u8[]): void { b.set(xs); }
  program.spawn(async () => {
    a.set([1, 2, 3, 4, 5, 6, 7]);
    log(\`\${BOOT.length} \${read().join(",")};\`);
    log(\`\${total(a.get())};\`);
    log(\`\${tail().join(",")};\`);
    program.state.xs = [...a.get(), 9];
    log(\`\${program.state.xs.join(",")};\`);
    program.state.ring.push(3);
    program.state.ring.shift();
    b.set(program.state.ring);
    log(\`\${b.get().join(",")};\`);
    send([]);
    log(\`\${b.get().length} \${b.get().includes(1)};\`);
    b.set(a.get());
    a.get();
    const kept = b.get();
    const doubled = b.get().map((x) => x * 2);
    await sleep(ms(1));
    b.set([0]);
    log(\`\${kept.join(",")} \${doubled.join(",")} \${b.get().join(",")};\`);
  });`;

/** A program whose only handler for the writes of `last` runs `body`. */
function withHandler(body: string): string {
  const last = bleWith(`last: { uuid: "ff01", type: "bytes", write: true }`);
  return `${PRELUDE}
    const program = new Program(board, {
      state: { last: [] as readonly u8[] },
      devices: { ble: ${last} },
    });
    program.on(program.devices.ble.chars.last.write, (data) => { ${body} });
    program.spawn(async () => {
      const started = await program.devices.ble.startAdvertising();
      if (!started.ok) log(started.error);
    });`;
}

function chars(count: number, maxLength: number): string {
  const all = Array.from({ length: count }, (_, id) => {
    return `c${id}: { uuid: "ff0${id}", type: "bytes", maxLength: ${maxLength} }`;
  });
  return `${PRELUDE}
    const program = new Program(board, { devices: { ble: ${bleWith(all.join(", "))} } });
    program.spawn(async () => log("ready"));`;
}

describe("BLE characteristics with bytes", () => {
  test.each([
    ["copies them without a heap", "[] as u8[]", "[...data]", undefined],
    ["keeps them on the heap", "[] as readonly u8[]", "data", 4096],
  ])("hands every write over in order and %s", async (_, field, kept, heapBytes) => {
    await execute({
      board: "esp32-c3",
      source: bytesApp(field, kept),
      harness: "test/compiler/ble-bytes.c",
      ...(heapBytes !== undefined && { heapBytes }),
    });
  });

  test.each([undefined, 4096])("reads a new array each time (heap: %p)", async (heapBytes) => {
    const log = await execute({
      board: "picow",
      source: SNAPSHOTS,
      harness: "test/compiler/stash-returned.c",
      ...(heapBytes !== undefined && { heapBytes }),
    });
    expect(log).toBe("0 1,2,3,4,5,6;21;5,6;1,2,3,4,5,6,9;2,3;0 false;1,2,3,4 2,4,6,8 0;");
  });

  test("takes only as much of the heap as a value has bytes", async () => {
    const source = `${PRELUDE}
      const program = new Program(board, {
        state: { last: [] as readonly u8[] },
        devices: { ble: ${bleWith(`
          big: { uuid: "ff01", type: "bytes", maxLength: 244, write: true },
          copy: { uuid: "ff02", type: "bytes", maxLength: 1, write: true },
        `)} },
      });
      const { big, copy } = program.devices.ble.chars;
      function show(name: string, xs: readonly u8[]): void {
        if (xs.length < 9) log(\`\${name} [\${xs.join(",")}];\`);
      }
      program.on(big.write, (data) => {
        program.state.last = data;
        show("write", program.state.last);
      });
      program.on(copy.write, () => {
        program.state.last = big.get();
        show("copy", program.state.last);
      });`;
    const harness = "test/compiler/ble-heap.c";
    await execute({ board: "esp32-c3", source, harness, heapBytes: 4096 });
  });

  test.each([
    ["keeps a write without a heap", withHandler("program.state.last = data;"), "UNSUPPORTED"],
    [
      "puts a write in an object",
      withHandler("const box = { data }; log(`${box.data.length}`);"),
      "DYNAMIC_ALLOC",
    ],
    ["has a value of 0 bytes", chars(1, 0), "DEVICE_OPTION"],
    ["has a value of 245 bytes", chars(1, 245), "DEVICE_OPTION"],
    ["has 1220 bytes of values", chars(5, 244), "LIMIT_EXCEEDED"],
  ])("rejects a program that %s", async (_, source, code) => {
    const { diagnostics, output } = await compile({ board: "esp32-c3", source });
    expect(diagnostics.map((entry) => entry.code as string)).toEqual([code]);
    expect(output).toBeUndefined();
  });

  test("keeps a write in state and in an object with a heap", async () => {
    const source = withHandler(
      "program.state.last = data; const box = { data }; log(`${box.data.length}`);",
    );
    const { diagnostics } = await compile({ board: "esp32-c3", source, heapBytes: 4096 });
    expect(diagnostics).toEqual([]);
  });
});

/** Two sockets that only their options tell apart, and a task that runs `body` with them. */
function udpApp(body: string, options = "", extra = ""): string {
  return `${PRELUDE}
    const wifi = new Wifi(board.wifi);
    const program = new Program(board, {
      state: { peer: "", bytes: [0, 0, 0, 0] as u8[], count: 0 },
      devices: { wifi, a: new UdpSocket(wifi, { ${options} }), b: new UdpSocket(board.wifi), ${extra} },
    });
    const { a, b } = program.devices;
    const HELLO: readonly u8[] = [104, 105];
    program.spawn(async () => { ${body} });`;
}

const ONLINE = `const joined = await wifi.connect("home");
  if (!joined.ok || !a.bind().ok) return;`;

/** Fills watched, shared and growing arrays while other tasks run. */
const LISTENER = udpApp(
  `
    wifi.setPowerSave(false);
    a.bind();
    log(a.bind().ok ? "again;" : "taken;");
    const { bytes } = program.state;
    await fill(bytes);
    const own: u8[] = [];
    own.push(1);
    own.push(2);
    await fill(own);
    own.push(3);
    const sent = await a.send(\`10.0.\${own.length}.\${own[0] ?? 0}\`, 9, own);
    log(sent.ok ? "sent;" : "failed;");
    await a.send("10.0.0.2", 7, HELLO);
    while (true) await fill(bytes);`,
  "port: 700, maxPacketSize: 6, queueDepth: 2",
).concat(`
  async function fill(into: u8[]): Promise<void> {
    const got = await a.recv(into);
    if (got.ok) log(\`\${got.value.ip}:\${got.value.port} \${got.value.length} [\${into.join(",")}];\`);
    else log(\`\${got.error} [\${into.join(",")}];\`);
  }
  program.watch("bytes", (xs) => log(\`bytes \${xs.join(",")};\`));`);

/** Keeps senders and arrays that others replace and extend while the task waits. */
const KEEPER = udpApp(
  `
    a.bind();
    const old = program.state.bytes;
    const first = await a.recv(old);
    const second = await a.recv(program.state.bytes);
    if (!first.ok || !second.ok) return;
    log(\`\${first.value.ip} \${second.value.ip};\`);
    log(\`\${old.join(",")} \${program.state.bytes.join(",")};\`);
    program.state.peer = first.value.ip;
    const third = await a.recv(program.state.bytes);
    log(\`\${program.state.peer} \${third.ok} \${program.state.bytes.length};\`);
    await a.send(program.state.peer, 5, program.state.bytes.slice(0, 3));`,
  "maxPacketSize: 6",
).concat(`
  program.spawn(async () => {
    await sleep(ms(10));
    program.state.bytes = [1, 1];
    await sleep(ms(20));
    for (let i = 0; i < 200; i++) program.state.bytes.push(7);
  });`);

/** Two tasks that keep senders of one socket while they sleep, and one that uses both sockets. */
const SENDERS = udpApp(`
    const { bytes } = program.state;
    a.bind();
    b.bind();
    const got = await a.recv(bytes);
    const other = await b.recv(bytes);
    await sleep(ms(20));
    if (got.ok && other.ok) log(\`first \${got.value.ip} \${other.value.ip};\`);`).concat(`
  const own: u8[] = [0];
  program.spawn(async () => {
    await sleep(ms(5));
    const got = await a.recv(own);
    await sleep(ms(20));
    if (got.ok) log(\`second \${got.value.ip};\`);
  });`);

const PACKET = "const got = await a.recv(program.state.bytes); if (!got.ok) return;";

describe("UDP sockets", () => {
  test("fills arrays, reports senders and sends any array", async () => {
    await execute({ board: "esp32-c6", source: LISTENER, harness: "test/compiler/udp.c" });
  });

  test("keeps senders and arrays on the heap", async () => {
    const log = await execute({
      board: "picow",
      source: KEEPER,
      harness: "test/compiler/udp-heap.c",
      heapBytes: 4096,
    });
    expect(log).toBe("10.0.0.1 10.0.0.22;4,5,3,0 1,1;10.0.0.1 true 202;");
  });

  test("lends each task the sender of its own packet from each socket", async () => {
    const harness = "test/compiler/udp-senders.c";
    await execute({ board: "esp32-c6", source: SENDERS, harness });
  });

  test("keeps no senders outside of the heap", async () => {
    const app = { board: "esp32-c6", source: SENDERS } as const;
    const [lent, kept] = await Promise.all([compile(app), compile({ ...app, heapBytes: 4096 })]);
    const socketBytes = [lent, kept].map(
      ({ memory }) => memory?.items.find(({ name }) => name === "a (UdpSocket)")?.bytes,
    );
    expect(socketBytes).toEqual([268, 12]);
  });

  test("needs neither HTTP nor TCP, and counts its queue as memory", async () => {
    const source = udpApp("a.bind(); await a.recv(program.state.bytes);", "maxPacketSize: 100");
    const { memory, output } = await compile({ board: "esp32-c6", source });
    expect(output?.features).toEqual({ wifi: true, ble: false, http: false, ws: false, udp: true });
    expect(`${output?.header}${output?.source}`).not.toMatch(/panio_(?:hal_)?(?:http|tcp|ws)/iu);
    const queues = memory?.items.filter(({ name }) => name.includes("queue")) ?? [];
    expect(queues.map(({ name, bytes }) => [name, bytes])).toEqual([
      ["a receive queue", 400],
      ["b receive queue", 2048],
    ]);
  });

  test.each([
    ["has a port above 65535", udpApp("", "port: 65536"), "DEVICE_OPTION"],
    ["has empty packets", udpApp("", "maxPacketSize: 0"), "DEVICE_OPTION"],
    ["has packets that a frame cannot hold", udpApp("", "maxPacketSize: 1473"), "DEVICE_OPTION"],
    ["queues no packets", udpApp("", "queueDepth: 0"), "DEVICE_OPTION"],
    ["queues nine packets", udpApp("", "queueDepth: 9"), "DEVICE_OPTION"],
    [
      "has five sockets",
      udpApp("", "", ["c", "d", "e"].map((name) => `${name}: new UdpSocket(wifi)`).join(", ")),
      "LIMIT_EXCEEDED",
    ],
    ["reads into a constant", udpApp("await a.recv(HELLO as u8[]);"), "UNSUPPORTED"],
    ["reads into words", udpApp("const xs: number[] = [300]; await a.recv(xs);"), "NUMBER_RANGE"],
    ["sends without waiting", udpApp('a.send("10.0.0.1", 1, HELLO);'), "FLOATING_PROMISE"],
    [
      "keeps a sender in state without a heap",
      udpApp(`${PACKET} program.state.peer = got.value.ip;`),
      "BORROWED_TEXT",
    ],
    [
      "uses a sender after the next packet without a heap",
      udpApp(`${PACKET} await a.recv(program.state.bytes); log(got.value.ip);`),
      "BORROWED_TEXT",
    ],
    [
      "replaces the array that is being filled without a heap",
      `${udpApp(PACKET)} program.watch("count", () => { program.state.bytes = [1]; });`,
      "ARRAY_REPLACED",
    ],
  ])("rejects a program that %s", async (_, source, code) => {
    const { diagnostics } = await compile({ board: "esp32-c3", source });
    expect(diagnostics.map((entry) => entry.code as string)).toEqual([code]);
  });

  test.each([
    ["a choice", "await a.recv(bytes, count > 0 ? ms(0) : ms(5));"],
    ["an argument", "await read(ms(0));"],
    ["a default", "await read();"],
    ["a missing option", "await a.recv(bytes, options.timeout ?? ms(0));"],
  ])("can look for a packet without waiting through %s", async (_, body) => {
    const source = udpApp(`${ONLINE}
      const { bytes, count } = program.state;
      const options: { timeout?: Duration } = count > 0 ? { timeout: ms(5) } : {};
      async function read(timeout: Duration = ms(0)): Promise<void> {
        await a.recv(bytes, timeout);
      }
      ${body}`);
    const { diagnostics } = await compile({ board: "esp32-c3", source });
    expect(diagnostics).toEqual([]);
  });

  test.each([
    udpApp("await sleep(ms(0));"),
    udpApp("await sleep(program.state.count > 0 ? ms(5) : ms(0));"),
    udpApp("await a.recv(program.state.bytes, ms(0.5));"),
    udpApp("await program.devices.bz.beep(440, ms(0));", "", "bz: new Buzzer(board.pins.GPIO3)"),
    udpApp("").concat('program.every(ms(0), () => log("tick"));'),
  ])("cannot wait for less than 1 ms: %s", async (source) => {
    const { diagnostics } = await compile({ board: "esp32-c3", source });
    expect(diagnostics.map((entry) => entry.code as string)).toEqual(["DURATION_RANGE"]);
  });

  test("allows a port of an earlier packet, and to replace an array that is being sent", async () => {
    const source = `${udpApp(`${ONLINE} ${PACKET}
      await a.recv(program.state.bytes);
      log(\`\${got.value.port}\`);
      await a.send("10.0.0.1", got.value.port, program.state.bytes);`)}
      program.watch("count", () => log("count"));`;
    const { diagnostics } = await compile({ board: "esp32-c3", source });
    expect(diagnostics).toEqual([]);
  });

  test("needs a board with Wi-Fi and stays on core 0", async () => {
    const radio = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { devices: { a: new UdpSocket({ kind: "wifi" } as never) } });
        program.spawn(async () => log("ready"));`,
    });
    expect(radio.diagnostics.map(({ code }) => code)).toEqual(["NO_RADIO"]);
    const core = await compile({
      board: "picow",
      source: udpApp("").concat("program.spawn1(async () => { b.close(); });"),
    });
    expect(core.diagnostics.map(({ code }) => code)).toEqual(["CROSS_CORE_DEVICE"]);
  });
});
