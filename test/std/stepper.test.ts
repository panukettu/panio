import { expect, test } from "bun:test";

import { type StepperConfig, createPin, err, ok } from "@0xp/panio/hal";

import { getBoard } from "#boards";

import { VirtualHardware } from "../../packages/hal-sim/src/hal.ts";
import { VirtualStepper } from "../../packages/hal-sim/src/stepper.ts";
import { Stepper, type StepperOptions } from "../../packages/std/src/stepper.ts";

function pin(id: number) {
  return createPin(id, `GP${id}`, ["gpio"]);
}

const step = pin(2);
const dir = pin(3);
const enable = pin(4);
const config: StepperConfig = { stepPin: step, dirPin: dir, invertDir: false, invertEnable: false };
const success = ok(undefined);

function setup(options: StepperOptions = {}) {
  const hardware = new VirtualHardware(getBoard("pico"), {});
  const { clock, hal } = hardware;
  const stepper = new VirtualStepper(clock, hal.gpio, hardware.pins);
  const motor = new Stepper(step, dir, options);
  const boardHal = { ...hal, stepper };
  motor.attachHal(boardHal);
  return { clock, hal: boardHal, motor, gpio: hal.gpio };
}

test("relative moves emit 2 µs pulses, reverse DIR and count signed steps at the requested rate", async () => {
  const { motor, clock, gpio } = setup({ maxSpeed: 500 });
  const forward = motor.move(3);
  expect(gpio.read(dir)).toBe(true);
  await clock.advanceUs(1999);
  expect(motor.position()).toBe(0);
  expect(gpio.read(step)).toBe(false);
  await clock.advanceUs(1);
  expect(gpio.read(step)).toBe(true);
  expect(motor.position()).toBe(1);
  await clock.advanceUs(2);
  expect(gpio.read(step)).toBe(false);
  await clock.advanceUs(3999);
  expect(gpio.read(step)).toBe(true);
  expect(await motor.move(0)).toEqual(err("busy"));
  await clock.advanceUs(1);
  expect(await forward).toEqual(success);
  expect(gpio.read(step)).toBe(false);
  expect(motor.position()).toBe(3);
  const reverse = motor.move(-5, { maxSpeed: 1000 });
  expect(gpio.read(dir)).toBe(false);
  await clock.advanceUs(5002);
  expect(await reverse).toEqual(success);
  expect(motor.position()).toBe(-2);
});

test("moveTo uses the current origin and only overrides defaults for one move", async () => {
  const { motor, clock } = setup({ maxSpeed: 100, acceleration: 800, stepsPerRev: 400 });
  expect(motor.stepsPerRev).toBe(400);
  motor.setPosition(12);
  const reverse = motor.moveTo(9, { acceleration: 0 });
  await clock.advanceUs(30_002);
  expect(await reverse).toEqual(success);
  expect(motor.position()).toBe(9);
  const forward = motor.moveTo(12);
  await clock.advanceUs(49_999);
  expect(motor.position()).toBe(9);
  await clock.advanceUs(1);
  expect(motor.position()).toBe(10);
  await clock.advanceUs(20_710);
  expect(motor.position()).toBe(10);
  await clock.advanceUs(1);
  expect(motor.position()).toBe(11);
  await clock.advanceUs(50_002);
  expect(await forward).toEqual(success);
  expect(motor.position()).toBe(12);
});

test.each([
  [0, NaN],
  [0, 1.5],
  [0x7fff_ffff, 0x8000_0000],
  [-0x8000_0000, 0x7fff_ffff],
  [0x7fff_ffff, -0x8000_0000],
  [0, -0x8000_0000],
])("moveTo from %p to %p rejects invalid targets and excessive travel", async (origin, target) => {
  const { motor, clock } = setup();
  motor.setPosition(origin);
  const result = motor.moveTo(target);
  await clock.advanceUs(1002);
  motor.stop();
  expect(await result).toEqual(err("invalid"));
  expect(motor.position()).toBe(origin);
});

test.each([false, true])("enable and direction respect inversion = %p", async (invert) => {
  const { motor, gpio, clock } = setup({ enable, invertDir: invert, invertEnable: invert });
  expect(gpio.read(enable)).toBe(invert);
  motor.enable();
  expect(gpio.read(enable)).toBe(!invert);
  const reverse = motor.move(-1);
  expect(gpio.read(dir)).toBe(invert);
  await clock.advanceUs(1002);
  expect(await reverse).toEqual(success);
  motor.disable();
  expect(gpio.read(enable)).toBe(invert);
});

test.each(["m5stickc-plus2", "esp32"] as const)(
  "%s rejects unavailable outputs before changing any pins",
  (board) => {
    const { clock, hal, pins, events } = new VirtualHardware(getBoard(board), {});
    const stepper = new VirtualStepper(clock, hal.gpio, pins);
    const changes: number[] = [];
    events.subscribe((event) => {
      if (event.type === "pin_change") changes.push(event.pinId);
    });
    const invalid = err("invalid" as const);
    expect(stepper.configure(0, { ...config, stepPin: pin(99) })).toEqual(invalid);
    expect(stepper.configure(0, { ...config, dirPin: pin(34) })).toEqual(invalid);
    expect(stepper.configure(0, { ...config, enablePin: pin(39) })).toEqual(invalid);
    if (board === "m5stickc-plus2") {
      expect(stepper.configure(0, { ...config, enablePin: enable })).toEqual(invalid);
      expect(hal.gpio.read(enable)).toBe(true);
    }
    expect(changes).toEqual([]);
    if (board === "esp32") {
      expect(stepper.configure(0, { ...config, enablePin: enable })).toEqual(success);
    }
  },
);

test("busy moves and reconfiguration leave the original move intact", async () => {
  const { motor, clock, hal } = setup();
  const first = motor.move(8);
  await clock.advanceUs(3002);
  expect(await motor.moveTo(-2)).toEqual(err("busy"));
  expect(hal.stepper.configure(0, config)).toEqual(err("busy"));
  expect(motor.position()).toBe(3);
  await clock.advanceUs(5000);
  expect(await first).toEqual(success);
  expect(motor.position()).toBe(8);
});

test("an immediate stop completes the move and cancels its pending pulse across restart", async () => {
  const { motor, clock } = setup();
  const forward = motor.move(100);
  await clock.advanceUs(2700);
  motor.stop(false);
  expect(await forward).toEqual(success);
  expect(motor.position()).toBe(2);
  const reverse = motor.move(-2, { maxSpeed: 100 });
  await clock.advanceUs(9999);
  expect(motor.position()).toBe(2);
  await clock.advanceUs(10_003);
  expect(await reverse).toEqual(success);
  expect(motor.position()).toBe(0);
});

test("stopping during a pulse immediately releases STEP and cancels its falling edge", async () => {
  const { motor, clock, gpio } = setup();
  const moving = motor.move(2);
  await clock.advanceUs(1000);
  expect(gpio.read(step)).toBe(true);
  motor.stop(false);
  expect(gpio.read(step)).toBe(false);
  expect(await moving).toEqual(success);
  gpio.write(step, true);
  await clock.advanceUs(2);
  expect(gpio.read(step)).toBe(true);
});

test("detaching on the final pulse lets the next axis reuse STEP as DIR", async () => {
  const { motor, clock, gpio, hal } = setup();
  const moving = motor.move(1);
  await clock.advanceUs(1001);
  expect(gpio.read(step)).toBe(true);
  motor.detachHal();
  expect(gpio.read(step)).toBe(false);
  expect(await moving).toEqual(success);
  const next = new Stepper(dir, step);
  next.attachHal(hal);
  const forward = next.move(1);
  await clock.advanceUs(1002);
  expect(gpio.read(step)).toBe(true);
  expect(await forward).toEqual(success);
});

test("smooth stop mirrors the completed ramp, replacing the pending shorter interval", async () => {
  const { motor, clock } = setup({ maxSpeed: 600, acceleration: 800 });
  const moving = motor.move(-2000);
  await clock.advanceUs(70_711);
  expect(motor.position()).toBe(-2);
  motor.stop(true);
  await clock.advanceUs(20_710);
  expect(motor.position()).toBe(-2);
  motor.stop(true);
  await clock.advanceUs(1);
  expect(motor.position()).toBe(-3);
  expect(await motor.move(1)).toEqual(err("busy"));
  await clock.advanceUs(50_002);
  expect(await moving).toEqual(success);
  expect(motor.position()).toBe(-4);
});

test("a smooth stop at cruise brakes for the acceleration distance", async () => {
  const { motor, clock } = setup({ maxSpeed: 100, acceleration: 2500 });
  const moving = motor.move(100);
  await clock.advanceUs(70_002);
  expect(motor.position()).toBe(5);
  motor.stop(true);
  await clock.advanceUs(40_002);
  expect(await moving).toEqual(success);
  expect(motor.position()).toBe(7);
});

test("smooth stop before the first step or without acceleration completes immediately", async () => {
  const { motor, clock } = setup();
  const pending = motor.move(100, { acceleration: 800 });
  motor.stop(true);
  expect(await pending).toEqual(success);
  const cruise = motor.move(100);
  await clock.advanceUs(3002);
  motor.stop(true);
  expect(await cruise).toEqual(success);
  await clock.advanceUs(100_000);
  expect(motor.position()).toBe(3);
});

test("zero steps complete immediately and rejected starts leave STEP idle", async () => {
  const { motor, hal, clock, gpio } = setup();
  motor.setPosition(20);
  expect(await motor.moveTo(20)).toEqual(success);
  expect(await motor.move(1, { maxSpeed: 0 })).toEqual(err("invalid"));
  expect(await motor.move(-1, { maxSpeed: 100_001 })).toEqual(err("invalid"));
  expect(hal.stepper.configure(4, config)).toEqual(err("invalid"));
  expect(await hal.stepper.move(2, 1, 100, 0)).toEqual(err("invalid"));
  await clock.advanceUs(1_000_000);
  expect(motor.position()).toBe(20);
  expect(gpio.read(step)).toBe(false);
});

test("positions wrap as signed 32-bit pulse counters", async () => {
  const { motor, clock } = setup();
  motor.setPosition(0x7fff_ffff);
  const forward = motor.move(1, { maxSpeed: 100_000 });
  await clock.advanceUs(12);
  expect(await forward).toEqual(success);
  expect(motor.position()).toBe(-0x8000_0000);
  expect(await motor.moveTo(-0x8000_0000)).toEqual(success);
});

test("four axes share a board, and detaching releases only the owner's slot", async () => {
  const { motor, hal, clock, gpio } = setup({ enable });
  const axes = [
    new Stepper(pin(6), pin(7)),
    new Stepper(pin(8), pin(9)),
    new Stepper(pin(10), pin(11)),
    new Stepper(pin(12), pin(13)),
  ] as const;
  for (const axis of axes) axis.attachHal(hal);
  const [a, b, c, extra] = axes;
  motor.enable();
  const moves = [motor.move(50), a.move(-6), b.move(3), c.move(-2)];
  expect(await extra.move(1)).toEqual(err("busy"));
  await clock.advanceUs(1500);
  motor.detachHal();
  expect(gpio.read(enable)).toBe(false);
  expect(await motor.move(1)).toEqual(err("invalid"));
  extra.attachHal(hal);
  moves.push(extra.move(4));
  await clock.advanceUs(5000);
  expect(await Promise.all(moves)).toEqual(moves.map(() => success));
  expect(axes.map((axis) => axis.position())).toEqual([-6, 3, -2, 4]);
});
