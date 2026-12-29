import { describe, expect, test } from "bun:test";

import {
  Bytes,
  Channel,
  FixedString,
  type Pin,
  type Result,
  asF32,
  asI8,
  asU8,
  createEventSource,
  createPin,
  createRouteTable,
  err,
  hz,
  isErr,
  isOk,
  matchRoute,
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
    expect(channel.length).toBe(1);
    expect(channel.trySend("second")).toBe(false);
    expect(await pending).toBe("first");
    expect(channel.length).toBe(0);
    expect(channel.trySend("second")).toBe(true);
    expect(await channel.recv()).toBe("second");
  });

  test("keeps an item in the ring until a waiting receiver wakes", async () => {
    const channel = new Channel<number, 2>(2);
    const pending = channel.recv();
    await channel.send(42);
    expect(channel.length).toBe(1);
    expect(await pending).toBe(42);
    expect(channel.length).toBe(0);
  });

  test("leaves a freed slot open until a waiting sender runs", async () => {
    const channel = new Channel<number, 1>(1);
    const producer = (async () => {
      for (const value of [1, 2, 3, 4, 5]) {
        await channel.send(value);
      }
    })();
    const batches: number[] = [];
    for (let step = 0; step < 5; step += 1) {
      await Bun.sleep(0);
      let sum = 0;
      while (!channel.isEmpty()) {
        sum += channel.tryRecv() ?? 0;
      }
      batches.push(sum);
    }
    await producer;
    expect(batches).toEqual([1, 2, 3, 4, 5]);

    const full = new Channel<number, 1>(1);
    expect(full.trySend(1)).toBe(true);
    const waiting = full.send(2);
    expect(full.tryRecv()).toBe(1);
    expect(full.length).toBe(0);
    expect(full.trySend(9)).toBe(true);
    expect(await full.recv()).toBe(9);
    expect(full.length).toBe(0);
    await waiting;
    expect(await full.recv()).toBe(2);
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

describe("routes", () => {
  function paths(files: readonly string[], prefix = "/api"): Record<string, string> {
    const { routes, issues } = createRouteTable(files, prefix);
    expect(issues).toEqual([]);
    return Object.fromEntries(routes.map(({ file, path }) => [file, path]));
  }

  test("files, folders and index files name the same kind of path", () => {
    expect(
      paths(["user.ts", "status/route.ts", "status/list.ts", "led/index.ts", "route.ts"]),
    ).toEqual({
      "user.ts": "/api/user",
      "status/route.ts": "/api/status",
      "status/list.ts": "/api/status/list",
      "led/index.ts": "/api/led",
      "route.ts": "/api",
    });
    expect(paths(["index.ts", "a/route/route.ts", "reindex.ts"], "")).toEqual({
      "index.ts": "/",
      "a/route/route.ts": "/a/route",
      "reindex.ts": "/reindex",
    });
  });

  test("ignores helpers, declarations, tests and other files", () => {
    const ignored = [
      "_db.ts",
      "_lib/user.ts",
      "user/_shared.ts",
      "env.d.ts",
      "user.test.ts",
      "user.spec.ts",
      "index.html",
      "user.tsx",
    ];
    expect(paths([...ignored, "my_user.ts"])).toEqual({ "my_user.ts": "/api/my_user" });
  });

  test("normalizes Windows paths before ignoring files and parsing parameters", () => {
    expect(paths(["user\\_private\\list.ts", "user\\[id]\\index.ts"])).toEqual({
      "user/[id]/index.ts": "/api/user/:id",
    });
  });

  test.each([
    [".ts", ""],
    ["foo/.ts", "/api"],
    ["foo//bar.ts", "/api"],
    ["foo.ts", "/api/"],
    ["foo.ts", "/"],
    ["foo.ts", "/api//v1"],
  ])("rejects empty segments in %s under %s", (file, prefix) => {
    const { routes, issues } = createRouteTable([file], prefix);
    expect(routes).toEqual([]);
    expect(issues).toMatchObject([{ code: "invalid_segment", file }]);
  });

  test("keeps literal :param paths separate from parameter paths", () => {
    const files = [":param.ts", "[id].ts", ":param/[a].ts", "[id]/[b].ts"];
    const { routes, issues } = createRouteTable(files, "");
    expect(issues).toEqual([]);
    expect(matchRoute(routes, "/:param")?.route.file).toBe(":param.ts");
    expect(matchRoute(routes, "/7")?.params).toEqual({ id: "7" });
    expect(matchRoute(routes, "/:param/x")?.params).toEqual({ a: "x" });
    expect(matchRoute(routes, "/7/x")?.params).toEqual({ id: "7", b: "x" });
  });

  test("names dynamic segments and erases the names in the key", () => {
    const { routes } = createRouteTable(["user/[id]/log/[$day].ts"], "/v1/api");
    expect(routes).toEqual([
      {
        file: "user/[id]/log/[$day].ts",
        path: "/v1/api/user/:id/log/:$day",
        key: "/v1/api/user/:param/log/:param",
        segments: [
          { kind: "static", text: "v1" },
          { kind: "static", text: "api" },
          { kind: "static", text: "user" },
          { kind: "param", name: "id" },
          { kind: "static", text: "log" },
          { kind: "param", name: "$day" },
        ],
      },
    ]);
  });

  test.each(["[...rest].ts", "[a]b.ts", "x[a].ts", "[].ts", "[1st].ts", "[a-b].ts", "[[id]]/a.ts"])(
    "rejects %s",
    (file) => {
      const { routes, issues } = createRouteTable([file, "ok.ts"], "/api");
      expect(issues).toMatchObject([{ code: "invalid_segment", file }]);
      expect(routes.map(({ path }) => path)).toEqual(["/api/ok"]);
    },
  );

  test.each([
    ["duplicate_route", ["user.ts", "user/route.ts"], "user/route.ts"],
    ["duplicate_route", ["user/index.ts", "user/route.ts"], "user/route.ts"],
    ["duplicate_route", ["[id].ts", "[name].ts"], "[name].ts"],
    ["param_conflict", ["[id]/on.ts", "[name]/off.ts"], "[name]/off.ts"],
    ["param_conflict", ["user/[id].ts", "user/[name]/log.ts"], "user/[name]/log.ts"],
    ["duplicate_param", ["[id]/log/[id].ts"], "[id]/log/[id].ts"],
  ] as const)("reports a %s in %j", (code, files, file) => {
    for (const order of [files, files.toReversed()]) {
      const { routes, issues } = createRouteTable(order, "/api");
      expect(issues).toMatchObject([{ code, file }]);
      expect(routes.map((route) => route.file)).toEqual(files.filter((name) => name !== file));
    }
  });

  test("different parameters at different places do not conflict", () => {
    expect(paths(["user/[id].ts", "led/[name].ts", "user/[id]/[name].ts"])).toEqual({
      "led/[name].ts": "/api/led/:name",
      "user/[id].ts": "/api/user/:id",
      "user/[id]/[name].ts": "/api/user/:id/:name",
    });
  });

  const files = ["[a]/[b].ts", "[a]/x.ts", "user/[b].ts", "user/list.ts", "user.ts", "route.ts"];

  test("sorts static before dynamic segments, whatever the order of the files", () => {
    const sorted = ["route.ts", "user.ts", "user/list.ts", "user/[b].ts", "[a]/x.ts", "[a]/[b].ts"];
    for (const order of [files, files.toReversed()]) {
      expect(createRouteTable(order, "/api").routes.map(({ file }) => file)).toEqual(sorted);
    }
  });

  test.each<[url: string, file: string, params: Record<string, string>]>([
    ["/api", "route.ts", {}],
    ["/api/user?verbose=1", "user.ts", {}],
    ["/api/user/list", "user/list.ts", {}],
    ["/api/user/7", "user/[b].ts", { b: "7" }],
    ["/api/led/x", "[a]/x.ts", { a: "led" }],
    ["/api/a%2Fb/J%C3%B6rg", "[a]/[b].ts", { a: "a/b", b: "Jörg" }],
  ])("matches %s", (url, file, params) => {
    const match = matchRoute(createRouteTable(files, "/api").routes, url);
    expect(match?.route.file).toBe(file);
    expect(match?.params).toEqual(params);
  });

  test.each([
    "/",
    "/user",
    "api/user",
    "/api/other",
    "/api/user/",
    "/api/user/7/8",
    "/api/led/%E0",
  ])("has no route for %s", (url) => {
    expect(matchRoute(createRouteTable(files, "/api").routes, url)).toBeUndefined();
  });
});
