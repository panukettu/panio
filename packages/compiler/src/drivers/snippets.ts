import type { CSnippet } from "../types.ts";
import array from "./array.c" with { type: "text" };
import ble from "./ble.c" with { type: "text" };
import bme280 from "./bme280.c" with { type: "text" };
import button from "./button.c" with { type: "text" };
import canvas from "./canvas.c" with { type: "text" };
import i2c from "./i2c.c" with { type: "text" };
import led from "./led.c" with { type: "text" };
import math from "./math.c" with { type: "text" };
import neopixel from "./neopixel.c" with { type: "text" };
import ssd1306 from "./ssd1306.c" with { type: "text" };
import st7789 from "./st7789.c" with { type: "text" };
import strings from "./strings.c" with { type: "text" };
import text from "./text.c" with { type: "text" };
import wifi from "./wifi.c" with { type: "text" };

const MARKER = /^\/\* @snippet (?<name>\w+) \*\/\n/mu;

export function splitSnippets(source: string): readonly CSnippet[] {
  const [, ...parts] = source.split(MARKER);
  return parts.flatMap((name, index) =>
    index % 2 === 0 ? [{ name, code: parts[index + 1]?.trim() ?? "" }] : [],
  );
}

/** Files are ordered so that every snippet comes after the ones it uses. */
const SNIPPETS: readonly CSnippet[] = [
  math,
  text,
  array,
  canvas,
  led,
  button,
  neopixel,
  i2c,
  ssd1306,
  st7789,
  bme280,
  wifi,
  ble,
].flatMap(splitSnippets);

/** Programs that build strings and keep them have other versions of some of the helpers. */
const STRING_SNIPPETS: readonly CSnippet[] = [math, text, strings].flatMap(splitSnippets);

function withStrings(): readonly CSnippet[] {
  const versions = new Map(STRING_SNIPPETS.map((snippet) => [snippet.name, snippet]));
  const others = SNIPPETS.filter(({ name }) => !versions.has(name));
  return [...versions.values(), ...others];
}

function identifiers(code: string): readonly string[] {
  return code.match(/\w+/gu) ?? [];
}

/** The requested snippets plus everything they reference, in definition order. */
export function selectSnippets(
  requested: Iterable<string>,
  hasStrings: boolean,
): readonly CSnippet[] {
  const snippets = hasStrings ? withStrings() : SNIPPETS;
  const wanted = new Set(requested);
  for (const { name, code } of snippets.toReversed()) {
    for (const dependency of wanted.has(name) ? identifiers(code) : []) {
      wanted.add(dependency);
    }
  }
  return snippets.filter(({ name }) => wanted.has(name));
}
