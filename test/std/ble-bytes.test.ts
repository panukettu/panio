import { expect, expectTypeOf, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createBleRef, type u8 } from "@0xp/panio/hal";
import {
  createSimBoard,
  type ServerMessage,
  type SimController,
  startSimServer,
} from "@0xp/panio/hal-sim";
import { Ble } from "@0xp/panio/std/ble";
import { ms, Program, sleep } from "@0xp/panio/std/core";

import { createBoard, MockHal } from "./mock-hal.ts";

const DEVICE = { name: "panio", service: "181a" };
const PACKET = { uuid: "ff01", type: "bytes", write: true, notify: true } as const;

async function connectedMock() {
  const mock = new MockHal();
  const ble = new Ble(createBoard(mock.hal, 2).ble, {
    ...DEVICE,
    characteristics: { packet: PACKET },
  });
  ble.attachHal(mock.hal);
  await mock.ble.setLink(true);
  return { mock, packet: ble.chars.packet };
}

test("byte characteristics own their values and notify with the default 20-byte prefix", async () => {
  const { mock, packet } = await connectedMock();
  expectTypeOf(packet.get).returns.toEqualTypeOf<readonly u8[]>();
  expect(packet.get()).toEqual([]);
  const input = [-1, 256, ...Array.from({ length: 20 }, (_, i) => i)];
  packet.set(input);
  input.fill(0);
  Object.assign(packet.get(), { 0: 42 });
  const expected = [255, 0, ...Array.from({ length: 18 }, (_, i) => i)];
  expect(packet.get()).toEqual(expected);
  expect(mock.ble.notifications).toEqual([{ id: 0, value: expected }]);
});

test("each write subscriber gets a private copy even when the HAL shares its buffer", async () => {
  const { mock, packet } = await connectedMock();
  const received: (readonly u8[])[] = [];
  packet.write.subscribe((value) => {
    Object.assign(value, { 0: 42 });
  });
  packet.write.subscribe((value) => void received.push(value));
  const input = [1, 2, 3];
  await mock.ble.write(0, input);
  expect(input).toEqual([1, 2, 3]);
  input.fill(0);
  expect(received).toEqual([[1, 2, 3]]);
});

test.each([0, -1, 1.5, 245, NaN, Infinity])("rejects maxLength %s", (maxLength) => {
  const characteristics = { packet: { ...PACKET, maxLength } };
  expect(() => new Ble(createBleRef(), { ...DEVICE, characteristics })).toThrow("maxLength");
});

test("BLE accepts 16 characteristics and rejects a seventeenth", () => {
  const characteristics = Object.fromEntries(
    Array.from({ length: 16 }, (_, id) => [id, { ...PACKET, uuid: String(1000 + id) }]),
  );
  expect(new Ble(createBleRef(), { ...DEVICE, characteristics })).toBeInstanceOf(Ble);
  const over = { ...characteristics, extra: PACKET };
  expect(() => new Ble(createBleRef(), { ...DEVICE, characteristics: over })).toThrow(RangeError);
});

test("counts all characteristic types toward the 1024-byte limit", () => {
  const characteristics = {
    a: { ...PACKET, maxLength: 244 },
    b: { ...PACKET, uuid: "ff02", maxLength: 244 },
    c: { ...PACKET, uuid: "ff03", maxLength: 244 },
    d: { uuid: "ff04", type: "text", maxLength: 244 },
    e: { ...PACKET, uuid: "ff05", maxLength: 48 },
  } as const;
  expect(new Ble(createBleRef(), { ...DEVICE, characteristics })).toBeInstanceOf(Ble);
  const over = { ...characteristics, flag: { uuid: "ff06", type: "bool" } } as const;
  expect(() => new Ble(createBleRef(), { ...DEVICE, characteristics: over })).toThrow("1024");
});

async function connect() {
  const { board, sim } = createSimBoard("picow");
  const ble = new Ble(board.ble, {
    ...DEVICE,
    characteristics: { packet: { ...PACKET, maxLength: 244 } },
  });
  const program = new Program(board, { devices: { ble } });
  await ble.startAdvertising();
  sim.bleConnect();
  return { sim, program, ble, packet: ble.chars.packet };
}

function writePackets(sim: SimController, ...ids: number[]) {
  for (const id of ids) {
    sim.bleWrite(
      0,
      Array.from({ length: 244 }, () => id),
    );
  }
}

test("a running write leaves room for four more 244-byte frames", async () => {
  const { sim, program, packet } = await connect();
  const starts: number[] = [];
  program.on(packet.write, async ([id = 0]) => {
    starts.push(id);
    await sleep(ms(5));
  });
  writePackets(sim, 1, 2, 3, 4, 5, 6);
  expect(starts).toEqual([1]);
  expect(packet.get()[0]).toBe(6);
  await sim.advance(30);
  expect(starts).toEqual([1, 2, 3, 4, 5]);
  program.stop();
});

test("reattaching discards pending writes and isolates a suspended handler from the new queue", async () => {
  const { sim, program, ble, packet } = await connect();
  const starts: number[] = [];
  packet.write.subscribe(async ([id = 0]) => {
    starts.push(id);
    await sleep(ms(id === 1 ? 5 : 10));
  });
  writePackets(sim, 1, 2, 3, 4, 5);
  ble.detachHal();
  ble.attachHal(program.board.hal);
  writePackets(sim, 6, 7);
  await sim.advance(6);
  expect(starts).toEqual([1, 6]);
  await sim.advance(15);
  expect(starts).toEqual([1, 6, 7]);
  program.stop();
});

test("each central write survives caller mutation and a sleeping handler", async () => {
  const { sim, program, packet } = await connect();
  const received: (readonly u8[])[] = [];
  program.on(packet.write, async (bytes) => {
    await sleep(ms(5));
    received.push(bytes);
  });
  const input = Array.from({ length: 245 }, (_, i) => i);
  sim.bleWrite(0, input);
  input.fill(0);
  sim.bleWrite(0, []);
  sim.bleWrite(0, [0, 255]);
  expect(packet.get()).toEqual([0, 255]);
  await sim.advance(20);
  expect(received).toEqual([Array.from({ length: 244 }, (_, i) => i), [], [0, 255]]);
  program.stop();
});

const APP = `import { board } from "@0xp/panio/board";
import { Ble } from "@0xp/panio/std/ble";
const ble = new Ble(board.ble, {
  name: "panio", service: "181a",
  characteristics: { packet: { uuid: "ff01", type: "bytes", write: true } }
});
ble.attachHal(board.hal);
await ble.startAdvertising();`;

async function writeOverSocket(socket: WebSocket, value: unknown): Promise<ServerMessage> {
  return new Promise((resolve) => {
    socket.onmessage = ({ data }) => {
      const message: ServerMessage = JSON.parse(String(data));
      if (message.type === "ble_char" || message.type === "app_error") resolve(message);
    };
    socket.send(JSON.stringify({ type: "bleWrite", charId: 0, value }));
  });
}

async function checkCommands(url: string) {
  const socket = new WebSocket(`${url.replace("http", "ws")}/ws`);
  try {
    await new Promise<void>((resolve) => socket.addEventListener("open", () => resolve()));
    const value = [0, 127, 255];
    expect(await writeOverSocket(socket, value)).toMatchObject({ type: "ble_char", value });
    for (const invalid of [-1, 256, 1.5, null, "42"]) {
      expect(await writeOverSocket(socket, [invalid])).toMatchObject({
        type: "app_error",
        source: "command",
        message: expect.stringContaining("array of bytes"),
      });
    }
  } finally {
    socket.close();
  }
}

test("the simulator worker accepts bleWrite with JSON bytes and rejects invalid elements", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "panio-ble-"));
  try {
    await Bun.write(join(projectRoot, "src/main.ts"), APP);
    const server = await startSimServer({ projectRoot, board: "picow", port: 0, watch: false });
    try {
      await server.runner.send({ type: "bleConnect" });
      await checkCommands(server.url);
    } finally {
      await server.stop();
    }
  } finally {
    await rm(projectRoot, { recursive: true });
  }
});
