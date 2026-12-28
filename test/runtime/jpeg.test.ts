import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { Canvas, type PixelFormat } from "@0xp/panio/std/gfx";

import { decodeJpegToCanvas, type JpegDecodeOptions } from "../../packages/std/src/jpeg.ts";

// libjpeg-turbo cjpeg -quality 88 -optimize -restart 2B, djpeg -nosmooth -rgb samples.
const fixtures = [
  {
    mode: "1x1",
    data: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAQDAwMDAgQDAwMEBAQFBgoGBgUFBgwICQcKDgwPDg4MDQ0PERYTDxAVEQ0NExoTFRcYGRkZDxIbHRsYHRYYGRj/2wBDAQQEBAYFBgsGBgsYEA0QGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBj/wAARCAAVACMDAREAAhEBAxEB/8QAGAAAAwEBAAAAAAAAAAAAAAAABgcIBQT/xAArEAABAwMCBgEDBQAAAAAAAAABAgMEBQYRAAcSEyExMqEjFEFRFSJhgcH/xAAZAQADAQEBAAAAAAAAAAAAAAAFBgcECAP/xAArEQABAwMEAgEEAQUAAAAAAAABAgMRAAQFEiExQQZhBxMiQlFicYGh0fH/3QAEAAL/2gAMAwEAAhEDEQA/AJct+z/D4vWieLuOKHtZD3TVt+z/AA+L1qi4u44om1kPdf/QwG7YD1QQ0hGUtDHYeX3/AMH9ayfJnkqchmE2bS5QwI6jWd1QRvxpSQeFJIgbkuOKu9Deo90wrfs/w+L1oZi3+KYWsh7r/9FjyTbdKkqgT5nKkNgcaOQ4rGQCOoSR2I0z2lldPspcbTIPsf7pxyfybgcVcqsr240uJiRpWYkAjcJI4I7pKW/Z/h8XrShi3+KgzWQ91//SLaLaiI8fnON4SgZOm1WbYxdm5fXJhDYJPEn9ASQJJ2AnckCky2vStQSO6IaFaSnHeYtvKlHiJx3J1y7bZJ27fXcvqlayVE7CSTJMDbn9U8sXwSAB1X//06Vi0KHRKBLrNRKWYcGOuU+6shIQ2hJUokkgAAAnJIGk7BBdy82w0JUogAeyYHFEn8yLW3cuCkq0AmEiVGBMAdk8AdmpxuDePaRi5ZaKzekZc4qC3DFjSJTQ4gFAJcbQpJABAwFHGMdxjV0Vf2+KiyflCkASCkg7id9uwZ/vXLlx435V5A8vKuWxl0k7qSkjeI0rVqAEQkH8QI2iv//UZ1v0KH+zp60v4t07VBGrpdcW7W4sXamJQY6be/VRVi+VH6rkcsNcvp4KzkuD8Y4fvnWjy+2eyWOTj23NAWQVGNUhO8RtH3QZB6jgmqz8ceKK8lW+svfT+lp/HVOrV/JMRp9zPqv/1cob4bgVyGiLHlwaMgoW24aZH4VuBQA83FLUkjrgoKSM5z2wB8e8IxdqoLUkuHYjUdhHoAAz2DI/zVrxPx7h7NetaVOmQRrMgR6SEgg9hQI2/rIZuRUanVKbAj1eqTqk9KyhUia+p5YbbIUGwV5IHEvi6EYwfyddJ/H9gwwtSmUBAT0AAJO07R0I/wCUA+WcoMTi2cXYtJbQ+olWkAD7NO0AcklJkEH7Y3Br/9aWTSIshRfUDlZJweuP414ZfMu5W9ev3JlxRVBMwCdkz2EiANhsBsOKwtPKQgJHVf/Z",
    points: [
      [2, 2, 19, 29, 39],
      [8, 1, 61, 35, 109],
      [17, 14, 162, 207, 42],
      [34, 20, 43, 61, 47],
      [0, 20, 61, 219, 100],
      [31, 8, 240, 184, 197],
      [6, 10, 71, 129, 130],
    ],
  },
  {
    mode: "2x1",
    data: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAQDAwMDAgQDAwMEBAQFBgoGBgUFBgwICQcKDgwPDg4MDQ0PERYTDxAVEQ0NExoTFRcYGRkZDxIbHRsYHRYYGRj/2wBDAQQEBAYFBgsGBgsYEA0QGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBj/wAARCAAVACMDASEAAhEBAxEB/8QAGAABAAMBAAAAAAAAAAAAAAAABwAGCAT/xAArEAABAwMCBgEDBQAAAAAAAAABAgMEAAURBgcSEyExMqEjFEFRFSJhgcH/xAAZAQACAwEAAAAAAAAAAAAAAAAEBwUGCAP/xAAoEQABAgUDBAIDAQAAAAAAAAABAhEAAwQFIQYSMSJBUWEHcRQykdH/3QAEAAL/2gAMAwEAAhEDEQA/AMuaf0f4fF6pV0/o/wAPi9VddL1H6xwpLh7i3t6YD1wQ0hGUtDHYeX3/AMH9Uhaf0f4fF6pbXO7Cuv8AVT0lxv2g44SyRx2xg9xmGTa67bKSI//QR5J03apKoE+ZypDYHGjkOKxkAjqEkdiKlWyTbqyZLStKMEA8j/YtNV8sadpJy6afVMtBKSNkwsQWIcJI58YgU0/o/wAPi9Uo2XSiI8fnON4SgZNQ1juKKSQqomnpQCo/QDnnEJiiryogAx//0U6xaSU47zFt5Uo8ROO5NI8WxQ7JYJd5uJSzDgx1yn3VkJCG0JKlEkkAAAE5JApWaYqZlVOBOVrP9JPr34gyTdBJllbE7Q7DJLdh7jOOoN49pGNSy0XnWkZc4qC3DFjSJTQ4gFAJcbQpJABAwFHGMdxipWlTeaSjP40xW1SOkgguCMEHHaMvzNGapuKjWqpi8zrytAPVnIUvcDng5HfMf//STtP2KH+zp6ri3a3Fi7UxLDHTp79VF2L5UfquRyw1y+ngrOS4Pxjh++agymZUWmfIQraVp2uzsFYOPowsND25V7u0i3leze+WdtqSrhx4bmCkb4bgXyGiLHlwbMgoW24bZH4VuBQA83FLUkjrgoKSM5z2xTNyLjc7pbYEe73SdcnpWUKkTX1PLDbZCg2CvJA4l8XQjGD+TTH+KdOUNtqpKZCXU77jlWM84bxhh5eNVXu0UWmNNVcyiQ6ynaVKYqZagg5ZgGVwAHbzmP/TyybRFkKL6gcrJOD1x/FSgKuvXVz5lSrlZKjl+S/Pf7gNFQpKQI//2Q==",
    points: [
      [2, 2, 19, 29, 39],
      [8, 1, 61, 34, 113],
      [17, 14, 168, 202, 56],
      [34, 20, 39, 69, 15],
      [0, 20, 60, 218, 107],
      [31, 8, 254, 178, 191],
      [6, 10, 73, 125, 147],
    ],
  },
  {
    mode: "2x2",
    data: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAQDAwMDAgQDAwMEBAQFBgoGBgUFBgwICQcKDgwPDg4MDQ0PERYTDxAVEQ0NExoTFRcYGRkZDxIbHRsYHRYYGRj/2wBDAQQEBAYFBgsGBgsYEA0QGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBj/wAARCAAVACMDASIAAhEBAxEB/8QAGQABAQEAAwAAAAAAAAAAAAAAAAcGBAUI/8QAKxAAAQMDAgYBAwUAAAAAAAAAAQIDBAAFEQYHEhMhMTKhIxRBURUiYYHB/8QAFgEBAQEAAAAAAAAAAAAAAAAABwYF/8QAJxEAAQMEAQMDBQAAAAAAAAAAAQIDEQAEBTEhBgcSE0FRMkJxgfH/3QAEAAL/2gAMAwEAAhEDEQA/APLmn9H+Hxeqqun9H+Hxeq1Wn9H+HxeqqNl0oiPH5zjeEoGTVJ07lEMo9VxUJSJJ+ANmp2zz8kAGpm3pgPXBDSEZS0Mdh5ff/B/VULT+j/D4vVauxaSU47zFt5Uo8ROO5NUeLYodksEu83EpZhwY65T7qyEhDaElSiSSAAACckgUT2vUbmaybl6rbiuB7xpI/QgUk2WfSw1yrgD+1//Qo8k6btUlUCfM5UhsDjRyHFYyAR1CSOxFKn+oN49pGNSy0XnWkZc4qC3DFjSJTQ4gFAJcbQpJABAwFHGMdxilW6bWxbAQ89CxwR5JEH3EEfNRT/eLq9bqlWeOJaJPiS06SU/aSQqCYjXFUfT9ih/s6eq4W7W4sXamJYY6dPfqouxfKj9VyOWGuX08FZyXB+McP3zSlF7KA/jXGXPpUIPJEgkAiRzyOKz+2lkzk8/bWl2PJtXlIkjSFEcgg7AO6//R6ob4bgXyGiLHlwbMgoW24bZH4VuBQA83FLUkjrgoKSM5z2xjNyLjc7pbYEe73SdcnpWUKkTX1PLDbZCg2CvJA4l8XQjGD+TSlXXbLF2lreNJYaSnehzone6Y+sbRjEdM3asegNkhIkATClpSoE7MgkfipCbRFkKL6gcrJOD1x/FKUouduXX1l51UqUZJ+SeTQal1YAANf//Z",
    points: [
      [2, 2, 20, 27, 45],
      [8, 1, 61, 35, 108],
      [17, 14, 160, 210, 37],
      [34, 20, 40, 68, 19],
      [0, 20, 70, 212, 110],
      [31, 8, 237, 188, 183],
      [6, 10, 70, 129, 135],
    ],
  },
  {
    mode: "gray",
    data: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAQDAwMDAgQDAwMEBAQFBgoGBgUFBgwICQcKDgwPDg4MDQ0PERYTDxAVEQ0NExoTFRcYGRkZDxIbHRsYHRYYGRj/wAALCAAVACMBAREA/8QAGAAAAwEBAAAAAAAAAAAAAAAABgcIBQT/xAArEAABAwMCBgEDBQAAAAAAAAABAgMEBQYRAAcSEyExMqEjFEFRFSJhgcH/3QAEAAL/2gAIAQEAAD8Aly37P8Pi9aatv2f4fF61/9DAbtgPVBDSEZS0Mdh5ff8Awf1phW/Z/h8XrX//0WPJNt0qSqBPmcqQ2Bxo5DisZAI6hJHYjSUt+z/D4vWv/9ItotqIjx+c43hKBk6IaFaSnHeYtvKlHiJx3J1//9OlYtCh0SgS6zUSlmHBjrlPurISENoSVKJJIAAAJySBqcbg3j2kYuWWis3pGXOKgtwxY0iU0OIBQCXG0KSQAQMBRxjHcY1//9RnW/Qof7OnrXFu1uLF2piUGOm3v1UVYvlR+q5HLDXL6eCs5Lg/GOH751//1cob4bgVyGiLHlwaMgoW24aZH4VuBQA83FLUkjrgoKSM5z2wGbkVGp1SmwI9Xqk6pPSsoVImvqeWG2yFBsFeSBxL4uhGMH8nX//Wlk0iLIUX1A5WScHrj+Nf/9k=",
    points: [
      [2, 2, 27, 27, 27],
      [8, 1, 51, 51, 51],
      [17, 14, 175, 175, 175],
      [34, 20, 54, 54, 54],
      [0, 20, 158, 158, 158],
      [31, 8, 202, 202, 202],
      [6, 10, 112, 112, 112],
    ],
  },
  {
    mode: "1x2 (4:4:0)",
    data: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAQDAwMDAgQDAwMEBAQFBgoGBgUFBgwICQcKDgwPDg4MDQ0PERYTDxAVEQ0NExoTFRcYGRkZDxIbHRsYHRYYGRj/2wBDAQQEBAYFBgsGBgsYEA0QGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBj/wAARCAAVACMDARIAAhEBAxEB/8QAFwAAAwEAAAAAAAAAAAAAAAAAAAYHCP/EAC8QAAECBQEGBQMFAAAAAAAAAAECBAADBQYRBxIhIzJBoRMUIjFRCCRSYXGRsfD/xAAYAQADAQEAAAAAAAAAAAAAAAAFBggDB//EACkRAAEDAwMDBAIDAAAAAAAAAAECAxEABAUGITESQVEHMmGBFHJSkcH/3QAEAAL/2gAMAwEAAhEDEQA/AMt2/Z/Jwu0X637P5eF2gvi3OKSWtTfNK9v2fycLtFva235SnjZRiZM9Kce4+T/uuIZsjqmz0/Zm7u1fqnuo+B/p4AoxaagU6rpSa//QXG1uh49QmXK4cr0pO45PU/1/EW237P5OF2hFyerr7UVyLi8VsPakcJB7D58k7mBOwABSzz6WUwk0r2/Z/Jwu0Xmj2w3Zs1u3apTdvJQZk2dNUEIlpAyVKJ3AAAkkwxYlZUQlO5NGrfUhWQlJkmv/0bJIs/7dHC6fESjUH6gbJp+pdWYU/Uee3bt5okpls0z50rKUgEpXKSpBBIJ3HdnBwQRGA1ZbgQ0w84n+SG5Sf1JUJHzEHtIg1tlfVG7sbty1bsHXAgx1JSYkcj29jKT8g0/2/Q2fo3doIJ4snapgafc81//SatUNR2+mtTpIVb5qqXqp6Ep814AleF4Y/BWdrb/TGOsEc+xdunUOcyIypLgacKUAkgJSFLEAAgcJE+TudySRfpPgbHLtP/nN9XSERuoc9U+0ieBz9VPhrhqBXGaGrd2xoyChcuYaY32VzAoAc8xS1JI34KCkjOc+2CO0YXT2MYIUi3TO3YH+pmPqqBsdN4u3V1N2yJ+Ug8eJmPqv/9NYuCov51uua1Wai+q7mQ3UlK3rhU1ewkKXsBSskDm/baJgh117cOWWHaZtT0JddShYTtKSFEjbfeADESNjsSKpB+4Xj8bdv2sIUhtakwBsoJkGIgxHcGs8yKGz8ujd0+IIWmyekVI4fcjmv//Z",
    points: [
      [2, 2, 17, 29, 41],
      [8, 1, 59, 35, 111],
      [17, 14, 144, 206, 59],
      [34, 20, 24, 65, 69],
      [0, 20, 43, 218, 141],
      [31, 8, 226, 183, 193],
      [6, 10, 59, 130, 148],
    ],
  },
] as const;

const ROOT = join(import.meta.dir, "../..");
const dir = await mkdtemp(join(ROOT, ".jpeg-"));
const binary = join(dir, "jpeg");
const harness = String.raw`
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "panio_jpeg.h"

int main(void) {
  uint8_t bytes[4096], controls[7], rgb[39 * 27 * 2], mono[39 * 4];
  while (fread(controls, 1, 7, stdin) == 7) {
    size_t n = 256u * controls[5] + controls[6];
    assert(n <= sizeof bytes);
    uint8_t *input = bytes + sizeof bytes - n;
    assert(fread(input, 1, n, stdin) == n);
    panio_jpeg_target_t dst = {controls[0] ? mono : rgb, 39, 27, controls[0] != 0};
    panio_jpeg_opts_t opts = {(int8_t)controls[1], (int8_t)controls[2], controls[3], controls[4],
                              controls[0] == 2 ? PANIO_JPEG_MONO_BAYER4
                                               : PANIO_JPEG_MONO_THRESHOLD};
    size_t size = dst.mono1 ? sizeof mono : sizeof rgb;
    memset(dst.data, 0x5a, size);
    uint16_t w = 0, h = 0;
    panio_err_t result = panio_jpeg_decode(input, n, &dst, &opts, &w, &h);
    assert(result == PANIO_ERR_INVALID || result == PANIO_OK);
    putchar(result == PANIO_OK);
    if (result == PANIO_OK) {
      putchar(w);
      putchar(h);
      fwrite(dst.data, 1, size, stdout);
    }
    if (!controls[0] && !opts.dst_x && !opts.dst_y && !opts.scale_shift) {
      assert(result == panio_jpeg_decode(input, n, &dst, NULL, NULL, NULL));
    }
  }
  return 0;
}
`;

function run(cmd: string[], stdin: Uint8Array) {
  const { exitCode, stderr, stdout } = Bun.spawnSync(cmd, { cwd: ROOT, stdin });
  expect({ exitCode, stderr: stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
  return stdout;
}

beforeAll(() => {
  run(
    [
      "cc",
      "-std=c11",
      "-Os",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-Wpedantic",
      "-fsanitize=address,undefined",
      "-fno-sanitize-recover=all",
      "-Iruntime/include",
      "-Iruntime/gfx",
      "runtime/gfx/panio_jpeg.c",
      "-x",
      "c",
      "-",
      "-o",
      binary,
    ],
    Buffer.from(harness),
  );
});
afterAll(async () => rm(dir, { recursive: true }));

function packet(jpeg: Uint8Array, format: PixelFormat, options: JpegDecodeOptions) {
  const { x = 0, y = 0, scaleShift = 0, monoThreshold = 128, dither = "threshold" } = options;
  const mono = dither === "bayer4" ? 2 : 1;
  return Buffer.concat([
    Buffer.from([
      format === "mono1" ? mono : 0,
      x,
      y,
      scaleShift,
      monoThreshold,
      jpeg.length >> 8,
      jpeg.length,
    ]),
    jpeg,
  ]);
}

function decode(jpeg: Uint8Array, format: PixelFormat, options: JpegDecodeOptions = {}) {
  const canvas = new Canvas(39, 27, format);
  canvas.raw().fill(0x5a);
  const step = 2 ** (options.scaleShift ?? 0);
  const width = Math.ceil(35 / step);
  const height = Math.ceil(21 / step);
  const input = format === "mono1" ? [...jpeg] : jpeg;
  expect(decodeJpegToCanvas(input, canvas, options)).toEqual({
    ok: true,
    value: { width, height },
  });
  const output = run([binary], packet(jpeg, format, options));
  expect(output).toEqual(Buffer.concat([Buffer.from([1, width, height]), canvas.raw()]));
  return canvas;
}

for (const { mode, data, points } of fixtures) {
  const jpeg = Buffer.from(data, "base64");
  test(`baseline ${mode} matches independent RGB samples and scaled clipped placement`, () => {
    const full = decode(jpeg, "rgb565");
    for (const [x, y, r, g, b] of points) {
      const pixel = full.getPixel(x, y);
      expect(Math.abs((pixel >> 11) - (r >> 3))).toBeLessThanOrEqual(1);
      expect(Math.abs(((pixel >> 5) & 63) - (g >> 2))).toBeLessThanOrEqual(1);
      expect(Math.abs((pixel & 31) - (b >> 3))).toBeLessThanOrEqual(1);
    }
    for (const scaleShift of [0, 1, 2, 3] as const) {
      const x = scaleShift === 0 ? -17 : 4;
      const y = scaleShift === 1 ? 20 : -1;
      const scaled = decode(jpeg, "rgb565", { x, y, scaleShift });
      for (let j = 0; j < 27; j += 1) {
        checkRow(scaled, full, j, { x, y, scaleShift });
      }
    }
  });
  test(`baseline ${mode} packs luminance into pages with threshold or Bayer dither`, () => {
    const mono = decode(jpeg, "mono1", { monoThreshold: 90 });
    const bayer = decode(jpeg, "mono1", { dither: "bayer4", x: 2, y: 3 });
    expect(mono.getPixel(2, 2)).toBe(0);
    expect(mono.getPixel(6, 10)).toBe(1);
    expect(bayer.getPixel(4, 5)).toBe(0);
    expect(bayer.getPixel(10, 4)).toBe(1);
    expect(mono.raw()[3 * 39 + 8]).toBe(0x5a);
    expect(
      decode(jpeg, "mono1", { x: 42, y: -2 })
        .raw()
        .every((v) => v === 0x5a),
    ).toBe(true);
  });
}

function checkRow(
  scaled: Canvas<number, number, PixelFormat>,
  full: Canvas<number, number, PixelFormat>,
  row: number,
  options: Required<Pick<JpegDecodeOptions, "x" | "y" | "scaleShift">>,
) {
  const { x, y, scaleShift } = options;
  for (let col = 0; col < 39; col += 1) {
    const u = (col - x) << scaleShift;
    const v = (row - y) << scaleShift;
    const inside = u >= 0 && u < 35 && v >= 0 && v < 21;
    expect(scaled.getPixel(col, row)).toBe(inside ? full.getPixel(u, v) : 0x5a5a);
  }
}

function corrupt(jpeg: Buffer, marker: number, offset: number, value: number) {
  const copy = Buffer.from(jpeg);
  const start = copy.indexOf(Buffer.from([255, marker]));
  expect(start).toBeGreaterThanOrEqual(0);
  copy[start + offset] = value;
  return copy;
}

test("grayscale sampling factors up to four still decode one block per MCU", () => {
  const gray = Buffer.from(fixtures[3].data, "base64");
  const original = decode(gray, "rgb565").raw();
  for (const sampling of [0x14, 0x43, 0x44]) {
    expect(decode(corrupt(gray, 0xc0, 11, sampling), "rgb565").raw()).toEqual(original);
  }
});

test("both decoders reject every truncated prefix, progressive scans, bad tables, entropy and restarts", () => {
  const jpeg = Buffer.from(fixtures[2].data, "base64");
  const gray = Buffer.from(fixtures[3].data, "base64");
  const invalid = [
    ...Array.from({ length: jpeg.length }, (_, n) => jpeg.subarray(0, n)),
    corrupt(jpeg, 0xd8, 0, 0),
    corrupt(jpeg, 0xe0, 3, 1),
    corrupt(jpeg, 0xc0, 1, 0xc2),
    corrupt(jpeg, 0xc0, 11, 0x33),
    corrupt(gray, 0xc0, 11, 0x10),
    corrupt(gray, 0xc0, 11, 0x51),
    corrupt(jpeg, 0xc4, 5, 3),
    corrupt(jpeg, 0xdb, 5, 0),
    corrupt(jpeg, 0xda, 6, 0x33),
    corrupt(jpeg, 0xd0, 1, 0xd5),
    corrupt(corrupt(jpeg, 0xda, 14, 255), 0xda, 15, 0),
    corrupt(jpeg, 0xd9, 1, 0xff),
  ];
  const canvas = new Canvas(3, 3, "mono1");
  for (const sample of invalid) {
    expect(decodeJpegToCanvas(sample, canvas)).toEqual({ ok: false, error: "invalid" });
  }
  expect(run([binary], Buffer.concat(invalid.map((j) => packet(j, "rgb565", {}))))).toEqual(
    Buffer.alloc(invalid.length),
  );
});

test("standard Huffman tables without restarts draw middle gray at the default threshold", () => {
  const jpeg = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAAVACMBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/ACiiiiiiiiiiiiiiv//Z",
    "base64",
  );
  const rgb = decode(jpeg, "rgb565");
  expect([...rgb.raw().subarray(0, 2)]).toEqual([0x84, 0x10]);
  const mono = decode(jpeg, "mono1");
  expect(mono.raw()[0]).toBe(0xff);
  expect(mono.raw()[2 * 39]).toBe(0x5f);
  const bayer = decode(jpeg, "mono1", { dither: "bayer4" });
  expect([...bayer.raw().subarray(0, 4)]).toEqual([0x55, 0xaa, 0x55, 0xaa]);
});

test("comments before the frame and marker fill bytes are skipped", () => {
  const jpeg = Buffer.from(fixtures[3].data, "base64");
  const extra = Buffer.from([255, 255, 254, 0, 5, 0, 255, 1]);
  decode(Buffer.concat([jpeg.subarray(0, 2), extra, jpeg.subarray(2)]), "mono1", { scaleShift: 2 });
});
