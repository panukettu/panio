import { describe, expect, test } from "bun:test";

import { type BoardHandle, type BoardId, type GpioEdge, hz, ok, us } from "@0xp/panio/hal";
import {
  type SimController,
  type SimEvent,
  VirtualBME280,
  VirtualSSD1306,
  VirtualST7789,
  createSimBoard,
} from "@0xp/panio/hal-sim";
import { Program, log, ms, sleep } from "@0xp/panio/std/core";
import { BME280 } from "@0xp/panio/std/drivers/bme280";
import { SSD1306 } from "@0xp/panio/std/drivers/ssd1306";
import { ST7789 } from "@0xp/panio/std/drivers/st7789";
import { Canvas, rgb565 } from "@0xp/panio/std/gfx";
import { Button } from "@0xp/panio/std/input";
import { Led, NeoPixel } from "@0xp/panio/std/led";

import { BOARDS, BOARD_IDS } from "#boards";

type EventOf<T extends SimEvent["type"]> = Extract<SimEvent, { type: T }>;

function record<T extends SimEvent["type"]>(sim: SimController, type: T): EventOf<T>[] {
  const events: EventOf<T>[] = [];
  const isWanted = (event: SimEvent): event is EventOf<T> => event.type === type;
  sim.subscribe((event) => {
    if (isWanted(event)) {
      events.push(event);
    }
  });
  return events;
}

function pinState(sim: SimController, name: string) {
  const { id } = sim.pin(name);
  return sim.snapshot().pins.find((pin) => pin.id === id);
}

async function hostDelay(durationMs: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, durationMs);
  });
}

describe("spec-v0 app", () => {
  test("draws, blinks and pauses on a button press in under 50 ms", async () => {
    const startedAt = performance.now();
    const { board, sim } = createSimBoard("pico");
    const frames = record(sim, "display_frame");
    sim.attachI2c(0, new VirtualSSD1306());
    const program = new Program(board, {
      state: { ledOn: false, blinking: true },
      devices: {
        oled: new SSD1306(board.i2c0, {
          sda: sim.pin("GP4"),
          scl: sim.pin("GP5"),
          width: 128,
          height: 64,
        }),
        btn: new Button(sim.pin("GP15"), { pull: "up", debounceMs: 25 }),
        led: new Led(sim.pin("LED")),
      },
    });
    program.on(program.devices.btn.press, () => {
      program.state.blinking = !program.state.blinking;
      log("toggled");
    });
    program.every(ms(500), () => {
      if (program.state.blinking) {
        program.state.ledOn = !program.state.ledOn;
      }
    });
    program.watch("ledOn", (ledOn) => {
      if (ledOn) program.devices.led.on();
      else program.devices.led.off();
    });
    program.spawn(async () => {
      const { oled } = program.devices;
      await oled.init();
      oled.canvas.clear();
      oled.canvas.text(8, 28, "Hello world!");
      await oled.flush();
      await sleep(ms(100));
    });

    const ledAfter = async (durationMs: number) => {
      await sim.advance(durationMs);
      return pinState(sim, "LED")?.level;
    };
    expect(await ledAfter(499)).toBe(false);
    expect(await ledAfter(1)).toBe(true);
    expect(await ledAfter(500)).toBe(false);
    expect(await ledAfter(500)).toBe(true);

    sim.pulsePin("GP15", false, 40);
    expect(await ledAfter(499)).toBe(true);
    expect(await ledAfter(1001)).toBe(true);
    expect(pinState(sim, "GP15")?.level).toBe(true);
    expect(sim.snapshot().logs).toEqual([{ timestampMs: 1500, message: "toggled" }]);
    program.stop();
    sim.dispose();
    expect(performance.now() - startedAt).toBeLessThan(50);

    const hello = new Canvas(128, 64, "mono1");
    hello.text(8, 28, "Hello world!");
    expect(hello.raw().some((byte) => byte !== 0)).toBe(true);
    expect(frames.at(-1)).toMatchObject({
      deviceId: "i2c0:0x3c",
      format: "mono1",
      width: 128,
      height: 64,
      pixels: hello.raw(),
      displayOn: true,
      contrast: 0xcf,
      inverted: false,
    });
  });
});

describe("VirtualSSD1306", () => {
  test("shows a centered 64x48 panel once per flush", async () => {
    const { board, sim } = createSimBoard("esp32-c3");
    sim.attachI2c(0, new VirtualSSD1306({ address: 0x3d, width: 64, height: 48 }));
    const oled = new SSD1306(board.i2c0, {
      sda: sim.pin("GPIO4"),
      scl: sim.pin("GPIO5"),
      address: 0x3d,
      width: 64,
      height: 48,
    });
    oled.attachHal(board.hal);
    await oled.init();
    const frames = record(sim, "display_frame");

    for (const label of ["first", "second"]) {
      oled.canvas.clear();
      oled.canvas.rect(0, 0, 64, 48);
      oled.canvas.text(4, 20, label);
      expect(await oled.flush()).toEqual(ok(undefined));
      expect(frames.splice(0)).toEqual([
        expect.objectContaining({ width: 64, height: 48, pixels: oled.canvas.raw().slice() }),
      ]);
    }

    await oled.setContrast(0x10);
    await oled.setDisplayOn(false);
    await oled.setDisplayOn(true);
    expect(frames.map(({ displayOn }) => displayOn)).toEqual([true, false, true]);
    expect(frames).toEqual(Array(3).fill(expect.objectContaining({ contrast: 0x10 })));
  });

  test("keeps commands apart whose arguments arrive in separate transactions", async () => {
    const { board, sim } = createSimBoard("pico");
    sim.attachI2c(1, new VirtualSSD1306());
    const frames = record(sim, "display_frame");
    for (const byte of [0x81, 0xaf, 0xa7, 0xd5, 0xae, 0xaf]) {
      await board.hal.i2c.write(board.i2c1, 0x3c, Uint8Array.of(0x00, byte));
    }
    expect(frames).toMatchObject([
      { contrast: 0xaf, inverted: false, displayOn: false },
      { contrast: 0xaf, inverted: true, displayOn: false },
      { contrast: 0xaf, inverted: true, displayOn: true },
    ]);
  });
});

describe("VirtualST7789", () => {
  test.each([
    { name: "with cs", cs: true, width: 240, height: 240 },
    { name: "without cs", cs: false, width: 240, height: 240 },
    { name: "with offsets", cs: true, width: 135, height: 240, xOffset: 52, yOffset: 40 },
    { name: "beyond the panel RAM", cs: false, width: 32, height: 16, xOffset: 300, yOffset: 500 },
  ])("decodes RGB565 frames $name", async ({ name: _name, cs, ...panel }) => {
    const { board, sim } = createSimBoard("pico");
    const csPin = sim.pin("GP17");
    sim.attachSpi(0, new VirtualST7789({ dcPinId: sim.pin("GP20").id }), cs ? csPin.id : undefined);
    const frames = record(sim, "display_frame");
    const program = new Program(board, {
      devices: {
        tft: new ST7789(board.spi0, {
          sck: sim.pin("GP18"),
          mosi: sim.pin("GP19"),
          dc: sim.pin("GP20"),
          ...(cs ? { cs: csPin } : {}),
          ...panel,
        }),
      },
    });
    const { tft } = program.devices;
    const red = rgb565(255, 0, 0);
    program.spawn(async () => {
      await tft.init();
      tft.canvas.fillRect(2, 1, 3, 2, red);
      await tft.flush();
      tft.canvas.pixel(0, 0, 0x12_34);
      await tft.flush();
    });
    await sim.advance(200);

    const [first, second] = frames.slice(-2);
    const { width, height } = panel;
    const expected = new Uint8Array(width * height * 2);
    for (const y of [1, 2]) {
      expected.set([0xf8, 0x00, 0xf8, 0x00, 0xf8, 0x00], (y * width + 2) * 2);
    }
    const shown = { format: "rgb565", width, height, displayOn: true };
    expect(first).toMatchObject({ ...shown, pixels: expected });
    expected.set([0x12, 0x34]);
    expect(second).toMatchObject({ ...shown, pixels: expected });

    board.hal.gpio.write(sim.pin("GP20"), false);
    await board.hal.spi.write(board.spi0, Uint8Array.of(0x28));
    expect(frames.at(-1)).toMatchObject({ displayOn: false, pixels: expected });
  });

  test("gets only the traffic of its own chip select", async () => {
    const { board, sim } = createSimBoard("esp32-s3");
    const { gpio, spi } = board.hal;
    const dc = sim.pin("GPIO8");
    const bus = { sck: sim.pin("GPIO12"), mosi: sim.pin("GPIO11"), frequency: hz(1), mode: 0 };
    sim.attachSpi(1, new VirtualST7789({ dcPinId: dc.id }), sim.pin("GPIO10").id);
    const frames = record(sim, "display_frame");
    gpio.configure(dc, "output");
    for (const cs of ["GPIO9", "GPIO10"]) {
      spi.configure(board.spi1, { ...bus, mode: 0, cs: sim.pin(cs) });
      await spi.write(board.spi1, Uint8Array.of(0x11, 0x29));
      expect(frames).toHaveLength(cs === "GPIO10" ? 1 : 0);
    }
  });
});

describe("VirtualBME280", () => {
  test("round-trips injected readings through the driver", async () => {
    const { board, sim } = createSimBoard("arduino-nano");
    const chip = new VirtualBME280();
    sim.attachI2c(0, chip);
    const sensor = new BME280(board.i2c0, { sda: sim.pin("A4"), scl: sim.pin("A5") });
    sensor.attachHal(board.hal);
    const started = sensor.init();
    await sim.advance(10);
    expect(await started).toEqual(ok(undefined));

    for (const reading of [
      { temperatureC: -20, pressurePa: 95_000, humidityPct: 15 },
      { temperatureC: 25.5, pressurePa: 101_325, humidityPct: 55.2 },
      { temperatureC: 75, pressurePa: 105_000, humidityPct: 95 },
      { temperatureC: -40, pressurePa: 30_000, humidityPct: 0 },
      { temperatureC: 85, pressurePa: 110_000, humidityPct: 100 },
    ]) {
      chip.setReading(reading);
      const measured = await sensor.read();
      if (!measured.ok) {
        throw new Error(measured.error);
      }
      const { temperatureC, pressurePa, humidityPct } = measured.value;
      expect(Math.abs(temperatureC - reading.temperatureC)).toBeLessThan(0.05);
      expect(Math.abs(pressurePa - reading.pressurePa)).toBeLessThan(5);
      expect(Math.abs(humidityPct - reading.humidityPct)).toBeLessThan(0.1);
      expect(sim.snapshot().sensors).toEqual([
        { deviceId: "i2c0:0x76", kind: "bme280", ...reading },
      ]);
    }
  });
});

describe("LEDs", () => {
  test("NeoPixel frames stay in RGB(W) order and do not alias the app's buffer", async () => {
    const { board, sim } = createSimBoard("pico");
    const frames = record(sim, "neopixel_frame");
    const rgb = new NeoPixel(sim.pin("GP16"), 2);
    const rgbw = new NeoPixel(sim.pin("GP17"), 1, { rgbw: true });
    rgb.attachHal(board.hal);
    rgbw.attachHal(board.hal);
    rgb.setPixel(0, 1, 2, 3);
    rgbw.setPixel(0, 4, 5, 6, 7);
    await rgb.show();
    await rgbw.show();
    rgb.fill(9, 9, 9);
    expect(frames).toMatchObject([
      { pinName: "GP16", order: "grb", pixels: Uint8Array.of(1, 2, 3, 0, 0, 0) },
      { pinName: "GP17", order: "grbw", pixels: Uint8Array.of(4, 5, 6, 7) },
    ]);
    expect(sim.snapshot().neopixels).toMatchObject([
      { pinId: 16, pixels: [1, 2, 3, 0, 0, 0] },
      { pinId: 17, pixels: [4, 5, 6, 7] },
    ]);
  });

  test("GPIO and PWM drive the ESP32 on-board RGB LED until its pin is released", async () => {
    const { board, sim } = createSimBoard("esp32-s3");
    const { gpio, neopixel } = board.hal;
    const pin = sim.pin("LED");
    const frames = record(sim, "neopixel_frame");
    const shown = () => frames.splice(0).map(({ pixels }) => [...pixels]);
    const gray = (level: number) => [level, level, level];

    const led = new Led(pin);
    led.attachHal(board.hal);
    expect(shown().at(-1)).toEqual(gray(0));
    led.on();
    expect(shown()).toEqual([gray(64)]);
    expect(gpio.read(pin)).toBe(true);
    led.setBrightness(0.5);
    expect(shown()).toEqual([gray(0), gray(32)]);
    expect(pinState(sim, "GPIO48")).toMatchObject({ mode: "pwm", pwmDuty: 0.5, pwmHz: 1000 });
    led.off();
    expect(shown().at(-1)).toEqual(gray(0));

    await neopixel.write(pin, Uint8Array.of(1, 2, 3), "grb");
    gpio.write(pin, true);
    expect(shown()).toEqual([[1, 2, 3]]);
    gpio.configure(pin, "output");
    gpio.configure(pin, "input");
    gpio.write(pin, true);
    expect(shown()).toEqual([gray(0)]);
  });

  test("Led takes its pin back from PWM", () => {
    const { board, sim } = createSimBoard("pico");
    const duties = record(sim, "pwm_change");
    const led = new Led(sim.pin("LED"));
    led.attachHal(board.hal);
    led.setBrightness(0.25);
    board.hal.pwm.setDutyU16(sim.pin("LED"), 0xff_ff);
    expect(duties).toMatchObject([
      { hz: 1000, duty: 0, dutyU16: 0 },
      { hz: 1000, duty: 0.25, dutyU16: 16_384 },
      { hz: 1000, duty: 1, dutyU16: 0xff_ff },
    ]);
    led.on();
    expect(pinState(sim, "LED")).toMatchObject({ mode: "output", level: true, pwmDuty: null });
    led.setBrightness(0.25);
    led.off();
    expect(pinState(sim, "LED")).toMatchObject({ mode: "output", level: false, pwmDuty: null });
  });
});

describe("GPIO and ADC", () => {
  test("inputs follow their pull until something drives them", async () => {
    const { board, sim } = createSimBoard("pico");
    const { gpio } = board.hal;
    const pin = sim.pin("GP15");
    const seen: [GpioEdge, boolean][] = [];
    gpio.configure(pin, "input", "up");
    expect(gpio.read(pin)).toBe(true);
    for (const edge of ["rise", "fall", "both"] as const) {
      gpio.edge(pin, edge).subscribe((level) => {
        seen.push([edge, level]);
      });
    }
    sim.setPin("GP15", false);
    sim.setPin(pin, false);
    sim.releasePin("GP15");
    expect(seen).toEqual([
      ["fall", false],
      ["both", false],
      ["rise", true],
      ["both", true],
    ]);

    sim.pulsePin("GP15", false, 40);
    await sim.advance(30);
    sim.pulsePin("GP15", false, 40);
    await sim.advance(39);
    expect(gpio.read(pin)).toBe(false);
    await sim.advance(1);
    expect(gpio.read(pin)).toBe(true);
  });

  test("every pin and alias of every board resolves, and ADC pins read the injected value", async () => {
    for (const id of BOARD_IDS) {
      const { board, sim } = createSimBoard(id);
      const { pins, pinAliases, buses } = BOARDS[id];
      expect(sim.snapshot().pins.map((pin) => pin.id)).toEqual(pins.map((pin) => pin.id));
      for (const { name, id: pinId, capabilities } of pins) {
        const pin = sim.pin(name);
        expect(pin).toMatchObject({ id: pinId, name });
        if (capabilities.includes("adc")) {
          expect(await board.hal.adc.read(pin)).toBe(0);
          sim.setAdc(name, 70_000);
          expect(await board.hal.adc.read(pin)).toBe(0xff_ff);
        }
      }
      for (const [alias, pinId] of Object.entries(pinAliases)) {
        expect(sim.pin(alias).id).toBe(pinId);
        expect(board.pins[alias]).toBe(sim.pin(alias));
      }
      const refs = [board.i2c0, board.i2c1, board.spi0, board.spi1];
      const uarts = [board.uart0, board.uart1, board.uart2];
      expect([...refs, ...uarts].filter((ref) => ref !== undefined)).toEqual(
        (["i2c", "spi", "uart"] as const).flatMap((kind) =>
          buses[kind].map((bus) => ({ __kind: kind, id: bus.id }) as never),
        ),
      );
    }
    const { sim } = createSimBoard("pico");
    expect(() => sim.pin("GP99")).toThrow("pico has no pin GP99");
    expect(() => sim.setAdc("GP4", 1)).toThrow("GP4 of pico is not an ADC pin");
    expect(() => sim.attachI2c(2, new VirtualBME280())).toThrow("pico has no i2c2");
  });
});

describe("buses", () => {
  test("an empty I2C address does not acknowledge unless the hook supplies a device", async () => {
    const { board: bare } = createSimBoard("pico");
    expect(await bare.hal.i2c.read(bare.i2c0, 0x3c, new Uint8Array(1))).toEqual({
      ok: false,
      error: "nack",
    });

    const requests: unknown[] = [];
    const { board, sim } = createSimBoard("pico", {
      onUnmatchedI2c: (request) => {
        requests.push(request);
        return request.address === 0x76 ? new VirtualBME280() : undefined;
      },
      onUnmatchedSpi: (request) => {
        requests.push(request);
        return new VirtualST7789({ dcPinId: 20 });
      },
    });
    const attached = record(sim, "device_attached");
    const chipId = new Uint8Array(1);
    for (const address of [0x76, 0x76, 0x77]) {
      await board.hal.i2c.writeRead(board.i2c0, address, Uint8Array.of(0xd0), chipId);
    }
    await board.hal.spi.write(board.spi0, Uint8Array.of(0x01));
    await board.hal.spi.write(board.spi0, Uint8Array.of(0x11));
    expect(chipId[0]).toBe(0x60);
    expect(requests).toEqual([
      { busId: 0, address: 0x76, data: Uint8Array.of(0xd0) },
      { busId: 0, address: 0x77, data: Uint8Array.of(0xd0) },
      { busId: 0, csPinId: undefined, data: Uint8Array.of(0x01) },
    ]);
    expect(attached).toMatchObject([
      { deviceId: "i2c0:0x76", kind: "bme280" },
      { deviceId: "spi0", kind: "st7789" },
    ]);
  });

  test("UART reads wait for injected bytes", async () => {
    const { board, sim } = createSimBoard("pico");
    const { uart } = board.hal;
    const into = new Uint8Array(4);
    let received = false;
    const reading = uart.read(board.uart1, into).then((result) => {
      received = true;
      return result;
    });
    await sim.advance(1000);
    sim.injectUartRx(0, Uint8Array.of(9));
    await sim.advance(0);
    expect(received).toBe(false);
    sim.injectUartRx(1, Uint8Array.of(1, 2, 3, 4, 5, 6));
    expect(await reading).toEqual(ok(4));
    expect([...into]).toEqual([1, 2, 3, 4]);
    expect(await uart.read(board.uart1, into)).toEqual(ok(2));

    await uart.write(board.uart1, Uint8Array.of(7, 8));
    expect(sim.snapshot().uarts).toEqual([
      { busId: 0, tx: [] },
      { busId: 1, tx: [7, 8] },
    ]);
  });
});

describe("clock", () => {
  test("wakes sleepers in time order and wraps like a u32", async () => {
    const { board, sim } = createSimBoard("pico");
    const { clock } = board.hal;
    const woken: [string, number][] = [];
    const sleeper = async (name: string, durationUs: number) => {
      await clock.sleep(us(durationUs));
      woken.push([name, clock.nowUs()]);
    };
    void sleeper("late", 300);
    void sleeper("early", 100);
    void sleeper("late too", 300);
    await Promise.all([sim.advanceUs(100), sim.advanceUs(200)]);
    expect(woken).toEqual([
      ["early", 100],
      ["late", 300],
      ["late too", 300],
    ]);

    await sim.advance(2 ** 32 - 10);
    const program = new Program(board, {
      devices: { btn: new Button(sim.pin("GP15"), { pull: "up" }) },
    });
    const edges: [string, number][] = [];
    program.on(program.devices.btn.press, () => {
      edges.push(["press", clock.nowMs()]);
    });
    program.on(program.devices.btn.release, () => {
      edges.push(["release", clock.nowMs()]);
    });
    sim.pulsePin("GP15", false, 30);
    await sim.advance(100);
    expect(edges).toEqual([
      ["press", 2 ** 32 - 10],
      ["release", 20],
    ]);
  });

  test("realtime mode follows the host clock, speed and pause", async () => {
    const { board, sim } = createSimBoard("pico", { clock: "realtime", speed: 100 });
    const { clock } = board.hal;
    const states = record(sim, "clock_state");
    let ticks = 0;
    const program = new Program(board);
    program.every(ms(100), () => {
      ticks += 1;
    });
    const startedAt = performance.now();
    while (ticks < 10) {
      await hostDelay(1);
    }
    expect(performance.now() - startedAt).toBeGreaterThan(9);
    expect(clock.nowMs()).toBeGreaterThanOrEqual(1000);

    sim.pause();
    const pausedAt = clock.nowMs();
    await hostDelay(20);
    expect(clock.nowMs()).toBe(pausedAt);
    await sim.advance(5);
    expect(clock.nowMs()).toBe(pausedAt + 5);

    sim.setSpeed(1000);
    sim.resume();
    await clock.sleep(ms(5000));
    expect(clock.nowMs()).toBeGreaterThanOrEqual(pausedAt + 5005);
    expect(states).toMatchObject([
      { mode: "realtime", paused: true, speed: 100 },
      { mode: "realtime", paused: true, speed: 1000 },
      { mode: "realtime", paused: false, speed: 1000 },
    ]);
    expect(() => sim.setSpeed(0)).toThrow(RangeError);
    program.stop();
    sim.dispose();
  });

  test("dispose leaves pending work unsettled instead of rejecting it", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    const { board, sim } = createSimBoard("pico", { clock: "realtime" });
    const settled: string[] = [];
    const program = new Program(board, {
      devices: { btn: new Button(sim.pin("GP15"), { pull: "up" }) },
    });
    program.every(ms(1), () => {
      log("tick");
    });
    program.spawn(async () => {
      await sleep(ms(1));
      settled.push("sleep");
    });
    void board.hal.uart.read(board.uart0, new Uint8Array(1)).finally(() => settled.push("read"));
    sim.dispose();
    const stoppedAt = board.hal.clock.nowUs();
    await hostDelay(20);
    expect(board.hal.clock.nowUs()).toBe(stoppedAt);
    await sim.advance(10);
    process.off("unhandledRejection", onRejection);
    expect(rejections).toEqual([]);
    expect(settled).toEqual([]);
    expect(sim.snapshot().logs).toEqual([]);
  });
});

describe("SimController", () => {
  test("snapshots survive JSON", async () => {
    const { board, sim } = createSimBoard("picow");
    sim.attachI2c(0, new VirtualSSD1306());
    sim.attachI2c(0, new VirtualBME280());
    sim.attachSpi(0, new VirtualST7789({ dcPinId: 20, width: 2, height: 1 }));
    board.hal.gpio.configure(sim.pin("WL_LED"), "output");
    board.hal.gpio.write(sim.pin("LED"), true);
    board.hal.uart.log("hi");
    await sim.advance(5);
    const snapshot = sim.snapshot();
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
    expect(snapshot).toMatchObject({
      board: { id: "picow", name: "Raspberry Pi Pico W", mcu: "rp2040", hal: "rp2", cores: 2 },
      nowMs: 5,
      clock: { mode: "stepped", paused: false, speed: 1 },
      displays: [
        { deviceId: "i2c0:0x3c", kind: "ssd1306", format: "mono1", width: 128, height: 64 },
        { deviceId: "spi0", kind: "st7789", format: "rgb565", pixels: [0, 0, 0, 0] },
      ],
      sensors: [{ deviceId: "i2c0:0x76", temperatureC: 25 }],
      logs: [{ timestampMs: 0, message: "hi" }],
    });
    expect(pinState(sim, "WL_LED")).toEqual({
      id: 64,
      name: "WL_LED",
      mode: "output",
      pull: "none",
      level: true,
      pwmDuty: null,
      pwmHz: null,
      adcValue: 0,
    });
  });

  test("events carry virtual time and stop after unsubscribing", async () => {
    const { board, sim } = createSimBoard("pico");
    const events: SimEvent[] = [];
    const unsubscribe = sim.subscribe((event) => events.push(event));
    await sim.advance(3);
    board.hal.gpio.configure(sim.pin("GP2"), "input", "up");
    sim.setAdc("GP26", 1234);
    board.hal.uart.log("hi");
    unsubscribe();
    board.hal.uart.log("unseen");
    expect(events).toEqual([
      {
        type: "pin_change",
        timestampMs: 3,
        pinId: 2,
        pinName: "GP2",
        mode: "input",
        pull: "up",
        level: true,
      },
      { type: "adc_change", timestampMs: 3, pinId: 26, pinName: "GP26", value: 1234 },
      { type: "uart_log", timestampMs: 3, message: "hi" },
    ]);
  });
});

describe("dual-core boards", () => {
  async function runOnCore1(board: BoardHandle<2>, sim: SimController): Promise<void> {
    const program = new Program(board);
    program.spawn1(async () => {
      await sleep(ms(10));
      log("core 1");
    });
    await sim.advance(10);
    expect(sim.snapshot().logs).toEqual([{ timestampMs: 10, message: "core 1" }]);
  }

  test("run spawn1 on pico and esp32-s3", async () => {
    const pico = createSimBoard("pico");
    const s3 = createSimBoard("esp32-s3");
    await runOnCore1(pico.board, pico.sim);
    await runOnCore1(s3.board, s3.sim);
  });

  test("narrow `cores` by board id", () => {
    const nano = createSimBoard("arduino-nano").board;
    const cores: 1 = nano.cores;
    // @ts-expect-error spawn1 needs a dual-core board
    const spawn1OnNano = () => new Program(nano).spawn1(async () => {});
    expect([cores, typeof spawn1OnNano]).toEqual([1, "function"]);
    const anyId: BoardId = "pico2" as BoardId;
    expect(createSimBoard(anyId).board.cores).toBe(2);
  });
});
