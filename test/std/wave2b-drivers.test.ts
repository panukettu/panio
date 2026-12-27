import { expect, test } from "bun:test";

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
  expect(await sink.requestPps(8, 28100)).toEqual(err("invalid"));
  expect(await sink.requestFixed(2)).toEqual(err("invalid"));
});

test.each([
  [2, "invalid"],
  [3, "failed"],
  [4, "not_supported"],
  [0, "timeout"],
] as const)("AP33772S result %i is surfaced", async (result, error) => {
  const { board, options, sim } = attach(new VirtualAP33772S({ result }));
  const sink = new AP33772S(board.i2c0, options);
  sink.attachHal(board.hal);
  const pending = sink.requestFixed(1);
  await sim.advance(1000);
  expect(await pending).toEqual(err(error));
});

const pdos = [
  { voltageMv: 5000, currentMa: 3000 },
  { voltageMv: 9000, currentMa: 2000 },
] as const;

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
  test(`${Driver.name} samples signed currents, voltage, and operating mode`, async () => {
    const sample = {
      batteryMv: 12345,
      batteryMa: 1843,
      busMv: 20000,
      busMa: -999,
      charging: true,
      discharging: false,
      fastCharge: true,
    };
    const model = new Chip(sample);
    const { board, options } = attach(model);
    const charger = new Driver(board.i2c0, options);
    charger.attachHal(board.hal);
    expect(await charger.read()).toEqual(ok(sample));
    model.setReading({ charging: false, discharging: true, fastCharge: false, batteryMa: -32768 });
    expect(await charger.read()).toEqual(
      ok({
        ...sample,
        charging: false,
        discharging: Driver !== IP2363,
        fastCharge: false,
        batteryMa: -32768,
      }),
    );
  });
}
test("optional INT wakes before the first transaction and bus errors propagate", async () => {
  const mock = new MockHal();
  const { i2c0, pins } = createBoard(mock.hal, 2);
  const charger = new IP2368(i2c0, { sda: pins.GP4, scl: pins.GP5, intPin: pins.GP6 });
  mock.i2cFault = "nack";
  charger.attachHal(mock.hal);
  const pending = charger.read();
  await mock.advance(1);
  expect(mock.level(pins.GP6)).toBe(true);
  await mock.advance(100);
  expect(mock.gpioModes.get(6)).toBe("input");
  expect(await pending).toEqual(err("nack"));
});

test("SW2303 reports ADC quantization, protocol and offline transitions without unlocking writes", async () => {
  const model = new VirtualSW2303({ busMv: 9000, busMa: 1002.5, protocol: 7 });
  const { board, options } = attach(model);
  const charger = new SW2303(board.i2c0, options);
  charger.attachHal(board.hal);
  expect(await charger.read()).toEqual(ok({ busMv: 9000, busMa: 1002, protocol: 7, online: true }));
  model.setReading({ busMv: 0, busMa: 0, protocol: 0 });
  expect(await charger.read()).toEqual(ok({ busMv: 0, busMa: 0, protocol: 0, online: false }));
});
