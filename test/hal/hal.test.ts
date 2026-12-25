import { describe, expect, test } from "bun:test";

import {
  Bytes,
  Channel,
  FixedArray,
  FixedString,
  type Pin,
  type Result,
  asF32,
  asI8,
  asU8,
  createEventSource,
  createPin,
  err,
  hz,
  isErr,
  isOk,
  ms,
  ok,
  sec,
  type u16,
  type u8,
  us,
} from "@0xp/panio/hal";

const gp2 = createPin(2, "GP2", ["gpio", "pwm"]);
const gp26 = createPin(26, "GP26", ["gpio", "adc", "pwm"]);

function adcPinName(pin: Pin<number, "adc">): string {
  return pin.name;
}

function pwmPinName(pin: Pin<number, "gpio" | "pwm">): string {
  return pin.name;
}

function parsePercent(value: number): Result<number, "out_of_range"> {
  return value <= 100 ? ok(value) : err("out_of_range");
}

describe("primitives", () => {
  test("durations share a microsecond base", () => {
    expect(us(250).us).toBe(250);
    expect(ms(1.5).us).toBe(1500);
    expect(sec(2)).toEqual(ms(2000));
    expect(hz(400_000).hz).toBe(400_000);
  });

  test("coercion saturates, truncates, and maps NaN to zero", () => {
    expect([asU8(300), asU8(-1), asU8(12.9), asU8(Number.NaN)]).toEqual([255, 0, 12, 0]);
    expect([asI8(200), asI8(-200), asI8(-1.9), asI8(-0.5)]).toEqual([127, -128, -1, 0]);
    expect(asF32(0.1)).toBe(Math.fround(0.1));
  });

  test("sized types accept literals and arithmetic but not other sized types", () => {
    const byte: u8 = 200;
    const sum: u16 = byte + byte;
    // @ts-expect-error u8 is not implicitly a u16
    const mixed: u16 = byte;
    expect(sum + mixed).toBe(600);
  });
});

test("Result narrows to its value or error", () => {
  const good = parsePercent(40);
  const bad = parsePercent(140);
  expect(isOk(good) && good.value).toBe(40);
  expect(isErr(good)).toBe(false);
  expect(isErr(bad) && bad.error).toBe("out_of_range");
  expect(isOk(bad)).toBe(false);
});

describe("Bytes", () => {
  test("reads back writes through get and raw", () => {
    const bytes = new Bytes(4);
    const capacity: 4 = bytes.capacity;
    bytes.fill(0xff);
    bytes.set(0, 1);
    bytes.copyFrom(new Uint8Array([7, 8]), 2);
    expect([...bytes.raw()]).toEqual([1, 0xff, 7, 8]);
    expect(bytes.get(3)).toBe(8);
    expect(bytes.length).toBe(capacity);
  });

  test("copies from other Bytes and rejects out-of-bounds access", () => {
    const source = new Bytes(2);
    source.fill(9);
    const target = new Bytes(3);
    target.copyFrom(source, 1);
    expect([...target.raw()]).toEqual([0, 9, 9]);
    expect(() => target.copyFrom(source, 2)).toThrow(RangeError);
    expect(() => target.get(3)).toThrow(RangeError);
    expect(() => target.set(-1, 0)).toThrow(RangeError);
  });
});

describe("FixedArray", () => {
  test("rejects pushes beyond capacity and pops in reverse", () => {
    const items = new FixedArray<string, 2>(2);
    expect([items.push("a"), items.push("b"), items.push("c")]).toEqual([true, true, false]);
    items.set(0, "z");
    expect([items.pop(), items.pop(), items.pop()]).toEqual(["b", "z", undefined]);
  });

  test("indexes only live elements", () => {
    const items = new FixedArray<number | undefined, 4>(4);
    items.push(undefined);
    expect(items.get(0)).toBeUndefined();
    expect(() => items.get(1)).toThrow(RangeError);
    expect(() => items.set(1, 5)).toThrow(RangeError);
    items.clear();
    expect(items.length).toBe(0);
  });
});

test("FixedString keeps its text when a write does not fit", () => {
  const label = new FixedString(8);
  expect(label.set("temp")).toBe(true);
  expect(label.append(": 21")).toBe(true);
  expect(label.append("!")).toBe(false);
  expect(label.set("far too long")).toBe(false);
  expect(label.text()).toBe("temp: 21");
  label.clear();
  expect(label.length).toBe(0);
});

test("FixedString measures UTF-8 bytes", () => {
  const label = new FixedString(9);
  label.set("é€🙂");
  expect(label.length).toBe(9);
  expect(label.append("a")).toBe(false);
});

describe("Channel", () => {
  test("stays FIFO while wrapping around", () => {
    const channel = new Channel<number, 3>(3);
    const received: (number | undefined)[] = [];
    for (let value = 0; value < 8; value += 1) {
      channel.trySend(value);
      channel.trySend(value + 100);
      received.push(channel.tryRecv(), channel.tryRecv());
    }
    expect(received).toEqual([0, 1, 2, 3, 4, 5, 6, 7].flatMap((value) => [value, value + 100]));
    expect(channel.isEmpty()).toBe(true);
    expect(channel.tryRecv()).toBeUndefined();
  });

  test("send waits for space and preserves order", async () => {
    const channel = new Channel<number, 2>(2);
    const log: string[] = [];
    const producer = (async () => {
      for (const value of [1, 2, 3, 4]) {
        await channel.send(value);
        log.push(`sent ${value}`);
      }
    })();
    await Bun.sleep(0);
    expect(log).toEqual(["sent 1", "sent 2"]);
    expect(channel.isFull()).toBe(true);
    expect(channel.trySend(9)).toBe(false);

    const received = [await channel.recv(), await channel.recv(), await channel.recv()];
    await producer;
    expect([...received, await channel.recv()]).toEqual([1, 2, 3, 4]);
    expect(channel.length).toBe(0);
  });

  test("recv waits for an item", async () => {
    const channel = new Channel<string, 1>(1);
    const pending = channel.recv();
    expect(channel.trySend("first")).toBe(true);
    expect(channel.trySend("second")).toBe(true);
    expect([await pending, await channel.recv()]).toEqual(["first", "second"]);
  });

  test("carries payload-free signals", async () => {
    const channel = new Channel<void, 1>(1);
    await channel.send();
    expect(await channel.recv()).toBeUndefined();
    expect(channel.isEmpty()).toBe(true);
  });
});

test("pins are usable only where their capabilities allow", () => {
  expect(adcPinName(gp26)).toBe("GP26");
  expect([pwmPinName(gp26), pwmPinName(gp2)]).toEqual(["GP26", "GP2"]);
  // @ts-expect-error GP2 has no adc capability
  adcPinName(gp2);
  // @ts-expect-error pin ids are part of the type
  const wrongId: Pin<3, "gpio"> = gp2;
  expect(wrongId.name).toBe("GP2");
  expect(gp2.caps).toEqual({ gpio: true, pwm: true });
});

test("event sources deliver payloads until unsubscribed", async () => {
  const { source, emit } = createEventSource<number>("encoder");
  const seen: number[] = [];
  const unsubscribe = source.subscribe(async (value) => {
    await Bun.sleep(0);
    seen.push(value);
  });
  await emit(1);
  unsubscribe();
  await emit(2);
  expect(source.id).toBe("encoder");
  expect(seen).toEqual([1]);
});
