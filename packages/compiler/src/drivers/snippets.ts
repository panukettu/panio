import type { CSnippet } from "../types.ts";
import ads1115 from "./ads1115.c" with { type: "text" };
import analog from "./analog.c" with { type: "text" };
import ap33772s from "./ap33772s.c" with { type: "text" };
import array from "./array.c" with { type: "text" };
import as5600 from "./as5600.c" with { type: "text" };
import at24c32 from "./at24c32.c" with { type: "text" };
import audio from "./audio.c" with { type: "text" };
import bleCentral from "./ble-central.c" with { type: "text" };
import ble from "./ble.c" with { type: "text" };
import bm8563 from "./bm8563.c" with { type: "text" };
import bme280 from "./bme280.c" with { type: "text" };
import bus from "./bus.c" with { type: "text" };
import button from "./button.c" with { type: "text" };
import buzzer from "./buzzer.c" with { type: "text" };
import camera from "./camera.c" with { type: "text" };
import canvas from "./canvas.c" with { type: "text" };
import chargers from "./chargers.c" with { type: "text" };
import ds1307 from "./ds1307.c" with { type: "text" };
import ds3231 from "./ds3231.c" with { type: "text" };
import encoder from "./encoder.c" with { type: "text" };
import ft6336u from "./ft6336u.c" with { type: "text" };
import fusb302 from "./fusb302.c" with { type: "text" };
import gc9a01 from "./gc9a01.c" with { type: "text" };
import gpio from "./gpio.c" with { type: "text" };
import gy85 from "./gy85.c" with { type: "text" };
import hal from "./hal.c" with { type: "text" };
import heapStrings from "./heap-strings.c" with { type: "text" };
import http from "./http.c" with { type: "text" };
import hx711 from "./hx711.c" with { type: "text" };
import i2c from "./i2c.c" with { type: "text" };
import ili9341 from "./ili9341.c" with { type: "text" };
import ili9486 from "./ili9486.c" with { type: "text" };
import ina219 from "./ina219.c" with { type: "text" };
import ina226 from "./ina226.c" with { type: "text" };
import ina3221 from "./ina3221.c" with { type: "text" };
import jpeg from "./jpeg.c" with { type: "text" };
import ld2410c from "./ld2410c.c" with { type: "text" };
import led from "./led.c" with { type: "text" };
import math from "./math.c" with { type: "text" };
import max7219 from "./max7219.c" with { type: "text" };
import mlx90393 from "./mlx90393.c" with { type: "text" };
import mmc5603 from "./mmc5603.c" with { type: "text" };
import motor from "./motor.c" with { type: "text" };
import mpu9xxx from "./mpu9xxx.c" with { type: "text" };
import mpu6050 from "./mpu6050.c" with { type: "text" };
import mt6701 from "./mt6701.c" with { type: "text" };
import neopixel from "./neopixel.c" with { type: "text" };
import pca9685 from "./pca9685.c" with { type: "text" };
import pulse from "./pulse.c" with { type: "text" };
import rc522 from "./rc522.c" with { type: "text" };
import sd from "./sd.c" with { type: "text" };
import shift from "./shift.c" with { type: "text" };
import sleep from "./sleep.c" with { type: "text" };
import slices from "./slices.c" with { type: "text" };
import ssd1306 from "./ssd1306.c" with { type: "text" };
import ssd1680 from "./ssd1680.c" with { type: "text" };
import st7735s from "./st7735s.c" with { type: "text" };
import st7789 from "./st7789.c" with { type: "text" };
import stepper from "./stepper.c" with { type: "text" };
import strings from "./strings.c" with { type: "text" };
import text from "./text.c" with { type: "text" };
import uart from "./uart.c" with { type: "text" };
import udp from "./udp.c" with { type: "text" };
import ultrasonic from "./ultrasonic.c" with { type: "text" };
import utf8 from "./utf8.c" with { type: "text" };
import wifi from "./wifi.c" with { type: "text" };
import ws from "./ws.c" with { type: "text" };
import xpt2046 from "./xpt2046.c" with { type: "text" };

const MARKER = /^\/\* @snippet (?<name>\w+) \*\/\n/mu;

export function splitSnippets(source: string): readonly CSnippet[] {
  const [, ...parts] = source.split(MARKER);
  return parts.flatMap((name, index) =>
    index % 2 === 0 ? [{ name, code: parts[index + 1]?.trim() ?? "" }] : [],
  );
}

/** Some calls are lowered separately, without a MethodSpec. */
function driverSnippets(source: string, driver: Required<CSnippet>["driver"]): readonly CSnippet[] {
  return splitSnippets(source).map((snippet) => ({ ...snippet, driver }));
}

/** Files are ordered so that every snippet comes after the ones it uses. */
const SNIPPETS: readonly CSnippet[] = [
  ...[math, text, strings, slices, array].flatMap((file) => driverSnippets(file, "runtime")),
  canvas,
  jpeg,
  sleep,
  gpio,
  led,
  button,
  neopixel,
  analog,
  driverSnippets(utf8, "runtime"),
  driverSnippets(uart, "Uart"),
  motor,
  buzzer,
  encoder,
  ultrasonic,
  i2c,
  bus,
  ssd1306,
  st7789,
  gc9a01,
  bme280,
  mpu6050,
  ds3231,
  ina219,
  ina226,
  ina3221,
  mt6701,
  as5600,
  hx711,
  ld2410c,
  ads1115,
  pca9685,
  st7735s,
  max7219,
  xpt2046,
  ds1307,
  bm8563,
  at24c32,
  mmc5603,
  mlx90393,
  shift,
  ili9341,
  ili9486,
  ssd1680,
  mpu9xxx,
  ft6336u,
  gy85,
  rc522,
  ap33772s,
  fusb302,
  chargers,
  driverSnippets(hal, "runtime"),
  stepper,
  driverSnippets(camera, "Camera"),
  driverSnippets(sd, "SdCard"),
  wifi,
  driverSnippets(udp, "UdpSocket"),
  driverSnippets(http, "HttpServer"),
  driverSnippets(ws, "HttpServer"),
  driverSnippets(ble, "Ble"),
  driverSnippets(bleCentral, "BleCentral"),
  pulse,
  audio,
].flatMap((file) => (typeof file === "string" ? splitSnippets(file) : file));

/** What the strings of a program need: `kept` ones count their users, and `heap` ones are built. */
export type StringUse = "heap" | "kept" | "static";

/**
 * Programs that keep strings have other versions of some of the helpers. A text only grows on the
 * heap if the program has one.
 */
function withStrings(use: StringUse): readonly CSnippet[] {
  const files = [math, text, strings, slices].flatMap((file) => driverSnippets(file, "runtime"));
  const names = new Set(files.map(({ name }) => name));
  const kept = driverSnippets(heapStrings, "runtime").filter(
    ({ name }) => use === "heap" || !names.has(name),
  );
  const versions = new Map([...files, ...kept].map((snippet) => [snippet.name, snippet]));
  const others = SNIPPETS.filter(({ name }) => !versions.has(name));
  return [...versions.values(), ...others];
}

/** Literals are matched too, because `//` inside of one starts no comment. */
const TEXT = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu;

export function identifiers(code: string): readonly string[] {
  return code.replaceAll(TEXT, " ").match(/\w+/gu) ?? [];
}

/** The requested snippets plus everything they reference, in definition order. */
export function selectSnippets(requested: Iterable<string>, use: StringUse): readonly CSnippet[] {
  const snippets = use === "static" ? SNIPPETS : withStrings(use);
  const wanted = new Set(requested);
  for (const { name, code } of snippets.toReversed()) {
    for (const dependency of wanted.has(name) ? identifiers(code) : []) {
      wanted.add(dependency);
    }
  }
  return snippets.filter(({ name }) => wanted.has(name));
}
