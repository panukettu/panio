import { expect, test } from "bun:test";

import type { BleAddress } from "@0xp/panio/hal";
import { createSimBoard } from "@0xp/panio/hal-sim";
import { Program, ms, sec, sleep, us } from "@0xp/panio/std/core";

import {
  VirtualBleCentral,
  type VirtualGattPeripheral,
} from "../../packages/hal-sim/src/ble-central.ts";
import { BleCentral } from "../../packages/std/src/ble-central.ts";

const RADAR: BleAddress = [0x5a, 0x01, 0x02, 0x03, 0x04, 0x05];
const WIDI: BleAddress = [0xc0, 0x01, 0x02, 0x03, 0x04, 0x05];
const SERVICE = "fff0";
const NOTIFY = "fff1";
const WRITE = "fff2";
const MIDI_SERVICE = "03B80E5A-EDE8-4B33-A751-6CE34EC4C700";
const MIDI_IO = "7772E5DB-3868-4112-A1A9-F2669D106BF3";

const LOGIN = [
  0xfd,
  0xfc,
  0xfb,
  0xfa,
  0x08,
  0x00,
  0xa8,
  0x00,
  ...Buffer.from("HiLink"),
  4,
  3,
  2,
  1,
];
const LOGIN_ACK = [0xfd, 0xfc, 0xfb, 0xfa, 0x04, 0x00, 0xa8, 0x01, 0x00, 0x00, 4, 3, 2, 1];

function setup(...peripherals: readonly VirtualGattPeripheral[]) {
  const { board, sim } = createSimBoard("picow");
  const schedule = async (delayUs: number, fire: () => void) => {
    await board.hal.clock.sleep(us(delayUs));
    fire();
  };
  const air = new VirtualBleCentral({ schedule: (delayUs, fire) => void schedule(delayUs, fire) });
  for (const peripheral of peripherals) {
    air.addPeripheral(peripheral);
  }
  const central = new BleCentral(board.ble);
  const wired = { ...board, hal: { ...board.hal, bleCentral: air } };
  const program = new Program(wired, { devices: { central } });
  return { air, central, program, sim };
}

function radar(onWrite: (data: Uint8Array) => void = () => undefined): VirtualGattPeripheral {
  return {
    addr: RADAR,
    name: "HLK-LD2410_ABCD",
    rssi: -48,
    services: [
      {
        uuid: SERVICE,
        characteristics: [
          { uuid: NOTIFY, notify: true, read: false },
          { uuid: WRITE, write: true, read: false, onWrite },
        ],
      },
      { uuid: "180a", characteristics: [{ uuid: "2a24", value: Buffer.from("LD2410C") }] },
    ],
  };
}

async function connected(...peripherals: readonly VirtualGattPeripheral[]) {
  const parts = setup(radar(), ...peripherals);
  expect(await parts.central.connect(RADAR)).toEqual({ ok: true, value: undefined });
  return parts;
}

test("a scan lists every device once, up to its limit, when its time is over", async () => {
  const long = { addr: WIDI, addrType: 1, name: "ä".repeat(20) };
  const { central, sim } = setup(radar(), radar(), long);
  const all = central.scan(sec(2));
  const first = await central.scan();
  expect(first).toEqual({ ok: false, error: "busy" });
  await sim.advance(1999);
  expect(Bun.peek.status(all)).toBe("pending");
  await sim.advance(1);
  expect(await all).toEqual({
    ok: true,
    value: [
      { addr: RADAR, addrType: 0, rssi: -48, name: "HLK-LD2410_ABCD" },
      { addr: WIDI, addrType: 1, rssi: -60, name: "ä".repeat(15) },
    ],
  });
  const limited = central.scan(ms(1), 1);
  await sim.advance(1);
  expect(await limited).toMatchObject({ ok: true, value: [{ addr: RADAR }] });
  const none = central.scan(ms(1), -1);
  await sim.advance(1);
  expect(await none).toEqual({ ok: true, value: [] });
});

test("connects by address and type, and holds one link until it disconnects", async () => {
  const { central, sim } = setup(radar());
  const wrongType = central.connect(RADAR, 1, ms(500));
  await sim.advance(500);
  expect(await wrongType).toEqual({ ok: false, error: "not_connected" });
  expect(central.isConnected()).toBe(false);
  expect(await central.connect(RADAR)).toMatchObject({ ok: true });
  expect(central.isConnected()).toBe(true);
  expect(await central.connect(RADAR)).toEqual({ ok: false, error: "busy" });
  central.disconnect();
  expect(central.isConnected()).toBe(false);
  expect(await central.read("180a", "2a24", new Uint8Array(8))).toEqual({
    ok: false,
    error: "not_connected",
  });
  expect(await central.connect(RADAR)).toMatchObject({ ok: true });
});

test("disconnecting ends a pending connection attempt at once", async () => {
  const { central, sim } = setup(radar());
  const absent = central.connect(WIDI);
  await sim.advance(1);
  central.disconnect();
  const next = central.connect(RADAR);
  expect(await absent).toEqual({ ok: false, error: "not_connected" });
  expect(await next).toMatchObject({ ok: true });

  const scan = central.scan(sec(20));
  await sim.advance(10_000);
  expect(await central.scan()).toEqual({ ok: false, error: "busy" });
  central.disconnect();
  expect(await central.scan()).toEqual({ ok: false, error: "busy" });
  await sim.advance(10_000);
  expect(await scan).toMatchObject({ ok: true });
});

test.each([
  ["a short address", { addr: [1, 2, 3, 4, 5] as unknown as BleAddress }],
  ["a byte above 255", { addr: [256, 1, 2, 3, 4, 5] as const }],
  ["a negative byte", { addr: [-1, 1, 2, 3, 4, 5] as const }],
  ["a fraction", { addr: [0.5, 1, 2, 3, 4, 5] as const }],
  ["an unknown address type", { addr: RADAR, addrType: 4 }],
  ["a negative address type", { addr: RADAR, addrType: -1 }],
])("a virtual peripheral with %s is refused", (_, peripheral) => {
  expect(() => setup(peripheral)).toThrow(RangeError);
});

test("connecting with an unknown address type fails without waiting", async () => {
  const { central } = setup(radar());
  expect(await central.connect(RADAR, 4)).toEqual({ ok: false, error: "io_error" });
  expect(await central.connect(RADAR, -1)).toEqual({ ok: false, error: "io_error" });
  expect(await central.connect(RADAR)).toMatchObject({ ok: true });
});

test("a scan returns copies and never more than its limit", async () => {
  const addr: [number, number, number, number, number, number] = [1, 2, 3, 4, 5, 6];
  const { air, sim } = setup({ addr }, radar());
  const scan = async (cap: number) => {
    const found = air.scan(1, cap);
    await sim.advance(1);
    const result = await found;
    return result.ok ? result.value : [];
  };
  addr[0] = 9;
  const [first] = await scan(1);
  expect(first?.addr).toEqual([1, 2, 3, 4, 5, 6]);
  Object.assign(first?.addr ?? [], [7]);
  Object.assign(first ?? {}, { name: "changed" });
  expect(await scan(1)).toMatchObject([{ addr: [1, 2, 3, 4, 5, 6], name: "" }]);
  expect(await scan(-1)).toEqual([]);
  expect(await scan(300)).toHaveLength(2);
});

test("a stopped or reattached app leaves no link behind", async () => {
  const { air, central, program } = await connected();
  const cut = central.subscribe(SERVICE, NOTIFY, new Uint8Array(4));
  await Bun.sleep(0);
  program.stop();
  expect(air.isConnected()).toBe(false);
  expect(await cut).toEqual({ ok: false, error: "not_connected" });

  const { board } = createSimBoard("picow");
  central.attachHal({ ...board.hal, bleCentral: air });
  expect(await central.connect(RADAR)).toMatchObject({ ok: true });
  central.attachHal(board.hal);
  expect(air.isConnected()).toBe(false);
});

test("reads into the caller's buffer and reports a value that does not fit", async () => {
  const { central } = await connected();
  const buf = new Uint8Array(8);
  expect(await central.read("180A", "2a24", buf)).toEqual({ ok: true, value: 7 });
  expect(Buffer.from(buf).toString()).toBe("LD2410C\0");
  const small = new Uint8Array(3);
  expect(await central.read("180a", "2a24", small)).toEqual({
    ok: false,
    error: "buffer_overflow",
  });
  expect(Buffer.from(small).toString()).toBe("LD2");
  expect(await central.read(SERVICE, WRITE, buf)).toEqual({ ok: false, error: "io_error" });
});

test("only a write with a response learns that the peripheral refused it", async () => {
  const { central } = await connected();
  const data = Uint8Array.of(1, 2);
  expect(await central.write(SERVICE, WRITE, data)).toMatchObject({ ok: true });
  expect(await central.write(SERVICE, WRITE, data, false)).toMatchObject({ ok: true });
  expect(await central.write("180a", "2a24", data)).toEqual({ ok: false, error: "io_error" });
  expect(await central.write("180a", "2a24", data, false)).toMatchObject({ ok: true });
  const buf = new Uint8Array(8);
  expect(await central.read("180a", "2a24", buf)).toEqual({ ok: true, value: 7 });
  expect(await central.write(SERVICE, WRITE, new Uint8Array(253))).toEqual({
    ok: false,
    error: "buffer_overflow",
  });
});

test.each(["", "fff", "fff00", "zzzz", "0000fff0-0000-1000-8000-00805f9b34f", "abcd"])(
  "malformed or unknown UUID %p fails with invalid_uuid",
  async (uuid) => {
    const { central } = await connected();
    const buf = new Uint8Array(1);
    const invalid = { ok: false, error: "invalid_uuid" } as const;
    expect(await central.read(uuid, "2a24", buf)).toEqual(invalid);
    expect(await central.write(SERVICE, uuid, buf)).toEqual(invalid);
    expect(await central.subscribe(SERVICE, uuid, buf)).toEqual(invalid);
  },
);

test("a subscription ends with a notification, its timeout or the link", async () => {
  const { air, central, sim } = await connected();
  const buf = new Uint8Array(4);
  const push = (...data: number[]) => air.pushNotification(SERVICE, NOTIFY, data);
  expect(push(9)).toBe(false);

  const received = central.subscribe(SERVICE, NOTIFY, buf);
  await sim.advance(60_000);
  expect(await central.subscribe(SERVICE, NOTIFY, buf)).toEqual({ ok: false, error: "busy" });
  expect(push(1, 2, 3)).toBe(true);
  expect(push(4)).toBe(false);
  expect(await received).toEqual({ ok: true, value: 3 });
  expect([...buf]).toEqual([1, 2, 3, 0]);

  const overflow = central.subscribe(SERVICE, NOTIFY, buf);
  await sim.advance(1);
  push(5, 6, 7, 8, 9);
  expect(await overflow).toEqual({ ok: false, error: "buffer_overflow" });
  expect([...buf]).toEqual([5, 6, 7, 8]);

  const late = central.subscribe(SERVICE, NOTIFY, buf, ms(100));
  await sim.advance(101);
  expect(await late).toEqual({ ok: false, error: "io_error" });

  const cut = central.subscribe(SERVICE, NOTIFY, buf, ms(100));
  await sim.advance(1);
  central.disconnect();
  expect(await cut).toEqual({ ok: false, error: "not_connected" });
  await central.connect(RADAR);
  expect(await central.subscribe(SERVICE, WRITE, buf)).toEqual({ ok: false, error: "io_error" });
});

test("without a central in the HAL every operation fails", async () => {
  const { board } = createSimBoard("picow");
  const central = new BleCentral(board.ble);
  central.attachHal(createSimBoard("pico").board.hal);
  const failed = { ok: false, error: "init_failed" } as const;
  expect(await central.scan()).toEqual(failed);
  expect(await central.connect(RADAR)).toEqual(failed);
  expect(await central.read(SERVICE, WRITE, new Uint8Array(1))).toEqual(failed);
  expect(central.isConnected()).toBe(false);
});

test("an LD2410C app logs in while another task waits for the acknowledgement", async () => {
  const { air, central, program, sim } = setup();
  const written: number[][] = [];
  const login = (data: Uint8Array) => {
    written.push([...data]);
    air.pushNotification(SERVICE, NOTIFY, LOGIN_ACK);
  };
  air.addPeripheral(radar(login));
  const ack = new Uint8Array(32);
  const events: string[] = [];
  program.spawn(async () => {
    const devices = await central.scan(sec(1));
    const [found] = devices.ok ? devices.value : [];
    if (found?.name.startsWith("HLK-LD2410") !== true) return;
    await central.connect(found.addr, found.addrType);
    program.spawn(async () => {
      const reply = await central.subscribe(SERVICE, NOTIFY, ack, sec(1));
      events.push(reply.ok ? `ack ${ack[8]} of ${reply.value} bytes` : reply.error);
    });
    await sleep(ms(50));
    const sent = await central.write(SERVICE, WRITE, Uint8Array.from(LOGIN), false);
    events.push(sent.ok ? "sent" : sent.error);
  });
  await sim.advance(2000);
  expect(written).toEqual([LOGIN]);
  expect(events.toSorted()).toEqual(["ack 0 of 14 bytes", "sent"]);
  program.stop();
});

test("a BLE-MIDI host receives notes from a WIDI Master", async () => {
  const { air, central, program, sim } = setup({
    addr: WIDI,
    addrType: 1,
    name: "WIDI Master",
    services: [
      { uuid: MIDI_SERVICE, characteristics: [{ uuid: MIDI_IO, notify: true, write: true }] },
    ],
  });
  const notes: number[] = [];
  program.spawn(async () => {
    await central.connect(WIDI, 1);
    const packet = new Uint8Array(20);
    while (central.isConnected()) {
      const received = await central.subscribe(MIDI_SERVICE, MIDI_IO.toLowerCase(), packet);
      if (received.ok) notes.push(packet[3] ?? 0);
    }
  });
  for (const note of [60, 64, 67]) {
    await sim.advance(10);
    expect(air.pushNotification(MIDI_SERVICE, MIDI_IO, [0x80, 0x80, 0x90, note, 100])).toBe(true);
  }
  await sim.advance(10);
  central.disconnect();
  await sim.advance(10);
  expect(notes).toEqual([60, 64, 67]);
  await program.waitIdle();
  program.stop();
});
