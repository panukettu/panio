import { expect, test } from "bun:test";

import type { Hal, SdError } from "@0xp/panio/hal";
import { createSimBoard } from "@0xp/panio/hal-sim";
import { Program, err, hz, ok } from "@0xp/panio/std";

import { VirtualSdCard } from "../../packages/hal-sim/src/sd.ts";
import { SdCard } from "../../packages/std/src/sd.ts";

const DONE = ok(undefined);

function setup() {
  const { board } = createSimBoard("pico");
  const { GP16: miso, GP17: cs, GP18: sck, GP19: mosi } = board.pins;
  const card = new VirtualSdCard();
  const hal: Hal = { ...board.hal, sd: card };
  const sd = new SdCard(board.spi0, { sck: sck!, mosi: mosi!, miso: miso!, cs: cs! });
  const program = new Program({ ...board, hal }, { devices: { sd } });
  return { board, card, sd, program };
}

async function mounted() {
  const context = setup();
  expect(await context.sd.mount()).toEqual(DONE);
  return context;
}

test("SPI and SDMMC cards mount with their wiring and default clocks", async () => {
  const { card, sd, board } = await mounted();
  expect(card.config).toMatchObject({
    sdmmc: false,
    bus: board.spi0,
    sck: { id: 18 },
    mosi: { id: 19 },
    miso: { id: 16 },
    cs: { id: 17 },
    freqHz: 12_000_000,
  });
  sd.detachHal();
  expect(card.isMounted()).toBe(false);

  const { board: s3 } = createSimBoard("esp32-s3-n16r8");
  const { SD_CMD: cmd, SD_CLK: clk, SD_D0: d0 } = s3.pins;
  const wiring = { cmd: cmd!, clk: clk!, d0: d0! };
  for (const [options, freqHz] of [
    [wiring, 20_000_000],
    [{ ...wiring, frequency: hz(40_000_000) }, 40_000_000],
  ] as const) {
    const mmc = new SdCard(options);
    mmc.attachHal({ ...s3.hal, sd: card });
    expect(await mmc.mount()).toEqual(DONE);
    expect(card.config).toMatchObject({
      sdmmc: true,
      cmd: { id: 38 },
      clk: { id: 39 },
      d0: { id: 40 },
      freqHz,
    });
  }
});

test("every operation needs a mounted card, and files outlive an unmount", async () => {
  const { sd, program } = setup();
  const operations = [
    () => sd.read("a", [0]),
    () => sd.readText("a"),
    () => sd.write("a", "x"),
    () => sd.append("a", "x"),
    () => sd.remove("a"),
    () => sd.stat("a"),
    () => sd.mkdir("a"),
  ];
  for (const operation of operations) {
    expect(await operation()).toEqual(err("not_mounted"));
  }
  expect(sd.isMounted()).toBe(false);
  await sd.mount();
  expect(sd.isMounted()).toBe(true);
  await sd.write("a", "kept");
  sd.unmount();
  expect(sd.isMounted()).toBe(false);
  expect(await sd.readText("a")).toEqual(err("not_mounted"));
  await sd.mount();
  expect(await sd.readText("a")).toEqual(ok("kept"));
  program.stop();
  sd.detachHal();
  expect(await sd.mount()).toEqual(err("not_mounted"));
});

test("a board without SD support answers invalid", async () => {
  const { sd } = setup();
  sd.attachHal(createSimBoard("arduino-nano").board.hal);
  expect(await sd.mount()).toEqual(err("invalid"));
  expect(sd.isMounted()).toBe(false);
});

test("a pulled card fails until it is inserted and mounted again", async () => {
  const { card, sd } = setup();
  card.setCardPresent(false);
  expect(await sd.mount()).toEqual(err("no_card"));
  expect(sd.isMounted()).toBe(false);
  card.setCardPresent(true);
  await sd.mount();
  await sd.write("a", "x");
  card.setCardPresent(false);
  expect(await sd.readText("a")).toEqual(err("no_card"));
  card.setCardPresent(true);
  expect(await sd.readText("a")).toEqual(err("no_card"));
  await sd.mount();
  expect(await sd.readText("a")).toEqual(ok("x"));
});

test("write replaces, append extends, and both copy their input", async () => {
  const { sd } = await mounted();
  const data = [1, 2, 3];
  const pending = sd.write("log.bin", data);
  data[0] = 9;
  expect(await pending).toEqual(DONE);
  expect(await sd.append("log.bin", Uint8Array.of(4, 5))).toEqual(DONE);
  const into = [0, 0, 0, 0, 0, 7];
  expect(await sd.read("log.bin", into)).toEqual(ok(5));
  expect(into).toEqual([1, 2, 3, 4, 5, 7]);
  expect(await sd.write("log.bin", [])).toEqual(DONE);
  expect(await sd.stat("log.bin")).toEqual(ok({ size: 0, isDir: false }));
  expect(await sd.append("new.txt", "ä")).toEqual(DONE);
  expect(await sd.append("new.txt", "ö")).toEqual(DONE);
  expect(await sd.readText("new.txt")).toEqual(ok("äö"));
});

test("operations run in call order", async () => {
  const { sd } = await mounted();
  const results = await Promise.all([
    sd.append("a", "1"),
    sd.append("a", "2"),
    sd.readText("a"),
    sd.remove("a"),
    sd.stat("a"),
  ]);
  expect(results).toEqual([DONE, DONE, ok("12"), DONE, err("not_found")]);
});

test("reads a file in chunks until its end", async () => {
  const { sd } = await mounted();
  await sd.write("data", [10, 11, 12, 13, 14]);
  const chunk = new Uint8Array(2);
  const seen: number[] = [];
  for (let offset = 0; offset < 6; offset += 2) {
    const result = await sd.read("data", chunk, offset);
    seen.push(...chunk.subarray(0, result.ok ? result.value : 0));
  }
  expect(seen).toEqual([10, 11, 12, 13, 14]);
  expect(await sd.read("data", chunk, 5)).toEqual(ok(0));
  expect(await sd.read("data", chunk, 1000)).toEqual(ok(0));
});

test("text longer than its limit overflows, counted in bytes", async () => {
  const { sd } = await mounted();
  await sd.write("t", "aä");
  expect(await sd.readText("t", 3)).toEqual(ok("aä"));
  expect(await sd.readText("t", 2)).toEqual(err("buffer_overflow"));
  await sd.write("t", "x".repeat(513));
  expect(await sd.readText("t")).toEqual(err("buffer_overflow"));
});

test("readText repairs invalid UTF-8 per byte and checks the repaired byte length", async () => {
  const { sd } = await mounted();
  await sd.write("bad", [0xff, 0xff]);
  expect(await sd.readText("bad", 4)).toEqual(err("buffer_overflow"));
  expect(await sd.readText("bad", 6)).toEqual(ok("\uFFFD\uFFFD"));
  await sd.write("trunc", [0xe2, 0x82]);
  expect(await sd.readText("trunc", 6)).toEqual(ok("\uFFFD\uFFFD"));
});

test("text keeps its byte order mark", async () => {
  const { sd } = await mounted();
  await sd.write("t", "\uFEFFhi");
  expect(await sd.stat("t")).toEqual(ok({ size: 5, isDir: false }));
  expect(await sd.readText("t")).toEqual(ok("\uFEFFhi"));
});

test.each([
  ["straße.txt", "STRASSE.TXT"],
  ["ı", "I"],
  ["ſ", "S"],
  ["µ", "Μ"],
  ["ﬁ", "FI"],
  ["𐐨", "𐐀"],
])("%s and %s are different files", async (first, second) => {
  const { sd } = await mounted();
  await sd.write(first, "1");
  await sd.write(second, "2");
  expect(await sd.readText(first)).toEqual(ok("1"));
  expect(await sd.readText(second)).toEqual(ok("2"));
});

test.each([
  ["azäöÿ", "AZÄÖŸ"],
  ["ωя", "ΩЯ"],
  ["ᾳ", "ᾼ"],
])("%s and %s are the same file", async (first, second) => {
  const { sd } = await mounted();
  await sd.write(first, "1");
  expect(await sd.readText(second)).toEqual(ok("1"));
});

test("directories hold files and are removed only when empty", async () => {
  const { sd } = await mounted();
  expect(await sd.write("logs/a.txt", "1")).toEqual(err("not_found"));
  expect(await sd.mkdir("logs/2026")).toEqual(err("not_found"));
  expect(await sd.mkdir("/logs")).toEqual(DONE);
  expect(await sd.mkdir("logs/")).toEqual(err("exists"));
  expect(await sd.write("//logs//a.txt", "1")).toEqual(DONE);
  expect(await sd.stat("logs")).toEqual(ok({ size: 0, isDir: true }));
  expect(await sd.stat("LOGS/A.TXT")).toEqual(ok({ size: 1, isDir: false }));
  expect(await sd.mkdir("logs/a.txt")).toEqual(err("exists"));
  expect(await sd.write("logs/a.txt/b", "1")).toEqual(err("not_found"));
  expect(await sd.write("logs", "1")).toEqual(err("invalid"));
  expect(await sd.readText("logs")).toEqual(err("not_found"));
  expect(await sd.remove("logs")).toEqual(err("invalid"));
  expect(await sd.remove("logs/a.txt")).toEqual(DONE);
  expect(await sd.remove("logs/a.txt")).toEqual(err("not_found"));
  expect(await sd.remove("logs")).toEqual(DONE);
});

test.each([
  "",
  "/",
  "..",
  "../a",
  "a/../b",
  "a/..",
  "./a",
  "a/.. /b",
  "a/.../b",
  "..\\a",
  "a\0b",
  "a\nb",
  "0:/a",
  "a?",
  `/${"x".repeat(248)}`,
])("rejects the path %j", async (path) => {
  const { sd } = await mounted();
  const invalid: SdError = "invalid";
  expect(await sd.write(path, "x")).toEqual(err(invalid));
  expect(await sd.readText(path)).toEqual(err(invalid));
  expect(await sd.stat(path)).toEqual(err(invalid));
  expect(await sd.mkdir(path)).toEqual(err(invalid));
  expect(await sd.remove(path)).toEqual(err(invalid));
});

test("accepts dots inside names and the longest path", async () => {
  const { sd } = await mounted();
  for (const path of [".hidden", "a..b", "x".repeat(247)]) {
    expect(await sd.write(path, "x")).toEqual(DONE);
    expect(await sd.stat(path)).toEqual(ok({ size: 1, isDir: false }));
  }
});

test("a full card keeps what fits and takes more after a removal", async () => {
  const { card, sd } = await mounted();
  card.setCapacityBytes(6);
  expect(await sd.write("a", "1234")).toEqual(DONE);
  expect(await sd.write("b", "5678")).toEqual(err("no_space"));
  expect(await sd.readText("b")).toEqual(ok("56"));
  expect(await sd.append("a", "x")).toEqual(err("no_space"));
  expect(await sd.readText("a")).toEqual(ok("1234"));
  expect(await sd.write("a", "4321")).toEqual(DONE);
  expect(await sd.remove("b")).toEqual(DONE);
  expect(await sd.append("a", "56")).toEqual(DONE);
  expect(await sd.readText("a")).toEqual(ok("432156"));
  expect(() => card.setCapacityBytes(-1)).toThrow(RangeError);
});
