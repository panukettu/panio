import { describe, expect, expectTypeOf, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  type BoardHandle,
  type BoardId,
  type GpioEdge,
  type WifiError,
  type WifiRef,
  err,
  hz,
  ok,
  us,
} from "@0xp/panio/hal";
import {
  type SimController,
  type SimEvent,
  VirtualBME280,
  VirtualSSD1306,
  VirtualST7789,
  type VirtualWifiOptions,
  createSimBoard,
} from "@0xp/panio/hal-sim";
import { Ble } from "@0xp/panio/std/ble";
import { Program, log, ms, sleep } from "@0xp/panio/std/core";
import { BME280 } from "@0xp/panio/std/drivers/bme280";
import { SSD1306 } from "@0xp/panio/std/drivers/ssd1306";
import { ST7789 } from "@0xp/panio/std/drivers/st7789";
import { Canvas, rgb565 } from "@0xp/panio/std/gfx";
import { Button } from "@0xp/panio/std/input";
import { Led, NeoPixel } from "@0xp/panio/std/led";
import { Wifi, type WifiOptions } from "@0xp/panio/std/wifi";

import * as boards from "#boards";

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

  test("GPIO drives the RGB pin even when LED aliases a different pin", () => {
    using manifest = spyOn(boards, "getBoard");
    manifest.mockReturnValueOnce({ ...boards.BOARDS["esp32-c3"], pinAliases: { LED: 9 } });
    const { board, sim } = createSimBoard("esp32-c3");
    board.hal.gpio.configure(sim.pin("LED"), "output");
    board.hal.gpio.configure(sim.pin("GPIO8"), "output");
    expect(sim.snapshot().neopixels).toMatchObject([{ pinId: 8 }]);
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
    for (const id of boards.BOARD_IDS) {
      const { board, sim } = createSimBoard(id);
      const { pins, pinAliases, buses } = boards.BOARDS[id];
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
      { busId: 0, address: 0x76, data: Uint8Array.of(0xd0), rxLength: 1 },
      { busId: 0, address: 0x77, data: Uint8Array.of(0xd0), rxLength: 1 },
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

describe("radios", () => {
  test.each(["esp32-c3", "esp32-s3", "picow", "pico2w"] as const)("%s has both", (boardId) => {
    const { board, sim } = createSimBoard(boardId);
    expect(board).toMatchObject({ wifi: { __kind: "wifi" }, ble: { __kind: "ble" } });
    expect(sim.snapshot().wifi).toEqual({
      connected: false,
      ssid: null,
      ip: "192.168.4.2",
      rssi: -48,
      routes: [],
      exchanges: [],
    });
    expect(sim.snapshot().ble).toEqual({
      name: "",
      advertising: false,
      connected: false,
      characteristics: [],
    });
  });

  test.each(["esp32", "m5stickc-plus2"] as const)("%s has Wi-Fi only", (boardId) => {
    const { board, sim } = createSimBoard(boardId);
    expectTypeOf(board.wifi).toEqualTypeOf<WifiRef>();
    expectTypeOf(board.ble).toEqualTypeOf<undefined>();
    expect(board.wifi).toEqual({ __kind: "wifi" });
    for (const owner of [board, board.hal, sim.snapshot()]) {
      expect(owner).not.toContainKey("ble");
    }
    expect(() => sim.bleConnect()).toThrow(`${boardId} has no BLE`);
  });

  test.each(["pico", "arduino-nano"] as const)("%s has none", (boardId) => {
    const { board, sim } = createSimBoard(boardId);
    for (const owner of [board, board.hal, sim.snapshot()]) {
      expect(owner).not.toContainAnyKeys(["wifi", "ble"]);
    }
    expect(() => sim.dropWifi()).toThrow(`${boardId} has no Wi-Fi`);
    expect(() => sim.bleConnect()).toThrow(`${boardId} has no BLE`);
  });
});

describe("Wi-Fi", () => {
  const API = "http://api.local/";

  function join(simOptions: VirtualWifiOptions = {}, options: WifiOptions = {}) {
    const { board, sim } = createSimBoard("esp32-c3", { wifi: simOptions });
    const program = new Program(board, { devices: { wifi: new Wifi(board.wifi, options) } });
    const { wifi } = program.devices;
    const links: string[] = [];
    program.on(wifi.connected, () => void links.push(`connected ${wifi.ip()}`));
    program.on(wifi.disconnected, () => void links.push(`disconnected ${wifi.ip()}`));
    return { sim, wifi, links };
  }

  test("joins, talks to mocked servers and stays offline once the link drops", async () => {
    const { sim, wifi, links } = join({}, { rxBufferSize: 8 });
    const states = record(sim, "wifi_state");
    const exchanges = record(sim, "wifi_http");
    sim.setWifiRoute("GET", API, { status: 404, body: "" });
    sim.setWifiRoute("GET", `${API}temp`, { status: 200, body: "21 °C" });
    sim.setWifiRoute("POST", API, { status: 201, body: "ok" });

    expect(await wifi.httpGet(`${API}temp`)).toEqual(err("disconnected"));
    expect(await wifi.connect("home", "secret")).toEqual(ok({ ip: "192.168.4.2", rssi: -48 }));
    expect([wifi.isConnected(), wifi.rssi(), wifi.ip()]).toEqual([true, -48, "192.168.4.2"]);
    expect(await wifi.httpGet(`${API}temp?unit=c`)).toEqual(
      ok({ status: 200, body: "21 °C", length: 6 }),
    );
    expect(await wifi.httpGet(`${API}other`)).toEqual(ok({ status: 404, body: "", length: 0 }));
    expect(await wifi.httpPost(`${API}log`, "hi")).toEqual(
      ok({ status: 201, body: "ok", length: 2 }),
    );

    sim.dropWifi();
    sim.dropWifi();
    await sim.advance(60_000);
    expect([wifi.isConnected(), wifi.rssi(), wifi.ip()]).toEqual([false, 0, "0.0.0.0"]);
    await wifi.disconnect();
    expect(links).toEqual(["connected 192.168.4.2", "disconnected 0.0.0.0"]);
    expect(states.slice(-2)).toMatchObject([
      { connected: true, ssid: "home" },
      { connected: false, ssid: null },
    ]);

    const snapshot = sim.snapshot();
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
    expect(snapshot.wifi?.exchanges.map(({ result }) => result)).toEqual(
      exchanges.map(({ result }) => result),
    );
    expect(exchanges.at(-1)).toMatchObject({
      request: { method: "POST", url: `${API}log`, body: "hi", contentType: "text/plain" },
      result: { ok: true },
    });
  });

  test("limits response bodies by their UTF-8 bytes", async () => {
    const { sim, wifi } = join({}, { rxBufferSize: 6 });
    await wifi.connect("home");
    sim.setWifiRoute("GET", API, { status: 200, body: "ääa€" });
    expect(await wifi.httpGet(API)).toEqual(err("buffer_overflow"));
    sim.setWifiRoute("GET", API, { status: 200, body: "aä€" });
    expect(await wifi.httpGet(API)).toEqual(ok({ status: 200, body: "aä€", length: 6 }));
  });

  test("rejects fractional access point channels", async () => {
    const { wifi } = join();
    expect(await wifi.startAp("test", "", { channel: 1.5 })).toEqual(err("io_error"));
    expect(wifi.isApActive()).toBe(false);
  });

  test("starting an access point occupies the radio until it completes", async () => {
    const { wifi } = join();
    const pending = [wifi.startAp("first"), wifi.startAp("other"), wifi.connect("home")];
    expect(await Promise.all(pending)).toEqual([
      ok({ ssid: "first", ip: "192.168.4.1", channel: 1 }),
      err("busy"),
      err("busy"),
    ]);
    expect(await wifi.connect("home")).toMatchObject({ ok: true });
  });

  test("returns the access point even when an observer immediately stops it", async () => {
    const { sim, wifi } = join();
    sim.subscribe((event) => {
      if (event.type === "wifi_state" && event.ap) {
        void wifi.stopAp();
      }
    });
    expect(await wifi.startAp("test", "", { channel: 13 })).toEqual(
      ok({ ssid: "test", ip: "192.168.4.1", channel: 13 }),
    );
    expect(wifi.isApActive()).toBe(false);
  });

  test("does one thing at a time", async () => {
    const { sim, wifi, links } = join();
    sim.setWifiRoute("GET", API, { status: 200, body: "" });
    const joining = [wifi.connect("home"), wifi.connect("home"), wifi.httpGet(API)];
    expect(await Promise.all(joining)).toMatchObject([{ ok: true }, err("busy"), err("busy")]);
    const requests = [wifi.httpGet(API), wifi.httpGet(API), wifi.connect("other")];
    expect(await Promise.all(requests)).toMatchObject([{ ok: true }, err("busy"), err("busy")]);
    const cutOff = wifi.httpGet(API);
    sim.dropWifi();
    expect(await cutOff).toEqual(err("disconnected"));
    expect(links).toHaveLength(2);
  });

  test("fails and reports the signal as configured", async () => {
    const { sim, wifi, links } = join({ joinError: "auth_failed", ip: "10.0.0.7", rssi: -80 });
    expect(await wifi.connect("home", "wrong")).toEqual(err("auth_failed"));
    expect(links).toEqual([]);
    sim.configureWifi({ joinError: undefined });
    expect(await wifi.connect("home", "right")).toEqual(ok({ ip: "10.0.0.7", rssi: -80 }));
    sim.configureWifi({ rssi: -30 });
    expect(wifi.rssi()).toBe(-30);

    expect(await wifi.httpGet(API)).toEqual(err("dns_failed"));
    for (const error of ["dns_failed", "timeout", "connect_failed"] satisfies WifiError[]) {
      sim.setWifiRoute("GET", API, error);
      expect(await wifi.httpGet(API)).toEqual(err(error));
    }
  });

  test("reaches real servers only when asked to", async () => {
    using server = Bun.serve({
      port: 0,
      fetch: async (request) =>
        new Response(`${request.headers.get("content-type")} ${await request.text()}`, {
          status: 202,
        }),
    });
    const { sim, wifi } = join();
    await wifi.connect("home");
    const url = server.url.href;
    expect(await wifi.httpPost(url, "hi")).toEqual(err("dns_failed"));
    sim.configureWifi({ allowRealFetch: true });
    expect(await wifi.httpPost(url, "hi")).toEqual(
      ok({ status: 202, body: "text/plain hi", length: 13 }),
    );
    await server.stop(true);
    expect(await wifi.httpGet(url)).toEqual(err("connect_failed"));
  });

  test("rejects https on RP2 boards while allowing it on ESP32", async () => {
    const tlsUrl = "https://api.local/";
    const rp2 = createSimBoard("picow");
    const rp2Wifi = new Program(rp2.board, { devices: { wifi: new Wifi(rp2.board.wifi) } }).devices
      .wifi;
    rp2.sim.setWifiRoute("GET", tlsUrl, { status: 200, body: "secret" });
    await rp2Wifi.connect("home");
    expect(await rp2Wifi.httpGet(tlsUrl)).toEqual(err("tls_unsupported"));
    rp2.sim.dispose();

    const esp = join();
    esp.sim.setWifiRoute("GET", tlsUrl, { status: 200, body: "secret" });
    await esp.wifi.connect("home");
    expect(await esp.wifi.httpGet(tlsUrl)).toEqual(ok({ status: 200, body: "secret", length: 6 }));
  });
});

const chrome =
  Bun.which("chromium") ??
  Bun.which("google-chrome") ??
  Bun.which("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");

const BLE_FORM = `<script>
  const sent = [];
  const socket = new EventTarget();
  window.WebSocket = class {
    static OPEN = 1;
    constructor() { return socket; }
  };
  socket.readyState = WebSocket.OPEN;
  socket.send = (text) => sent.push(JSON.parse(text));
  window.addEventListener("load", () => {
    const packet = { id: 0, uuid: "ff01", type: "bytes", value: [0, 60, 255], write: true };
    const data = JSON.stringify({ type: "ble_state", connected: true, characteristics: [packet] });
    socket.dispatchEvent(new MessageEvent("message", { data }));
    const input = document.querySelector("#ble-rows input");
    const invalid = [];
    for (const text of ["90 3c 7f", "gg", "[256]", "-1,0", "[2.5]", "144,60,127", "[144,60,127]", "[]"]) {
      input.value = text;
      input.dispatchEvent(new Event("input"));
      input.form.requestSubmit();
      if (!input.validity.valid) invalid.push(text);
    }
    const display = document.querySelector("#ble-rows td:nth-child(3)").textContent;
    document.body.textContent = JSON.stringify({ display, sent, invalid });
  });
</script>`;

test.skipIf(!chrome)(
  "workbench displays hex bytes and only submits valid byte arrays",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "ble-form-"));
    try {
      const page = join(dir, "index.html");
      const html = await Bun.file(
        join(import.meta.dir, "../../packages/hal-sim/ui/index.html"),
      ).text();
      await Bun.write(page, html.replace("</body>", BLE_FORM + "</body>"));
      const result = Bun.spawnSync(
        [
          chrome ?? "",
          "--headless",
          "--no-sandbox",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--disable-background-networking",
          "--user-data-dir=" + join(dir, "profile"),
          "--dump-dom",
          pathToFileURL(page).href,
        ],
        { timeout: 20_000 },
      );
      const write = { type: "bleWrite", charId: 0, value: [144, 60, 127] };
      expect(result.stdout.toString()).toContain(
        JSON.stringify({
          display: "00 3c ff",
          sent: [write, write, write, { ...write, value: [] }],
          invalid: ["gg", "[256]", "-1,0", "[2.5]"],
        }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

async function connectByteRadio() {
  const { board, sim } = createSimBoard("picow");
  const radio = board.hal.ble;
  if (!radio) throw new Error("missing BLE");
  const ble = new Ble(board.ble, {
    name: "panio",
    service: "181a",
    characteristics: { packet: { uuid: "ff01", type: "bytes", write: true, maxLength: 2 } },
  });
  ble.attachHal(board.hal);
  await ble.startAdvertising();
  sim.bleConnect();
  return { radio, sim };
}

test("BLE byte reads, snapshots and events cannot mutate the radio or each other", async () => {
  const { radio, sim } = await connectByteRadio();
  const writes = record(sim, "ble_char");
  radio.charWrite.subscribe(({ value }) => {
    if (Array.isArray(value)) value.fill(42);
  });
  const input = [256, -1, 123];
  sim.bleWrite(0, input);
  input.fill(1);
  expect(writes[0]?.value).toEqual([0, 255]);
  for (const value of [
    writes[0]?.value,
    sim.snapshot().ble?.characteristics[0]?.value,
    radio.getCharValue(0),
  ]) {
    if (Array.isArray(value)) value.fill(2);
  }
  expect(radio.getCharValue(0)).toEqual([0, 255]);
});

test("BLE bytes reject strings and typed arrays", async () => {
  const { sim } = await connectByteRadio();
  expect(() => sim.bleWrite(0, "bad")).toThrow("is bytes");
  // @ts-expect-error Only ordinary arrays represent BLE bytes.
  expect(() => sim.bleWrite(0, new Uint8Array(2))).toThrow("is bytes");
});

test("the virtual BLE HAL enforces the 16-characteristic limit", async () => {
  const { board } = createSimBoard("picow");
  const radio = board.hal.ble;
  if (!radio) throw new Error("missing BLE");
  const characteristics = Array.from({ length: 17 }, (_, id) => ({
    id,
    serviceUuid: "181a",
    uuid: String(1000 + id),
    type: "bytes" as const,
    read: true,
    write: true,
    notify: false,
    maxLength: 1,
  }));
  radio.configure({ name: "panio", characteristics: characteristics.slice(0, 16) });
  expect(await radio.startAdvertising()).toEqual(ok(undefined));
  radio.stopAdvertising();
  radio.configure({ name: "panio", characteristics });
  expect(await radio.startAdvertising()).toEqual(err("buffer_overflow"));
});

test("the virtual BLE HAL refuses oversized byte characteristics before advertising", async () => {
  const { board } = createSimBoard("picow");
  const radio = board.hal.ble;
  if (!radio) throw new Error("missing BLE");
  const packet = {
    id: 0,
    serviceUuid: "181a",
    uuid: "ff01",
    type: "bytes",
    read: true,
    write: true,
    notify: false,
    maxLength: 245,
  } as const;
  radio.configure({ name: "panio", characteristics: [packet] });
  expect(await radio.startAdvertising()).toEqual(err("buffer_overflow"));
});

describe("BLE", () => {
  function advertise(service: string) {
    const { board, sim } = createSimBoard("pico2w");
    const program = new Program(board, {
      devices: {
        ble: new Ble(board.ble, {
          name: "panio",
          service,
          characteristics: {
            led: { uuid: "ff01", type: "bool", write: true },
            temp: { uuid: "2a6e", type: "f32", notify: true },
            label: { uuid: "FF03", type: "text", write: true, maxLength: 4 },
            count: { uuid: "ff04", type: "u32", write: true },
          },
        }),
      },
    });
    return { sim, program, ble: program.devices.ble };
  }

  function radio(sim: SimController) {
    const { advertising, connected } = sim.snapshot().ble ?? {};
    return { advertising, connected };
  }

  test("serves a central and advertises again until the app stops it", async () => {
    const { sim, program, ble } = advertise("4fafc201-1fb5-459e-8fcc-c5c9c331914b");
    const { led, temp } = ble.chars;
    const events: string[] = [];
    program.on(ble.connected, () => void events.push("connected"));
    program.on(ble.disconnected, () => void events.push("disconnected"));
    program.on(led.write, (on) => {
      events.push(`led ${on} ${led.get()}`);
      temp.set(24.5);
    });
    expect([led.get(), temp.get(), ble.chars.label.get()]).toEqual([false, 0, ""]);
    expect(() => sim.bleConnect()).toThrow("not advertising");
    temp.set(20);

    expect(await ble.startAdvertising()).toEqual(ok(undefined));
    expect(radio(sim)).toEqual({ advertising: true, connected: false });
    expect(() => sim.bleWrite("ff01", true)).toThrow("no central");
    sim.bleConnect();
    expect(radio(sim)).toEqual({ advertising: false, connected: true });
    expect(ble.isConnected()).toBe(true);

    const writes = record(sim, "ble_char");
    sim.bleWrite("FF01", true);
    expect(writes).toMatchObject([
      { charId: 0, uuid: "ff01", value: true, notified: false, notifyCount: 0 },
      { charId: 1, uuid: "2a6e", value: 24.5, notified: true, notifyCount: 1 },
    ]);
    expect(sim.snapshot().ble?.characteristics[1]).toEqual({
      id: 1,
      serviceUuid: "4fafc201-1fb5-459e-8fcc-c5c9c331914b",
      uuid: "2a6e",
      type: "f32",
      maxLength: 4,
      read: true,
      write: false,
      notify: true,
      value: 24.5,
      notifyCount: 1,
    });

    sim.bleDisconnect();
    sim.bleDisconnect();
    expect(radio(sim)).toEqual({ advertising: true, connected: false });
    sim.bleConnect();
    ble.stopAdvertising();
    sim.bleDisconnect();
    expect(radio(sim)).toEqual({ advertising: false, connected: false });
    expect(events).toEqual([
      "connected",
      "led true true",
      "disconnected",
      "connected",
      "disconnected",
    ]);
  });

  test("stores only what a characteristic can hold", async () => {
    const { sim, ble } = advertise("181a");
    const { label, count } = ble.chars;
    label.set("a€€");
    expect(label.get()).toBe("a€");
    await ble.startAdvertising();
    sim.bleConnect();
    sim.bleWrite(2, "ääkkö");
    sim.bleWrite("ff04", -1);
    expect([label.get(), count.get()]).toEqual(["ää", 0]);
    expect(() => sim.bleWrite("2a6e", 1)).toThrow("2a6e is not writable");
    expect(() => sim.bleWrite("ff01", 1)).toThrow("ff01 is bool, got 1");
    expect(() => sim.bleWrite(9, 1)).toThrow("no characteristic 9");
  });

  test.each(["181", "181g", "4fafc2011fb5459e8fccc5c9c331914b"])(
    "refuses to advertise the service %s",
    async (service) => {
      const { sim, ble } = advertise(service);
      expect(await ble.startAdvertising()).toEqual(err("invalid_uuid"));
      expect(radio(sim)).toEqual({ advertising: false, connected: false });
    },
  );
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

  test("settled runs after all alarms of the same microsecond, at exact boundaries and when paused", async () => {
    const { board, sim } = createSimBoard("pico");
    const { clock } = board.hal;
    const order: string[] = [];
    const sleeper = async (label: string, waitSettled = false) => {
      await clock.sleep(ms(10));
      if (waitSettled) {
        await clock.settled();
      }
      order.push(`${label}@${clock.nowMs()}`);
    };
    void sleeper("settled", true);
    void sleeper("first");
    void sleeper("second");
    await sim.advance(10);
    expect(order).toEqual(["first@10", "second@10", "settled@10"]);

    const program = new Program(board, { state: { a: false, b: false } });
    const seen: string[] = [];
    program.when(
      () => program.state.a,
      () => {
        seen.push(`a@${clock.nowMs()}`);
        program.state.b = true;
      },
    );
    program.when(
      () => program.state.b,
      () => {
        seen.push(`b@${clock.nowMs()}`);
      },
    );
    program.spawn(async () => {
      await sleep(ms(10));
      program.state.a = true;
    });
    sim.pause();
    await sim.advance(10);
    expect(seen).toEqual(["a@20", "b@20"]);
    program.stop();
    await sim.dispose();
  });

  test("dispose leaves pending work unsettled instead of rejecting it", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    const { board, sim } = createSimBoard("pico", { clock: "realtime" });
    const settled: string[] = [];
    const program = new Program(board, {
      state: { go: false },
      devices: { btn: new Button(sim.pin("GP15"), { pull: "up" }) },
    });
    program.every(ms(1), () => {
      log("tick");
    });
    program.when(
      () => program.state.go,
      () => {
        settled.push("when");
      },
    );
    program.spawn(async () => {
      await sleep(ms(1));
      settled.push("sleep");
    });
    const waitSettled = async () => {
      await board.hal.clock.settled();
      settled.push("settled");
    };
    void waitSettled();
    void board.hal.uart.read(board.uart0, new Uint8Array(1)).finally(() => settled.push("read"));
    sim.dispose();
    const stoppedAt = board.hal.clock.nowUs();
    program.state.go = true;
    void waitSettled();
    await hostDelay(20);
    expect(board.hal.clock.nowUs()).toBe(stoppedAt);
    await sim.advance(10);
    expect(board.hal.clock.nowUs()).toBe(stoppedAt);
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

describe.each(["esp32", "m5stickc-plus2"] as const)("GPIO34 to GPIO39 of %s", (boardId) => {
  const board = boards.getBoard(boardId);
  const names = board.pins.filter(({ id }) => id >= 34).map(({ name }) => name);

  test.each(names)("%s reads levels but rejects outputs and pulls", async (name) => {
    const { board, sim } = createSimBoard(boardId);
    const { gpio, pwm, neopixel } = board.hal;
    const pin = sim.pin(name);
    const inputOnly = `${name} of ${boardId} is input-only`;
    expect(() => gpio.configure(pin, "output")).toThrow(inputOnly);
    expect(() => gpio.write(pin, true)).toThrow(inputOnly);
    expect(() => pwm.configure(pin, hz(1000))).toThrow(inputOnly);
    await expect(neopixel.write(pin, Uint8Array.of(1, 2, 3), "grb")).rejects.toThrow(inputOnly);
    for (const pull of ["up", "down"] as const) {
      expect(() => gpio.configure(pin, "input", pull)).toThrow(
        `${name} of ${boardId} has no internal pull-${pull}; use an external resistor`,
      );
    }
    expect(pinState(sim, name)?.mode).toBe("unset");

    gpio.configure(pin, "input");
    sim.setPin(name, true);
    expect(gpio.read(pin)).toBe(true);
  });

  test("GPIO36 works as MISO and RX without a pull, but cannot drive a bus", () => {
    const { board, sim } = createSimBoard(boardId);
    const { spi, uart, i2c } = board.hal;
    const input = sim.pin("GPIO36");
    const sck = sim.pin("GPIO32");
    const mosi = sim.pin("GPIO33");
    const bus = { sck, mosi, mode: 0, frequency: hz(1_000_000) } as const;
    expect(() => spi.configure(board.spi0, { ...bus, cs: input })).toThrow("input-only");
    expect(() =>
      i2c.configure(board.i2c0, { sda: input, scl: sck, frequency: hz(100_000) }),
    ).toThrow("input-only");
    expect(() => uart.configure(board.uart1, { tx: input, rx: mosi, baud: 9600 })).toThrow(
      "input-only",
    );
    expect(pinState(sim, "GPIO32")?.mode).toBe("unset");
    spi.configure(board.spi0, { ...bus, miso: input });
    expect(pinState(sim, "GPIO36")).toMatchObject({ mode: "spi", pull: "none" });
    uart.configure(board.uart1, { tx: mosi, rx: input, baud: 9600 });
    expect(pinState(sim, "GPIO36")).toMatchObject({ mode: "uart", pull: "none" });
  });

  test("other pins still drive and pull", () => {
    const { board, sim } = createSimBoard(boardId);
    const pin = sim.pin("GPIO33");
    board.hal.gpio.configure(pin, "input", "up");
    expect(board.hal.gpio.read(pin)).toBe(true);
    board.hal.gpio.configure(pin, "output");
    board.hal.gpio.write(pin, true);
    expect(pinState(sim, "GPIO33")).toMatchObject({ mode: "output", level: true });
  });
});

test("the M5StickC Plus2 powers up with GPIO4 held high and reserved", () => {
  const { board, sim } = createSimBoard("m5stickc-plus2");
  const pin = sim.pin("POWER_HOLD");
  expect(pinState(sim, "GPIO4")).toMatchObject({ mode: "output", level: true });
  expect(() => board.hal.gpio.configure(pin, "input")).toThrow("power hold");
  expect(() => board.hal.gpio.write(pin, false)).toThrow("power hold");
  expect(board.hal.gpio.read(pin)).toBe(true);
});

test("the M5StickC Plus2 buttons press with their external pull-ups", async () => {
  const { board, sim } = createSimBoard("m5stickc-plus2");
  const program = new Program(board, {
    devices: { btn: new Button(sim.pin("BTN_A"), { activeLow: true }) },
  });
  let presses = 0;
  sim.setPin("BTN_A", true);
  program.on(program.devices.btn.press, () => {
    presses += 1;
  });
  await sim.advance(100);
  sim.pulsePin("BTN_A", false, 50);
  await sim.advance(100);
  expect(presses).toBe(1);
  program.stop();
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

  test("run spawn1 on pico, esp32 and esp32-s3", async () => {
    const pico = createSimBoard("pico");
    const lx6 = createSimBoard("esp32");
    const s3 = createSimBoard("esp32-s3");
    await runOnCore1(pico.board, pico.sim);
    await runOnCore1(lx6.board, lx6.sim);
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
