import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type BoardId, getBoard } from "#boards";
import { buildFirmware, defaultSearch, doctor } from "#builder";

import { linkBuildPackages } from "../link-panio.ts";
import { compile } from "./c11.ts";

const PRELUDE = `import { board } from "@0xp/panio/board";
import { AudioInput, AudioOutput, Ble, BleCentral, Button, Camera, DHT11, DS18B20, DShot, FUSB302, ILI9486, IrNec, Led, Ook433, Program, PulsePin, SSD1306, SSD1680, ST7735S, ST7789, SdCard, Servo, Stepper, UdpSocket, Wifi, decodeJpegToCanvas, deepSleep, hz, log, ms, sec, sleep, us, wakeReason } from "@0xp/panio/std";
import type { i32, u32, u8 } from "@0xp/panio/hal";
`;

/** 35 x 21 pixels with 4:2:0 chroma and restart markers, as in test/runtime/jpeg.test.ts. */
export const JPEG = Buffer.from(
  [
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAQDAwMDAgQDAwMEBAQFBgoGBgUFBgwICQcKDgwPDg4MDQ0PERYTDxAVEQ0N",
    "ExoTFRcYGRkZDxIbHRsYHRYYGRj/2wBDAQQEBAYFBgsGBgsYEA0QGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgY",
    "GBgYGBgYGBgYGBgYGBgYGBgYGBj/wAARCAAVACMDASIAAhEBAxEB/8QAGQABAQEAAwAAAAAAAAAAAAAAAAcGBAUI/8QA",
    "KxAAAQMDAgYBAwUAAAAAAAAAAQIDBAAFEQYHEhMhMTKhIxRBURUiYYHB/8QAFgEBAQEAAAAAAAAAAAAAAAAABwYF/8QA",
    "JxEAAQMEAQMDBQAAAAAAAAAAAQIDEQAEBTEhBgcSE0FRMkJxgfH/3QAEAAL/2gAMAwEAAhEDEQA/APLmn9H+Hxeqqun9",
    "H+Hxeq1Wn9H+HxeqqNl0oiPH5zjeEoGTVJ07lEMo9VxUJSJJ+ANmp2zz8kAGpm3pgPXBDSEZS0Mdh5ff/B/VULT+j/D4",
    "vVauxaSU47zFt5Uo8ROO5NUeLYodksEu83EpZhwY65T7qyEhDaElSiSSAAACckgUT2vUbmaybl6rbiuB7xpI/QgUk2Wf",
    "Sw1yrgD+1//Qo8k6btUlUCfM5UhsDjRyHFYyAR1CSOxFKn+oN49pGNSy0XnWkZc4qC3DFjSJTQ4gFAJcbQpJABAwFHGM",
    "dxilW6bWxbAQ89CxwR5JEH3EEfNRT/eLq9bqlWeOJaJPiS06SU/aSQqCYjXFUfT9ih/s6eq4W7W4sXamJYY6dPfqouxf",
    "Kj9VyOWGuX08FZyXB+McP3zSlF7KA/jXGXPpUIPJEgkAiRzyOKz+2lkzk8/bWl2PJtXlIkjSFEcgg7AO6//R6ob4bgXy",
    "GiLHlwbMgoW24bZH4VuBQA83FLUkjrgoKSM5z2xjNyLjc7pbYEe73SdcnpWUKkTX1PLDbZCg2CvJA4l8XQjGD+TSlXXb",
    "LF2lreNJYaSnehzone6Y+sbRjEdM3asegNkhIkATClpSoE7MgkfipCbRFkKL6gcrJOD1x/FKUouduXX1l51UqUZJ+SeT",
    "Qal1YAANf//Z",
  ].join(""),
  "base64",
);
export const BYTES = [...JPEG].join(",");

export const S3: BoardId = "esp32-s3-n16r8";
export const CAMERA_PINS = `xclk: board.pins.GPIO15, siod: board.pins.GPIO4, sioc: board.pins.GPIO5,
  vsync: board.pins.GPIO6, href: board.pins.GPIO7, pclk: board.pins.GPIO13,
  data: [board.pins.GPIO11, board.pins.GPIO9, board.pins.GPIO8, board.pins.GPIO10, board.pins.GPIO12,
    board.pins.GPIO18, board.pins.GPIO17, board.pins.GPIO16]`;

export interface Body {
  readonly devices?: string;
  readonly state?: string;
  /** Code between the program and its task. */
  readonly before?: string;
  readonly task: string;
}

export function program({ devices = "", state = "", before = "", task }: Body): string {
  return `${PRELUDE}
const p = new Program(board, { state: { ${state} }, devices: { ${devices} } });
${before}
p.spawn(async () => { ${task} });
`;
}

export interface Rejection extends Body {
  readonly code: string;
  readonly board?: BoardId;
}

export async function expectRejection(rejection: Rejection): Promise<void> {
  const { code, board = "pico", ...body } = rejection;
  const { diagnostics, output } = await compile({ board, source: program(body) });
  expect(new Set(diagnostics.map((entry) => entry.code as string))).toEqual(new Set([code]));
  expect(output).toBeUndefined();
}

export interface Firmware {
  readonly source: string;
  readonly symbols: readonly string[];
}

export type Firmwares = Readonly<Partial<Record<BoardId, Firmware>>>;

/** Builds each program with the toolchain of its board, unless that is missing. */
export async function testFirmwares(firmwares: Firmwares): Promise<void> {
  const cache = await mkdtemp(join(tmpdir(), "panio-track-b-"));
  const defaults = defaultSearch();
  const search = { ...defaults, cacheDir: cache };
  await linkBuildPackages(defaults.cacheDir, cache);
  afterAll(async () => {
    await rm(cache, { recursive: true });
  });
  const { boards } = await doctor({ boards: Object.keys(firmwares) as BoardId[], search });
  describe.each(boards)("$board", ({ board, ready }) => {
    test.skipIf(!ready).concurrent(
      "builds firmware out of a program with these features",
      async () => {
        const { source, symbols } = firmwares[board] ?? { source: "", symbols: [] };
        const { diagnostics, output } = await compile({ board, source });
        expect(diagnostics).toEqual([]);
        const outDir = join(cache, board);
        const appSource = join(outDir, "app.c");
        await Bun.write(appSource, output?.source ?? "");
        await Bun.write(join(outDir, "panio_gen.h"), output?.header ?? "");
        const features = { ...output?.features };
        const image = await buildFirmware({ board, appSource, outDir, features, search });
        const elf = Buffer.from(await Bun.file(image.elfPath).arrayBuffer());
        for (const symbol of symbols) expect(elf.includes(symbol)).toBe(true);
        expect(image.sramBytes).toBeLessThan(getBoard(board).sramBytes);
        expect(image.flashBytes).toBeLessThan(getBoard(board).flashBytes);
      },
      240_000,
    );
  });
}
