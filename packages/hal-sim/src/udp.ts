import { isIPv4 } from "node:net";

import {
  type Duration,
  type Result,
  type UdpConfig,
  type UdpError,
  type UdpHal,
  type UdpPacket,
  type UdpSocketHal,
  type WifiHal,
  type u8,
  err,
  ok,
} from "@0xp/panio/hal";

import type { VirtualClock } from "./clock.ts";

const LOOPBACK = "127.0.0.1";
const BROADCAST = "255.255.255.255";
const MAX_SLOTS = 4;
const FIRST_EPHEMERAL = 49_152;

export interface UdpSent {
  readonly fromPort: number;
  readonly ip: string;
  readonly port: number;
  readonly bytes: readonly number[];
}

interface Datagram extends UdpPacket {
  readonly bytes: Uint8Array;
}

type Received = Result<UdpPacket, UdpError>;

interface Reader {
  readonly into: u8[];
  readonly resolve: (result: Received) => void;
}

function read({ ip, port, length, bytes }: Datagram, into: u8[]): Received {
  const count = Math.min(into.length, bytes.length);
  for (let i = 0; i < count; i += 1) {
    into[i] = bytes[i] ?? 0;
  }
  return count < length ? err("buffer_overflow") : ok({ ip, port, length });
}

class Socket implements UdpSocketHal {
  readonly #bus: VirtualUdp;
  readonly #config: UdpConfig;
  readonly #queue: Datagram[] = [];
  #reader: Reader | undefined;
  port: number;

  constructor(bus: VirtualUdp, config: UdpConfig, port: number) {
    this.#bus = bus;
    this.#config = config;
    this.port = port;
  }

  close(): void {
    this.#bus.remove(this);
    this.port = 0;
    this.#queue.length = 0;
    this.#finish(err("closed"));
  }

  async send(ip: string, port: number, data: readonly u8[]): Promise<Result<void, UdpError>> {
    if (!this.port) {
      return err("closed");
    }
    if (!isIPv4(ip) || !Number.isInteger(port) || port < 1 || port > 65_535) {
      return err("invalid_addr");
    }
    if (data.length > this.#config.maxPacketSize) {
      return err("buffer_overflow");
    }
    return this.#bus.send({ fromPort: this.port, ip, port, bytes: [...data] });
  }

  async recv(into: u8[], timeout?: Duration): Promise<Received> {
    if (!this.port) {
      return err("closed");
    }
    if (this.#reader) {
      return err("busy");
    }
    const next = this.#queue.shift();
    if (next) {
      return read(next, into);
    }
    if (timeout !== undefined && timeout.us <= 0) {
      return err("timeout");
    }
    return new Promise((resolve) => this.#wait({ into, resolve }, timeout));
  }

  deliver(ip: string, port: number, data: readonly number[] | Uint8Array): void {
    if (this.#queue.length === this.#config.queueDepth) {
      return;
    }
    const bytes = Uint8Array.from(data.slice(0, this.#config.maxPacketSize));
    const packet = { ip, port, length: data.length, bytes };
    if (this.#reader) {
      this.#finish(read(packet, this.#reader.into));
    } else {
      this.#queue.push(packet);
    }
  }

  #wait(reader: Reader, timeout?: Duration): void {
    this.#reader = reader;
    if (timeout) {
      this.#bus.clock.schedule(timeout.us, () => this.#expire(reader));
    }
  }

  #expire(reader: Reader): void {
    if (this.#reader === reader) {
      this.#finish(err("timeout"));
    }
  }

  #finish(result: Received): void {
    this.#reader?.resolve(result);
    this.#reader = undefined;
  }
}

export class VirtualUdp implements UdpHal {
  readonly clock: VirtualClock;
  readonly sent: UdpSent[] = [];
  readonly #wifi: WifiHal;
  readonly #sockets = new Set<Socket>();

  constructor(wifi: WifiHal, clock: VirtualClock) {
    this.#wifi = wifi;
    this.clock = clock;
  }

  bind(config: UdpConfig): Result<UdpSocketHal, UdpError> {
    if (this.#sockets.size === MAX_SLOTS) {
      return err("busy");
    }
    const socket = new Socket(this, config, config.port || this.#freePort());
    this.#sockets.add(socket);
    return ok(socket);
  }

  remove(socket: Socket): void {
    this.#sockets.delete(socket);
  }

  dispose(): void {
    for (const socket of this.#sockets) {
      socket.close();
    }
  }

  inject(
    port: number,
    fromIp: string,
    fromPort: number,
    bytes: readonly number[] | Uint8Array,
  ): void {
    for (const socket of this.#sockets) {
      if (socket.port === port) {
        socket.deliver(fromIp, fromPort, bytes);
      }
    }
  }

  send(packet: UdpSent): Result<void, UdpError> {
    const { ip, port, fromPort, bytes } = packet;
    const source = this.#source(ip);
    if (!source) {
      return err("io_error");
    }
    this.sent.push(packet);
    if (ip === BROADCAST || ip === source) {
      this.inject(port, source, fromPort, bytes);
    }
    return ok(undefined);
  }

  #source(ip: string): string | undefined {
    if (ip === LOOPBACK) {
      return LOOPBACK;
    }
    if (this.#wifi.isApActive() && (!this.#wifi.isConnected() || ip === this.#wifi.apIp())) {
      return this.#wifi.apIp();
    }
    return this.#wifi.isConnected() ? this.#wifi.ip() : undefined;
  }

  #freePort(): number {
    let port = FIRST_EPHEMERAL;
    while ([...this.#sockets].some((socket) => socket.port === port)) {
      port += 1;
    }
    return port;
  }
}
