import { expect, test } from "bun:test";

import { err, ok } from "@0xp/panio/hal";
import { createSimBoard } from "@0xp/panio/hal-sim";
import { Canvas } from "@0xp/panio/std/gfx";
import { decodeJpegToCanvas } from "@0xp/panio/std/jpeg";

import { VirtualCamera, type VirtualCameraOptions } from "../../packages/hal-sim/src/camera.ts";
import { Camera, type CameraOptions } from "../../packages/std/src/camera.ts";

const WIDTH = 160;
const HEIGHT = 120;
const SIZE = { width: WIDTH, height: HEIGHT };

function setup(options: Partial<CameraOptions> = {}, hardware: VirtualCameraOptions = {}) {
  const { board, sim } = createSimBoard("esp32-s3-n16r8");
  const pin = (name: string) => sim.pin(`CAM_${name}`);
  const camera = new Camera({
    xclk: pin("XCLK"),
    siod: pin("SIOD"),
    sioc: pin("SIOC"),
    vsync: pin("VSYNC"),
    href: pin("HREF"),
    pclk: pin("PCLK"),
    data: [
      ...([pin("Y2"), pin("Y3"), pin("Y4"), pin("Y5")] as const),
      ...([pin("Y6"), pin("Y7"), pin("Y8"), pin("Y9")] as const),
    ],
    ...options,
  });
  const sensor = new VirtualCamera(hardware);
  camera.attachHal({ ...board.hal, camera: sensor });
  return { camera, sensor, board };
}

async function capture(camera: Camera): Promise<Uint8Array> {
  const buffer = new Uint8Array(200_000);
  const frame = await camera.capture(buffer);
  if (!frame.ok) throw new Error(frame.error);
  expect(frame.value).toMatchObject(SIZE);
  return buffer.slice(0, frame.value.length);
}

test("a camera opens once, resets its controls and closes with its program", async () => {
  const { camera, sensor } = setup();
  const buffer = new Uint8Array(32_768);
  expect(await camera.capture(buffer)).toEqual(err("invalid"));
  expect(camera.setControl("vflip", 1)).toEqual(err("invalid"));
  expect(camera.init()).toEqual(ok(undefined));
  expect(camera.init()).toEqual(err("busy"));
  expect(await camera.capture(buffer)).toMatchObject({ value: { width: 320, height: 240 } });
  expect(camera.setControl("vflip", 1)).toEqual(ok(undefined));

  camera.deinit();
  expect(await camera.capture(buffer)).toEqual(err("invalid"));
  expect(camera.init()).toEqual(ok(undefined));
  expect(sensor.controls.vflip).toBe(0);

  camera.detachHal();
  expect(sensor.isOpen).toBe(false);
  expect(camera.init()).toEqual(err("invalid"));
  camera.attachHal(createSimBoard("pico").board.hal);
  expect(camera.init()).toEqual(err("invalid"));
});

test.each([{ width: 321 }, { width: 240 }, { jpegQuality: 64 }])(
  "%p does not open the camera",
  (options) => {
    const { camera, sensor } = setup(options);
    expect(camera.init()).toEqual(err("invalid"));
    expect(sensor.isOpen).toBe(false);
  },
);

test("a board without PSRAM only opens a camera that does not ask for it", () => {
  const hardware = { hasPsram: false };
  expect(setup({ usePsram: true }, hardware).camera.init()).toEqual(err("invalid"));
  expect(setup({ usePsram: false }, hardware).camera.init()).toEqual(ok(undefined));
  expect(setup({ usePsram: true }).camera.init()).toEqual(ok(undefined));
});

test("controls keep to the ranges of the sensors", () => {
  const { camera, sensor } = setup({ jpegQuality: 20 });
  camera.init();
  expect(sensor.controls).toMatchObject({ hmirror: 0, vflip: 0, quality: 20 });
  for (const [control, value] of [
    ["hmirror", 1],
    ["quality", 63],
    ["brightness", -2],
    ["contrast", 2],
    ["saturation", 1],
  ] as const) {
    expect(camera.setControl(control, value)).toEqual(ok(undefined));
    expect(sensor.controls[control]).toBe(value);
  }
  expect(camera.setControl("hmirror", 2)).toEqual(err("invalid"));
  expect(camera.setControl("quality", 64)).toEqual(err("invalid"));
  expect(camera.setControl("brightness", -3)).toEqual(err("invalid"));
  expect(sensor.controls).toMatchObject({ hmirror: 1, quality: 63, brightness: -2 });
});

test("a frame larger than the buffer overruns and leaves the buffer alone", async () => {
  const { camera, sensor } = setup({ ...SIZE, format: "gray8" });
  camera.init();
  const small = new Uint8Array(WIDTH * HEIGHT - 1);
  expect(await camera.capture(small)).toEqual(err("overrun"));
  expect(small.every((byte) => byte === 0)).toBe(true);
  expect(await capture(camera)).toHaveLength(WIDTH * HEIGHT);

  const picture = Uint8Array.of(1, 2, 3);
  sensor.setNextFrame(picture, 3, 1);
  picture.fill(9);
  expect(await camera.capture(small)).toEqual(ok({ length: 3, width: 3, height: 1 }));
  expect([...small.subarray(0, 4)]).toEqual([1, 2, 3, 0]);
  expect(await capture(camera)).toHaveLength(WIDTH * HEIGHT);
});

interface View {
  readonly hmirror: 0 | 1;
  readonly vflip: 0 | 1;
}

const VIEWS: readonly View[] = [
  { hmirror: 0, vflip: 0 },
  { hmirror: 1, vflip: 0 },
  { hmirror: 0, vflip: 1 },
];

async function shoot(format: "jpeg" | "rgb565" | "gray8", { hmirror, vflip }: View) {
  const { camera } = setup({ ...SIZE, format });
  camera.init();
  camera.setControl("hmirror", hmirror);
  camera.setControl("vflip", vflip);
  return capture(camera);
}

test.each(VIEWS)("a JPEG decodes onto an rgb565 canvas like the raw frame, %p", async (view) => {
  const canvas = new Canvas(WIDTH, HEIGHT, "rgb565");
  expect(decodeJpegToCanvas(await shoot("jpeg", view), canvas)).toEqual(ok(SIZE));
  const raw = new Canvas(WIDTH, HEIGHT, "rgb565");
  raw.raw().set(await shoot("rgb565", view));

  const channels = (color: number) => [color >> 11, (color >> 5) & 63, color & 31] as const;
  let worst = 0;
  for (let index = 0; index < WIDTH * HEIGHT; index += 1) {
    const at = [index % WIDTH, Math.floor(index / WIDTH)] as const;
    const [r, g, b] = channels(canvas.getPixel(...at));
    const [rawR, rawG, rawB] = channels(raw.getPixel(...at));
    worst = Math.max(worst, Math.abs(r - rawR), Math.abs(g - rawG) / 2, Math.abs(b - rawB));
  }
  expect(worst).toBeLessThan(3);
  const [left] = channels(canvas.getPixel(4, 60));
  const [right] = channels(canvas.getPixel(155, 60));
  expect(left < right).toBe(view.hmirror === 0);
  const [, top] = channels(canvas.getPixel(80, 4));
  const [, bottom] = channels(canvas.getPixel(80, 115));
  expect(top < bottom).toBe(view.vflip === 0);
});

test.each(VIEWS)("a JPEG decodes onto a mono1 canvas like the gray frame, %p", async (view) => {
  const canvas = new Canvas(WIDTH, HEIGHT, "mono1");
  expect(decodeJpegToCanvas(await shoot("jpeg", view), canvas)).toEqual(ok(SIZE));
  const gray = await shoot("gray8", view);
  const clear = [...gray.entries()].filter(([, level]) => Math.abs(level - 128) > 16);
  expect(new Set(clear.map(([, level]) => level > 128))).toEqual(new Set([true, false]));
  const wrong = clear.filter(
    ([index, level]) =>
      canvas.getPixel(index % WIDTH, Math.floor(index / WIDTH)) !== Number(level >= 128),
  );
  expect(wrong).toEqual([]);
});

test("a worse quality makes smaller JPEGs of every frame size", async () => {
  for (const [width, height] of [
    [400, 296],
    [1600, 1200],
  ] as const) {
    const { camera } = setup({ width, height, jpegQuality: 0 });
    camera.init();
    const buffer = new Uint8Array(400_000);
    const best = await camera.capture(buffer);
    camera.setControl("quality", 63);
    const worst = await camera.capture(buffer);
    if (!best.ok || !worst.ok) throw new Error("capture failed");
    expect(worst.value.length).toBeLessThan(best.value.length);
    const canvas = new Canvas(200, 150, "rgb565");
    expect(
      decodeJpegToCanvas(buffer.subarray(0, worst.value.length), canvas, { scaleShift: 3 }),
    ).toEqual(ok({ width: width / 8, height: height / 8 }));
  }
});
