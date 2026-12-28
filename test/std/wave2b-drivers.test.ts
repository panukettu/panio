import { expect, spyOn, test } from "bun:test";

import { ok, err } from "@0xp/panio/hal";
import { type VirtualI2cDevice, createSimBoard } from "@0xp/panio/hal-sim";

import { VirtualAP33772S } from "../../packages/hal-sim/src/devices/ap33772s.ts";
import {
  VirtualIP2368,
  VirtualIP2366,
  VirtualIP2363,
  VirtualIP2369,
  VirtualSW2303,
} from "../../packages/hal-sim/src/devices/chargers.ts";
import { VirtualFUSB302 } from "../../packages/hal-sim/src/devices/fusb302.ts";
import { AP33772S } from "../../packages/std/src/drivers/ap33772s.ts";
import { IP2368, IP2366, IP2363, IP2369, SW2303 } from "../../packages/std/src/drivers/chargers.ts";
import { FUSB302 } from "../../packages/std/src/drivers/fusb302.ts";
import { MockHal, createBoard } from "./mock-hal.ts";

function attach(device: VirtualI2cDevice) {
  const { board, sim } = createSimBoard("pico");
  sim.attachI2c(0, device);
  return { board, sim, options: { sda: sim.pin("GP4"), scl: sim.pin("GP5") } };
}

function mockBus() {
  const mock = new MockHal();
  const { i2c0, pins } = createBoard(mock.hal, 2);
  return { mock, i2c0, options: { sda: pins.GP4, scl: pins.GP5 }, intPin: pins.GP6 };
}

test("AP33772S reads sparse SPR/EPR entries and polls fixed and programmable requests", async () => {
  const model = new VirtualAP33772S({
    pdos: [0x8032, 0x805a, 0xc0d2, 0, 0, 0, 0, 0x808c],
    voltageMv: 5040,
    currentMa: 1200,
    tempC: 37,
    busyPolls: 2,
  });
  const { board, sim, options } = attach(model);
  const sink = new AP33772S(board.i2c0, options);
  sink.attachHal(board.hal);
  expect(await sink.readStatus()).toEqual(
    ok({ voltageMv: 5040, currentMa: 1200, tempC: 37, ready: true, newPdo: true }),
  );
  expect(await sink.readPdoCount()).toEqual(ok(4));
  const fixed = sink.requestFixed(2, 7);
  await sim.advance(20);
  expect(await fixed).toEqual(ok(undefined));
  expect(model.lastRequest).toBe(0x2700);
  const pps = sink.requestPps(3, 8400);
  await sim.advance(20);
  expect(await pps).toEqual(ok(undefined));
  expect(model.lastRequest).toBe(0x3f54);
  expect(await sink.readStatus()).toEqual(
    ok({ voltageMv: 8400, currentMa: 1200, tempC: 37, ready: true, newPdo: false }),
  );
  expect(await sink.requestFixed(14)).toEqual(err("invalid"));
  expect(await sink.requestPps(3, 26000)).toEqual(err("invalid"));
  sink.detachHal();
  expect(await sink.readPdoCount()).toEqual(err("bus_error"));
});

test("AP33772S uses 200 mV EPR steps and rejects unsupported requests", async () => {
  const model = new VirtualAP33772S({ address: 0x53, pdos: [0x8032, 0, 0, 0, 0, 0, 0, 0xc08c] });
  const { board, options } = attach(model);
  const sink = new AP33772S(board.i2c0, { ...options, address: 0x53 });
  sink.attachHal(board.hal);
  expect(await sink.requestPps(8, 28000, 5)).toEqual(ok(undefined));
  expect(model.lastRequest).toBe(0x858c);
  const reads = spyOn(board.hal.i2c, "writeRead");
  expect(await sink.readStatus()).toEqual(
    ok({ voltageMv: 28000, currentMa: 0, tempC: 25, ready: true, newPdo: false }),
  );
  expect(reads.mock.calls.map(([, , tx, rx]) => [tx[0], rx.length])).toEqual([
    [1, 1],
    [0x11, 2],
    [0x12, 1],
    [0x13, 1],
  ]);
  expect(await sink.requestPps(8, 28100)).toEqual(err("invalid"));
  expect(await sink.requestFixed(2)).toEqual(err("invalid"));
});

test.each([
  [2, "invalid"],
  [3, "not_supported"],
  [4, "failed"],
  [0, "timeout"],
] as const)("AP33772S result %i is surfaced", async (result, error) => {
  const { board, options, sim } = attach(new VirtualAP33772S({ result }));
  const sink = new AP33772S(board.i2c0, options);
  sink.attachHal(board.hal);
  const pending = sink.requestFixed(1);
  await sim.advance(1000);
  expect(await pending).toEqual(err(error));
});

test("AP33772S ignores stale results until READY and masks the busy and success codes", async () => {
  const { mock, i2c0, options } = mockBus();
  const sink = new AP33772S(i2c0, options);
  sink.attachHal(mock.hal);
  mock.i2cRegisters[0x33] = 4;
  const pending = sink.requestFixed(1);
  await mock.advance(4);
  mock.i2cRegisters[1] = 2;
  mock.i2cRegisters[0x33] = 0xf8;
  await mock.advance(5);
  mock.i2cRegisters[0x33] = 0xf9;
  await mock.advance(5);
  expect(await pending).toEqual(ok(undefined));
});

const pdos = [
  { voltageMv: 5000, currentMa: 3000 },
  { voltageMv: 9000, currentMa: 2000 },
] as const;

test.each([0x90, 0x9f, 0x81])(
  "FUSB302 checks the device family at alternate addresses (%i)",
  async (id) => {
    const { mock, i2c0, options } = mockBus();
    const phy = new FUSB302(i2c0, { ...options, address: 0x25 });
    phy.attachHal(mock.hal);
    mock.i2cRegisters[1] = id;
    expect(await phy.init()).toEqual(id === 0x81 ? err("wrong_chip_id") : ok(undefined));
  },
);

test.each([
  [0x00, 0xe0, 0x11],
  [0x10, 0x00, 0x11],
  [0x10, 0xe0, 0x91],
] as const)(
  "FUSB302 flushes a corrupt packet (status %i, token %i, header %i)",
  async (status, token, header) => {
    const { mock, i2c0, options } = mockBus();
    const phy = new FUSB302(i2c0, options);
    phy.attachHal(mock.hal);
    mock.i2cRegisters[0x40] = status;
    mock.i2cRegisters.set([token, 0x61, header], 0x43);
    expect(await phy.readCapabilities()).toEqual(err("framing"));
    expect(mock.i2cWrites).toEqual([{ address: 0x22, data: [7, 4] }]);
  },
);

async function connectedPhy() {
  const model = new VirtualFUSB302();
  const { board, sim, options } = attach(model);
  const phy = new FUSB302(board.i2c0, options);
  phy.attachHal(board.hal);
  await phy.init();
  const cc = phy.detectCc();
  await sim.advance(5);
  await cc;
  return { phy, model, board, sim };
}

test("FUSB302 redetection discards pending advertisements before enabling the selected CC", async () => {
  const { phy, model, sim } = await connectedPhy();
  model.setPdos([pdos[1]]);
  const detect = phy.detectCc();
  await sim.advance(5);
  expect(await detect).toEqual(ok(1));
  expect(await phy.readCapabilities()).toEqual(ok([{ index: 1, ...pdos[1] }]));
  const extra = phy.readCapabilities();
  await sim.advance(1000);
  expect(await extra).toEqual(err("timeout"));
});

test.each(["init", "request"])(
  "detached FUSB302 %s cannot change the next message ID",
  async (operation) => {
    const { phy, model, board } = await connectedPhy();
    await phy.readCapabilities();
    expect(await phy.requestPdo(1, 500)).toEqual(ok(undefined));
    const mock = new MockHal();
    phy.attachHal(mock.hal);
    spyOn(mock.hal.i2c, "writeRead").mockImplementationOnce(async (_bus, _address, _data, into) => {
      phy.attachHal(board.hal);
      into[0] = 0x91;
      return ok(undefined);
    });
    spyOn(mock.hal.i2c, "write").mockImplementationOnce(async () => {
      phy.attachHal(board.hal);
      return ok(undefined);
    });
    const stale = operation === "init" ? phy.init() : phy.requestPdo(1, 500);
    expect(await stale).toEqual(err("bus_error"));
    expect(await phy.requestPdo(1, 500)).toEqual(ok(undefined));
    expect(model.lastRequest?.messageId).toBe(1);
  },
);

test.each([1, 2, 0] as const)(
  "FUSB302 detects CC %i and negotiates fixed source capabilities",
  async (cc) => {
    const model = new VirtualFUSB302({ cc, pdos });
    const { board, sim, options } = attach(model);
    const phy = new FUSB302(board.i2c0, options);
    phy.attachHal(board.hal);
    expect(await phy.init()).toEqual(ok(undefined));
    const detect = phy.detectCc();
    await sim.advance(5);
    expect(await detect).toEqual(ok(cc));
    if (cc === 0) {
      const disconnected = phy.readCapabilities();
      await sim.advance(1000);
      expect(await disconnected).toEqual(err("timeout"));
      return;
    }
    expect(await phy.readCapabilities()).toEqual(
      ok([
        { index: 1, ...pdos[0] },
        { index: 2, ...pdos[1] },
      ]),
    );
    expect(await phy.requestPdo(0, 1000)).toEqual(err("invalid"));
    expect(await phy.requestPdo(2, 1500)).toEqual(ok(undefined));
    expect(model.lastRequest).toEqual({ index: 2, maxCurrentMa: 1500, messageId: 0 });
    expect(await phy.requestPdo(2, 2500)).toEqual(err("rejected"));
    expect(model.lastRequest?.messageId).toBe(1);
  },
);

test("FUSB302 requires PS_RDY even after Accept", async () => {
  const { board, sim, options } = attach(new VirtualFUSB302({ cc: 1, pdos, powerReady: false }));
  const phy = new FUSB302(board.i2c0, options);
  phy.attachHal(board.hal);
  await phy.init();
  const cc = phy.detectCc();
  await sim.advance(5);
  await cc;
  await phy.readCapabilities();
  const pending = phy.requestPdo(1, 1000);
  await sim.advance(1000);
  expect(await pending).toEqual(err("timeout"));
});

const family = [
  [IP2368, VirtualIP2368],
  [IP2366, VirtualIP2366],
  [IP2363, VirtualIP2363],
  [IP2369, VirtualIP2369],
] as const;
for (const [Driver, Chip] of family) {
  test(`${Driver.name} reads unsigned current magnitudes low byte first`, async () => {
    const sample = {
      batteryMv: 12345,
      batteryMa: 1843,
      busMv: 20000,
      busMa: 64537,
      charging: true,
      discharging: false,
      fastCharge: true,
    };
    const model = new Chip(sample);
    const { board, options } = attach(model);
    const charger = new Driver(board.i2c0, options);
    charger.attachHal(board.hal);
    const reads = spyOn(board.hal.i2c, "writeRead");
    expect(await charger.read()).toEqual(ok(sample));
    expect(reads.mock.calls.map(([, , tx, rx]) => [tx[0], rx.length])).toEqual(
      [0x31, 0x32, 0x50, 0x51, 0x52, 0x53, 0x6e, 0x6f, 0x70, 0x71].map((reg) => [reg, 1]),
    );
    model.setReading({ charging: false, discharging: true, fastCharge: false, batteryMa: 65535 });
    expect(await charger.read()).toEqual(
      ok({
        ...sample,
        charging: false,
        discharging: Driver !== IP2363,
        fastCharge: false,
        batteryMa: 65535,
      }),
    );
  });
}
test("optional INT wakes before the first transaction and bus errors propagate", async () => {
  const { mock, i2c0, options, intPin } = mockBus();
  const charger = new IP2368(i2c0, { ...options, intPin });
  mock.i2cFault = "nack";
  charger.attachHal(mock.hal);
  const pending = charger.read();
  await mock.advance(1);
  expect(mock.level(intPin)).toBe(true);
  await mock.advance(100);
  expect(mock.gpioModes.get(intPin.id)).toBe("input");
  expect(await pending).toEqual(err("nack"));
});

for (const Driver of [IP2368, IP2363]) {
  const high = Driver === IP2368;
  test(`${Driver.name} skips the wake pulse with INT ${high ? "high" : "low"}`, async () => {
    const { mock, i2c0, options, intPin } = mockBus();
    const charger = new Driver(i2c0, { ...options, intPin });
    charger.attachHal(mock.hal);
    await mock.drive(intPin, high);
    const pulse = spyOn(mock.hal.gpio, "write");
    const pending = charger.read();
    await mock.advance(100);
    expect((await pending).ok).toBe(true);
    expect(pulse).not.toHaveBeenCalled();
    expect(mock.gpioModes.get(intPin.id)).toBe(high ? "input" : undefined);
  });
}

test("a detached INT wake leaves the pin under its new owner's control", async () => {
  const { mock, i2c0, options, intPin } = mockBus();
  const charger = new IP2366(i2c0, { ...options, intPin });
  charger.attachHal(mock.hal);
  const pending = charger.read();
  await mock.advance(1);
  charger.detachHal();
  mock.hal.gpio.configure(intPin, "output");
  await mock.advance(100);
  expect(await pending).toEqual(err("bus_error"));
  expect(mock.gpioModes.get(intPin.id)).toBe("output");
});

test("SW2303 samples version, protocol, and independent 8-bit ADCs", async () => {
  const model = new VirtualSW2303({ busMv: 9040, busMa: 1002.5, protocol: 0xf7 });
  const { board, options } = attach(model);
  const charger = new SW2303(board.i2c0, options);
  charger.attachHal(board.hal);
  const reads = spyOn(board.hal.i2c, "writeRead");
  const writes = spyOn(board.hal.i2c, "write");
  expect(await charger.read()).toEqual(ok({ busMv: 9000, busMa: 1000, protocol: 7, online: true }));
  expect(reads.mock.calls.map(([, , tx, rx]) => [tx[0], rx.length])).toEqual([
    [1, 1],
    [6, 1],
    [0x31, 1],
    [0x33, 1],
  ]);
  model.setReading({ busMv: 0, busMa: 0, protocol: 0 });
  expect(await charger.read()).toEqual(ok({ busMv: 0, busMa: 0, protocol: 0, online: true }));
  expect(writes).not.toHaveBeenCalled();
});

test("SW2303 reports a missing chip version even with VBUS present", async () => {
  const { board, options } = attach(new VirtualSW2303({ version: 0, busMv: 12000 }));
  const charger = new SW2303(board.i2c0, options);
  charger.attachHal(board.hal);
  expect(await charger.read()).toEqual(ok({ busMv: 12000, busMa: 0, protocol: 0, online: false }));
});
