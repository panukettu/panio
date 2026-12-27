// @ts-nocheck `@0xp/panio/board` only exists inside compiler.test.ts, which typechecks this file.
import { board } from "@0xp/panio/board";
import type { i32, u8 } from "@0xp/panio/hal";
import { Channel, Program, log } from "@0xp/panio/std";

interface Point {
  x: i32;
  y?: i32;
}

interface Config {
  id: u8;
  label?: string;
  speed?: number;
  mode?: "fast" | "slow";
  isOn?: boolean;
  pos?: Point;
  default?: u8;
  extra?: u8 | undefined;
}

type Shape =
  | { kind: "circle"; r: u8; name?: string }
  | { kind: "square"; side: u8; round?: u8 }
  | { kind: "dot" };

type Tagged = { flag?: true; type: "a"; a: u8 } | { flag?: true; type: "b"; b: u8 };

const TABLE: readonly Config[] = [
  { id: 1 },
  { id: 2, label: "two", mode: "slow" },
  { id: 3, pos: { x: 4 }, isOn: false },
  { id: 4, pos: { x: 5, y: 6 }, speed: 0 },
];
const FIXED: Config = { id: 9, label: "fixed" };

const program = new Program(board);
const queue = new Channel<Config, 2>(2);

function describePoint(pos: Point | undefined): string {
  return pos?.y === undefined ? "flat" : "deep";
}

function show(config: Config): void {
  const { id, label, mode } = config;
  log(`${id} ${label ?? "-"} ${config.label ?? "none"} ${mode ?? "auto"} ${config.speed ?? 50}\n`);
  if (config.label) log(`label ${config.label} ${config.label.length}\n`);
  if (config.label === "two") log("is two\n");
  if (config.mode !== "slow") log("not slow\n");
  if (config.isOn === undefined) log("no switch\n");
  if (config.isOn === false) log("off\n");
  if (config.speed !== undefined) log(`speed ${config.speed + 1}\n`);
  if (!config.speed) log("still\n");
  if (config.pos) log(`pos ${config.pos.x} ${config.pos.y ?? -1}\n`);
  log(`${config.pos?.x ?? -2} ${config.pos?.y ?? -3} ${describePoint(config.pos)}\n`);
  log(`${config.default ?? 7} ${config.extra === undefined}\n`);
}

function area(shape: Shape): i32 {
  if (shape.kind === "circle") {
    log(`${shape.name ?? "unnamed"} `);
    return 3 * shape.r * shape.r;
  }
  return shape.kind === "square" ? shape.side * shape.side - (shape.round ?? 0) : 0;
}

function valueOf(tagged: Tagged): i32 {
  return (tagged.type === "a" ? tagged.a : tagged.b) + (tagged.flag ? 100 : 0);
}

function merge(base: Config, patch: Partial<Config>): Config {
  return { ...base, ...patch };
}

function nextPoint(): Point | undefined {
  const config = queue.tryRecv();
  return config?.pos;
}

function change(): void {
  const own: Config = { id: 5, speed: 2, pos: { x: 1 } };
  own.label = "set";
  own.speed = 8;
  own.speed += 1;
  own.speed++;
  own.extra = 4;
  log(`${own.label} ${own.speed} ${own.extra} ${own.mode ?? "auto"}\n`);
  own.extra = undefined;
  own.pos = { x: 1 };
  own.pos.x += 6;
  own.pos.y = own.pos.x;
  log(`${own.extra ?? 1} ${own.pos?.x ?? 0} ${own.pos?.y ?? 0}\n`);
}

program.spawn(async () => {
  for (const config of TABLE) show(config);
  log(`${FIXED.label ?? "?"} ${FIXED.mode ?? "?"} ${FIXED.speed === undefined}\n`);
  change();
  const base: Config = { id: 5, speed: 2, label: "base" };
  show(merge(base, { mode: "fast" }));
  show(merge(base, { label: "patched", id: 6 }));
  log(`${area({ kind: "circle", r: 2 })} ${area({ kind: "circle", r: 1, name: "o" })} `);
  log(`${area({ kind: "square", side: 3, round: 1 })} ${area({ kind: "dot" })}\n`);
  log(`${valueOf({ type: "a", a: 1 })} ${valueOf({ type: "b", b: 2, flag: true })}\n`);
  queue.trySend({ id: 1, pos: { x: 1 } });
  queue.trySend({ id: 1 });
  log(`${nextPoint()?.x ?? 0} ${nextPoint()?.x ?? 0} ${nextPoint()?.x ?? 0}\n`);
  const found = TABLE.find(({ label }) => label === "two");
  log(`${found?.label ?? "lost"} ${found?.default ?? 1} ${TABLE[1]!.label ?? "x"}\n`);
});
