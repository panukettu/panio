import { expect, test } from "bun:test";

import { compile, execute } from "./c11.ts";

function app(body: string): string {
  return `import { board } from "@0xp/panio/board";
import { Channel, Program, Wifi, log, ms, sleep } from "@0xp/panio/std";
const wifi = new Wifi(board.wifi);
const program = new Program(board, {
  state: {
    ip: "" as string,
    ap: "" as string,
    ssid: "" as string,
    body: "" as string,
    text: "" as string,
    status: 0,
  },
  devices: { wifi },
});
const { state } = program;
const same = (value: string): string => value;
${body}
`;
}

function task(body: string): string {
  return `program.spawn(async () => { ${body} });`;
}

async function codes(body: string, heapBytes?: number) {
  const { diagnostics } = await compile({
    board: "picow",
    source: app(body),
    ...(heapBytes !== undefined && { heapBytes }),
  });
  return diagnostics.filter(({ code }) => code !== "DEVICE_NOT_STARTED").map(({ code }) => code);
}

const KEPT = [
  ["an IP in state", task("state.ip = wifi.ip();")],
  ["an AP IP in state", task("state.ap = wifi.apIp();")],
  [
    "a connected IP in state",
    task(
      'const joined = await wifi.connect("net", "password"); if (joined.ok) state.ip = joined.value.ip;',
    ),
  ],
  [
    "an AP address in state",
    task('const ap = await wifi.startAp("net", "password"); if (ap.ok) state.ap = ap.value.ip;'),
  ],
  [
    "an AP name in state",
    task(
      'const ap = await wifi.startAp("net", "password"); if (ap.ok) state.ssid = ap.value.ssid;',
    ),
  ],
  [
    "an HTTP GET body in state",
    task(
      'const res = await wifi.httpGet("http://x.com"); if (res.ok) state.body = res.value.body;',
    ),
  ],
  [
    "an HTTP POST body in state",
    task(
      'const res = await wifi.httpPost("http://x.com", "hi"); if (res.ok) state.body = res.value.body;',
    ),
  ],
  ["in state through a function", task("state.ip = same(wifi.ip());")],
  [
    "until the next IP read",
    task('const a = wifi.ip(); const b = wifi.ip(); log(a === b ? "same" : "changed");'),
  ],
  [
    "from connect until the next IP read",
    task(
      'const a = await wifi.connect("net", "password"); const b = wifi.ip(); if (a.ok) log(a.value.ip === b ? "same" : "changed");',
    ),
  ],
  [
    "from startAp until the next AP IP read",
    task(
      'const a = await wifi.startAp("net", "password"); const b = wifi.apIp(); if (a.ok) log(a.value.ip === b ? "same" : "changed");',
    ),
  ],
  [
    "until the next HTTP response",
    task(
      'const a = await wifi.httpGet("http://x.com"); const b = await wifi.httpPost("http://y.com", ""); if (a.ok && b.ok) log(a.value.body === b.value.body ? "same" : "changed");',
    ),
  ],
  [
    "from one round to the next",
    task(`let prev = ""; for (;;) {
      const ip = wifi.ip();
      if (ip !== prev) log(ip);
      prev = ip;
      await sleep(ms(5));
    }`),
  ],
  [
    "while another task reads an HTTP response",
    `${task('const res = await wifi.httpGet("http://x.com"); await sleep(ms(5)); if (res.ok) log(res.value.body);')}
     ${task('const res = await wifi.httpPost("http://y.com", ""); if (res.ok) log(res.value.body);')}`,
  ],
] as const;

test.each(KEPT)("without a heap, a Wi-Fi text cannot stay %s", async (_, body) => {
  expect(new Set(await codes(body))).toEqual(new Set(["BORROWED_TEXT"]));
});

test.each(KEPT)("with a heap, a Wi-Fi text can stay %s", async (_, body) => {
  expect(await codes(body, 4096)).toEqual([]);
});

test.each([
  [
    "compared before it is kept",
    task(
      'const res = await wifi.httpGet("http://x.com"); if (res.ok) { state.status = res.value.status; state.text = res.value.body === "ok" ? "ok" : "err"; }',
    ),
  ],
  [
    "kept across a different radio buffer (connect then httpGet)",
    task(
      'const joined = await wifi.connect("net", "password"); const res = await wifi.httpGet("http://x.com"); if (joined.ok && res.ok) log(`${joined.value.ip} ${res.value.body}`);',
    ),
  ],
  [
    "kept across a different radio buffer (httpGet then ip/apIp)",
    task(
      'const res = await wifi.httpGet("http://x.com"); log(wifi.ip()); log(wifi.apIp()); if (res.ok) log(res.value.body);',
    ),
  ],
  [
    "used for its number fields after the next response",
    task(
      'const a = await wifi.httpGet("http://x.com"); const b = await wifi.httpGet("http://y.com"); if (a.ok && b.ok) log(`${a.value.status} ${b.value.body}`);',
    ),
  ],
  [
    "kept during a pause while another task reads a different buffer",
    `${task('const res = await wifi.httpGet("http://x.com"); await sleep(ms(5)); if (res.ok) log(res.value.body);')}
     ${task("log(wifi.ip());")}`,
  ],
])("without a heap, a Wi-Fi text can be %s", async (_, body) => {
  expect(await codes(body)).toEqual([]);
});

test("without a heap, a Wi-Fi text cannot go to another task", async () => {
  const body = `const texts = new Channel<string, 2>(2);
    ${task("await texts.send(wifi.ip());")}
    ${task("log(await texts.recv());")}`;
  expect(await codes(body)).toEqual(["BORROWED_TEXT"]);
});

test("with a heap, kept Wi-Fi texts stay as they were even without built strings", async () => {
  const body = task(`
    await sleep(ms(10));
    const joined = await wifi.connect("net", "password");
    if (joined.ok) state.ip = joined.value.ip;
    const ap = await wifi.startAp("ap-one", "password");
    if (ap.ok) { state.ap = ap.value.ip; state.ssid = ap.value.ssid; }
    const res = await wifi.httpGet("http://x.com");
    if (res.ok) state.body = res.value.body;
    const firstIp = wifi.ip();
    await sleep(ms(60));
    const nextIp = wifi.ip();
    const nextAp = wifi.apIp();
    const ap2 = await wifi.startAp("ap-two", "password");
    const nextRes = await wifi.httpGet("http://x.com");
    log(state.ip); log(","); log(firstIp); log(","); log(nextIp); log(" ");
    log(state.ap); log(","); log(nextAp); log(" ");
    if (ap2.ok) { log(state.ssid); log(","); log(ap2.value.ssid); log(" "); }
    if (nextRes.ok) { log(state.body); log(","); log(nextRes.value.body); }`);
  const output = await execute({
    harness: "test/compiler/conditions-wifi.c",
    board: "picow",
    heapBytes: 4096,
    spies: ["wifi_ip", "wifi_ap_ip"],
    source: app(body),
  });
  expect(output).toBe(
    "10.0.0.1,10.0.0.1,10.0.0.2 10.0.0.1,10.0.0.2 ap-one,ap-two 10.0.0.1,10.0.0.2",
  );
});
