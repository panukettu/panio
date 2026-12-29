import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type BoardId, getBoard } from "#boards";
import { buildFirmware, defaultSearch, doctor } from "#builder";

import { compile } from "../compiler/c11.ts";
import { linkBuildPackages } from "../link-panio.ts";

const boards: BoardId[] = [
  "arduino-nano",
  "arduino-uno-v2",
  "pico",
  "pico2w",
  "esp32-c3",
  "esp32-s3",
];
const cacheDir = await mkdtemp(join(tmpdir(), "panio-persist-build-"));
const search = { ...defaultSearch(), cacheDir };
await linkBuildPackages(defaultSearch().cacheDir, cacheDir);
const ready = await doctor({ boards, search });
afterAll(async () => rm(cacheDir, { recursive: true }));

function checkCoreLockout(functions: string[]) {
  const notify = functions.find((fn) => fn.includes("<panio_hal_core_notify>:"));
  // Load the target core's alarm by index. The FIFO belongs to the lockout handler.
  expect(notify).toMatch(/\bldr(?:\.w)?\s+r0, \[r\d+, r\d+[^]*<hardware_alarm_force_irq>/u);
  const launch = functions.find((fn) => fn.includes("<panio_hal_core1_launch>:"));
  expect(launch).toMatch(
    /<multicore_launch_core1>\n([\da-f]+):.*<multicore_lockout_ready>[^]*\bbeq(?:\.n)?\s+\1 /u,
  );
}

async function checkRamCode(elf: string) {
  const tools = ready.toolchains.find(({ id }) => id === "arm-none-eabi-gcc")?.installed;
  if (!tools) throw new Error("missing ARM toolchain");
  const dump = join(tools.root, "bin", "arm-none-eabi-objdump");
  const child = Bun.spawn([dump, "-d", elf]);
  const functions = (await child.stdout.text()).split("\n\n");
  expect(await child.exited).toBe(0);
  checkCoreLockout(functions);
  for (const name of [
    "multicore_lockout_handler",
    "flash_range_erase",
    "flash_range_program",
    "flash_enable_xip_via_boot2",
  ]) {
    const body = functions.find((fn) => fn.includes(`<${name}>:`));
    expect(body).toMatch(/^200[\da-f]+ </u);
    if (name === "multicore_lockout_handler") {
      expect(body).toMatch(/\bsev\b[^]*\bwfe\b/u);
      expect(body).not.toMatch(/\bblx?\s/u);
    }
    if (name === "flash_enable_xip_via_boot2") {
      expect(body).toMatch(/\.word\s+0x200[\da-f]{5}/u);
    }
    // The range assertions run before exiting XIP. Indirect calls go to ROM or copied boot2.
    const calls = body?.split("\n").filter((line) => /\s(?:bl|b\.w|b\.n)\s/u.test(line));
    const allowed =
      /\s200[\da-f]{5} <(?:flash_(?:init_boot2_copyout|save_hardware_state|enable_xip_via_boot2|restore_hardware_state)|__hard_assertion_failure_veneer|\w+\+0x[\da-f]+)>$/u;
    expect(calls?.filter((line) => !allowed.test(line))).toEqual([]);
  }
}

function program(board: BoardId) {
  const { cores } = getBoard(board);
  let device = "";
  let start = "";
  if (board === "pico2w") {
    device = "wifi: new Wifi(board.wifi)";
    start = 'await p.devices.wifi.connect("home", "secret");';
  }
  if (board === "esp32-s3") {
    device = `ble: new Ble(board.ble, { name: "panio", service: "181a",
      characteristics: { on: { uuid: "ff01", type: "bool", write: true } } })`;
    start = "await p.devices.ble.startAdvertising();";
  }
  return `import { board } from "@0xp/panio/board";
    import { Program, Wifi, Ble, log, ms, sleep, deepSleep } from "@0xp/panio/std";
    const p = new Program(board, { state: { led: { on: false }, mode: "a" as "a" | "b" },
      devices: { ${device} }, persist: ["led", "mode"] });
    log(p.state.mode);
    p.spawn(async () => { ${start} await sleep(ms(3000)); deepSleep(); });
    p.${cores === 2 ? "spawn1" : "spawn"}(async () => {
      p.state.led.on = !p.state.led.on;
      p.state.mode = "b";
    });`;
}

for (const { board, ready: installed } of ready.boards) {
  test.skipIf(!installed)(
    `${board} links persistent state with the space kept out of the image`,
    async () => {
      const { diagnostics, output, memory } = await compile({ board, source: program(board) });
      if (!output) throw new Error(JSON.stringify(diagnostics));
      expect(output.features.persist).toBe(true);
      expect(memory?.items.some(({ name }) => name.includes("persist"))).toBe(true);
      const outDir = join(cacheDir, board);
      const appSource = join(outDir, "app.c");
      await Bun.write(appSource, output.source);
      await Bun.write(join(outDir, "panio_gen.h"), output.header);
      const options = { board, appSource, outDir, features: output.features, search };
      const build = await buildFirmware(options);
      const { hal, flashBytes, sramBytes } = getBoard(board);
      expect(build.sramBytes).toBeLessThan(sramBytes);
      if (hal === "rp2") {
        await checkRamCode(build.elfPath);
        const region = await Bun.file(join(outDir, "linker/pico_flash_region.ld")).text();
        expect(build.flashLimitBytes).toBe(flashBytes - (board === "pico" ? 4 : 5) * 4096);
        expect(region).toContain(`LENGTH = ${flashBytes - (board === "pico" ? 4 : 5) * 4096}`);
      }
      if (hal === "esp32") {
        const image = Buffer.from(await Bun.file(build.artifactPath).arrayBuffer());
        const entry = 0x8060;
        expect(image.readUInt16LE(entry + 2)).toBe(0x0201);
        const offset = image.readUInt32LE(entry + 4);
        expect(offset + image.readUInt32LE(entry + 8)).toBe(flashBytes);
        expect(image.readUInt32LE(0x8048) + 0x10000).toBe(offset);
        expect(image.length).toBeLessThanOrEqual(offset);
        if (board === "esp32-c3") {
          const bytes = offset - image.length + 1024;
          const asset = `__attribute__((used, retain)) const unsigned char asset[${bytes}] = {1};`;
          await Bun.write(appSource, output.source + "\n" + asset);
          await expect(buildFirmware(options)).rejects.toThrow(
            "overlaps the persisted state partition",
          );
        }
      }
    },
    180_000,
  );
}
