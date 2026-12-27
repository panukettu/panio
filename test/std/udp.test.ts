import { expect, test } from "bun:test";

import { createSimBoard } from "@0xp/panio/hal-sim";
import { Program, Wifi, err, ms, ok } from "@0xp/panio/std";
import { UdpSocket, type UdpSocketOptions } from "@0xp/panio/std/udp";

const LOCAL = "127.0.0.1";
const PEER = "192.168.4.7";
const PORT = 8000;

function setup(options: UdpSocketOptions = { port: PORT }) {
  const { board, sim } = createSimBoard("esp32-c6");
  const wifi = new Wifi(board.wifi);
  const a = new UdpSocket(wifi);
  const b = new UdpSocket(board.wifi, options);
  const program = new Program(board, { devices: { wifi, a, b } });
  return { sim, wifi, a, b, program };
}

test("power save defaults on, survives a join and can change while connected", async () => {
  const { wifi, sim } = setup();
  expect(sim.snapshot().wifi?.powerSave).toBe(true);
  wifi.setPowerSave(false);
  await wifi.connect("home");
  expect(sim.snapshot().wifi?.powerSave).toBe(false);
  wifi.setPowerSave(true);
  expect(sim.snapshot().wifi?.powerSave).toBe(true);
  expect(wifi.isConnected()).toBe(true);
});

test("loopback copies datagrams and reports the ephemeral source port", async () => {
  const { a, b, sim } = setup();
  expect(a.bind()).toEqual(ok(a.port()));
  expect(a.port()).toBeGreaterThan(0);
  expect(b.bind()).toEqual(ok(PORT));
  const data = [1, 0, 255];
  expect(await a.send(LOCAL, PORT, data)).toEqual(ok(undefined));
  data[0] = 9;
  const into = [0, 0, 0, 8];
  expect(await b.recv(into, ms(0))).toEqual(ok({ ip: LOCAL, port: a.port(), length: 3 }));
  expect(into).toEqual([1, 0, 255, 8]);
  expect(sim.udpSent).toEqual([{ fromPort: a.port(), ip: LOCAL, port: PORT, bytes: [1, 0, 255] }]);
});

test.each(["station", "ap"])("%s receives local unicast and broadcast", async (mode) => {
  const { wifi, a, b } = setup();
  if (mode === "station") {
    await wifi.connect("home");
  } else {
    await wifi.startAp("test");
  }
  const ip = mode === "station" ? wifi.ip() : wifi.apIp();
  a.bind();
  b.bind();
  for (const address of [ip, "255.255.255.255"]) {
    const into = [0];
    const pending = b.recv(into);
    expect(await a.send(address, PORT, [5])).toEqual(ok(undefined));
    expect(await pending).toEqual(ok({ ip, port: a.port(), length: 1 }));
    expect(into).toEqual([5]);
  }
});

test("polls immediately and times out on the simulator clock, independently per socket", async () => {
  const { a, b, sim } = setup();
  a.bind();
  b.bind();
  expect(await a.recv([], ms(0))).toEqual(err("timeout"));
  const later = a.recv([], ms(20));
  const earlier = b.recv([], ms(5));
  await sim.advance(5);
  expect(await earlier).toEqual(err("timeout"));
  sim.injectUdp(a.port(), PEER, 42, []);
  expect(await later).toEqual(ok({ ip: PEER, port: 42, length: 0 }));
});

test("a negative timeout polls only datagrams already queued", async () => {
  const { b, sim } = setup();
  b.bind();
  const poll = b.recv([], ms(-1));
  sim.injectUdp(PORT, PEER, 42, []);
  expect(await poll).toEqual(err("timeout"));
  expect(await b.recv([], ms(-1))).toEqual(ok({ ip: PEER, port: 42, length: 0 }));
});

test("a completed receive's deadline cannot time out the next reader", async () => {
  const { a, sim } = setup();
  a.bind();
  const first = a.recv([], ms(20));
  sim.injectUdp(a.port(), PEER, 42, []);
  await first;
  const pending = a.recv([]);
  await sim.advance(50);
  sim.injectUdp(a.port(), PEER, 43, []);
  expect(await pending).toEqual(ok({ ip: PEER, port: 43, length: 0 }));
});

test("a full queue drops the newest packet and preserves FIFO order across wrap", async () => {
  const { b, sim } = setup({ port: PORT, queueDepth: 2 });
  b.bind();
  for (const n of [1, 2, 3]) {
    sim.injectUdp(PORT, PEER, n, [n]);
  }
  const into = [0];
  for (const n of [1, 2, 4]) {
    expect(await b.recv(into, ms(0))).toEqual(ok({ ip: PEER, port: n, length: 1 }));
    expect(into).toEqual([n]);
    if (n === 1) {
      sim.injectUdp(PORT, PEER, 4, new Uint8Array([4]));
    }
  }
  expect(await b.recv(into, ms(0))).toEqual(err("timeout"));
});

test("packet and caller limits truncate and consume one datagram", async () => {
  const { b, sim } = setup({ port: PORT, maxPacketSize: 2 });
  b.bind();
  const large = [0, 0, 0];
  const small = [0];
  sim.injectUdp(PORT, PEER, 7, [1, 2, 3]);
  sim.injectUdp(PORT, PEER, 7, [4, 5]);
  expect(await b.recv(large)).toEqual(err("buffer_overflow"));
  expect(large).toEqual([1, 2, 0]);
  expect(await b.recv(small)).toEqual(err("buffer_overflow"));
  expect(small).toEqual([4]);
  expect(await b.recv([], ms(0))).toEqual(err("timeout"));
});

test("close wakes the reader, frees the port and allows rebinding", async () => {
  const { b, program } = setup();
  expect(await b.send(LOCAL, PORT, [1])).toEqual(err("closed"));
  b.bind();
  const pending = b.recv([0]);
  expect(await b.recv([0])).toEqual(err("busy"));
  b.close();
  expect(await pending).toEqual(err("closed"));
  expect(b.port()).toBe(0);
  expect(await b.recv([])).toEqual(err("closed"));
  expect(b.bind()).toEqual(ok(PORT));
  program.stop();
  expect(b.isOpen()).toBe(false);
});

test("four slots are shared by all sockets on a radio and freed on close", async () => {
  const { wifi, a, b, sim } = setup();
  const extra = new UdpSocket(wifi);
  for (const socket of [a, b, new UdpSocket(wifi), new UdpSocket(wifi)]) {
    expect(socket.bind().ok).toBe(true);
  }
  expect(extra.bind()).toEqual(err("busy"));
  a.close();
  expect(extra.bind().ok).toBe(true);
  const pending = extra.recv([]);
  await sim.dispose();
  expect(await pending).toEqual(err("closed"));
});

test("only successful remote sends are recorded and local sockets see no copy", async () => {
  const { wifi, a, b, sim } = setup();
  a.bind();
  b.bind();
  expect(await a.send(PEER, PORT, [5])).toEqual(err("io_error"));
  await wifi.connect("home");
  expect(await a.send(PEER, PORT, [...new Uint8Array(513)])).toEqual(err("buffer_overflow"));
  expect(await a.send(PEER, PORT, [1])).toEqual(ok(undefined));
  expect(await b.recv([], ms(0))).toEqual(err("timeout"));
  expect(sim.udpSent).toEqual([{ fromPort: a.port(), ip: PEER, port: PORT, bytes: [1] }]);
});

test("bad destinations produce no traffic", async () => {
  const { a, sim } = setup();
  a.bind();
  for (const ip of ["", "localhost", "127.1", "256.0.0.1", "::1"]) {
    expect(await a.send(ip, PORT, [])).toEqual(err("invalid_addr"));
  }
  expect(sim.udpSent).toEqual([]);
});

test("socket configuration is bounded", () => {
  for (const maxPacketSize of [0, 1473]) {
    expect(() => setup({ maxPacketSize })).toThrow(RangeError);
  }
  for (const queueDepth of [0, 1.5, 9]) {
    expect(() => setup({ queueDepth })).toThrow(RangeError);
  }
});
