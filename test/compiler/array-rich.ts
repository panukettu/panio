// @ts-nocheck `@0xp/panio/board` only exists inside compiler.test.ts, which typechecks this file.
import { board } from "@0xp/panio/board";
import type { f32, i32, u32, u8 } from "@0xp/panio/hal";
import { Program, log, ms, sleep } from "@0xp/panio/std";

interface Sensor {
  name: string;
  readings: i32[];
}

type Temp = { kind: "temp"; at: u32; celsius: f32 };
type Click = { kind: "click"; at: u32; button: u8 };
type Reset = { kind: "reset" };
type Batch = { kind: "batch"; at: u32; label: string; values: i32[] };
type Event = Temp | Click | Reset | Batch;
type Timed = Temp | Click;

const noRows: i32[][] = [];
const noNames: string[] = [];

const program = new Program(board, {
  state: {
    round: 0 as i32,
    grid: [] as i32[][],
    last: "none" as string,
    names: [] as string[],
  },
});

function show(xs: readonly number[]): void {
  log(`${xs.join(" ")} (${xs.length})\n`);
}

function showAll(rows: readonly (readonly number[])[]): void {
  for (const row of rows) log(`[${row.join()}]`);
  log(`${rows.length}\n`);
}

function makeRow(n: i32): i32[] {
  const row: i32[] = [];
  for (let i = 0; i < n; i++) row.push(i * n);
  return row;
}

function identity(size: i32): i32[][] {
  const rows: i32[][] = [];
  for (let y = 0; y < size; y++) {
    const row: i32[] = [];
    for (let x = 0; x < size; x++) row.push(x === y ? 1 : 0);
    rows.push(row);
  }
  return rows;
}

function nested(): void {
  const mixed = [[1, 2], [0.5]];
  log(`${mixed[0]![1]!} ${mixed[1]![0]!} ${mixed[9]?.[0] ?? -1} ${mixed[1]?.[7] ?? -2}\n`);
  const matrix = identity(3);
  matrix[1]![0] = 7;
  matrix[2]!.push(8, 9);
  showAll(matrix);
  log(`${matrix[5]?.length ?? -1} ${matrix[2]?.length ?? -1} ${matrix.length}\n`);
  const shared = matrix[0]!;
  matrix.push(shared, [4]);
  shared.push(6);
  showAll(matrix);
  const popped = matrix.pop();
  if (popped !== undefined) show(popped);
  matrix.shift();
  matrix.pop();
  matrix.shift();
  showAll(matrix);
  matrix[0] = [3, 2, 1];
  matrix[0] = matrix[0]!;
  matrix.unshift([1], [2, 2]);
  const cut = matrix.splice(1, 1, [5], [5, 5]);
  showAll(cut);
  showAll(matrix);
  showAll(matrix.map((row) => row.filter((x) => x > 1)));
  showAll(matrix.filter((row) => row.length > 1));
  matrix.sort((a, b) => b.length - a.length);
  showAll(matrix);
  matrix.reverse();
  showAll(matrix.slice(1).concat(cut, [[0]]));
  matrix.fill([8], 1, 3);
  showAll([...matrix, ...cut]);
  matrix.length = 0;
  let total = 0;
  for (let y = 0; y < cut.length; y++) {
    cut[y]!.forEach((x) => {
      total += x * (y + 1);
    });
  }
  log(`${total} ${matrix.length}\n`);
}

function sensors(): void {
  const own = [20, 21];
  const all: Sensor[] = [{ name: "a", readings: own }];
  all.push({ name: "b", readings: makeRow(3) });
  own.push(22);
  for (let i = 0; i < 3; i++) all.push({ name: `n${i}`, readings: [i, ...own] });
  const { name, readings } = all[1]!;
  readings.push(99);
  log(`${name} ${readings.length} ${all[1]!.readings.length}\n`);
  let best = all[0]!;
  for (const one of all) {
    if (one.readings.length > best.readings.length) best = one;
  }
  best = { ...best, name: best.name + "!" };
  best = { ...best, readings: [...best.readings, -1] };
  log(`${best.name} ${best.readings.join("/")}\n`);
  const removed = all.shift();
  log(`${removed?.name ?? "?"} ${all.map((one) => one.name).join()}\n`);
  all.splice(0, 2);
  for (const one of all) log(`${one.name}=${one.readings.join("+")} `);
  const found = all.find((one) => one.readings.includes(1));
  log(`${found?.name ?? "none"} ${all.findIndex((one) => one.name === "n2")}\n`);
}

function warm(temp: Temp): string {
  return `${temp.celsius} at ${temp.at}`;
}

function describe(e: Event): string {
  switch (e.kind) {
    case "temp":
      return warm(e);
    case "click":
      return "button " + `${e.button}`;
    case "batch":
      return `${e.label}: ${e.values.join("|")}`;
    case "reset":
      return "reset";
  }
}

function events(): void {
  const list: Event[] = [{ kind: "temp", at: 1, celsius: 21.5 }, { kind: "reset" }];
  const click: Click = { kind: "click", at: 2, button: 3 };
  list.push(click);
  list.push({ kind: "batch", at: 4, label: ["x", "y"].join("-"), values: [1, 2, 3] });
  for (const e of list) log(`${describe(e)}\n`);
  for (const e of list) {
    if (e.kind === "batch") e.values.push(4);
    if (e.kind !== "reset") log(`${e.at} `);
  }
  log(`${list[1]?.kind ?? "none"} ${list[9]?.kind ?? "none"}\n`);
  const last = list.pop();
  if (last?.kind === "batch") log(`${last.label} ${last.values.length}\n`);
  list[0] = { kind: "batch", at: 7, label: "again", values: makeRow(2) };
  list[0] = { kind: "reset" };
  list.reverse();
  const timed: Timed[] = [
    { kind: "click", at: 5, button: 1 },
    { kind: "temp", at: 6, celsius: -0.5 },
  ];
  let at = 0;
  for (const e of timed) at += e.at;
  let current: Event = timed[1]!;
  log(`${at} ${describe(current)} `);
  current = { kind: "batch", at: 0, label: `l${at}`, values: [at] };
  log(`${describe(current)} ${list.map((e) => e.kind).join()}\n`);
  const temps = list.filter((e) => e.kind !== "temp");
  log(`${temps.length} ${timed.findIndex((e) => e.kind === "temp")}\n`);
}

function step(n: i32): i32 {
  log(`<${n}>`);
  return n;
}

function texts(): void {
  const words = ["one", "two"];
  words.push(`v=${step(1)}-${step(2)}`, "a" + words.length);
  log(`${words.join()} ${words.join(", ")} ${words.join("")}\n`);
  log(`${words.includes("v=1-2")} ${words.indexOf("a2")} ${words.indexOf("nope")}\n`);
  let text = "";
  for (let i = 0; i < 30; i++) text += `${i},`;
  log(text);
  log(`${text.length} ${text === words[0]!} ${words[0] === "one"}\n`);
  const bools = [true, false].join("&");
  const nothing: string[] = [];
  log(`${bools} [${nothing.join("-")}] ${[0.5, 4_000_000_000].join(" ")}\n`);
  switch (words[3]!) {
    case "one":
      log("literal\n");
      break;
    case "a2":
      log("dynamic\n");
      break;
    default:
      log("neither\n");
  }
  const pick = words.length > 3 ? words[2]! : "short";
  const longer = pick.length > 3 ? pick + pick : pick;
  log(longer);
  log(`\n${longer !== pick} ${words.map((w) => w + "?").join(" ")}\n`);
}

program.watch("last", (last, prev) => log(`{${prev}>${last}}`));

program.watch("grid", (grid) => log(`{grid ${grid.length}}`));

function lastRound(): string {
  return program.state.round < 5 ? `<${program.state.last}>` : "over";
}

program.watch(lastRound, (last, prev) => log(`{${prev} ${last}}`));

program.watch(lastRound, async (last, prev) => {
  await sleep(ms(310));
  log(`{late ${prev} ${last}}`);
});

program.spawn(async () => {
  nested();
  sensors();
  events();
  texts();
  const rows = identity(2);
  let label = `rows ${rows.length}`;
  await sleep(ms(1));
  rows.push([rows.length]);
  label += "!";
  showAll(rows);
  log(`${label}\n`);
  for (const row of rows) {
    if (row.length === 1) break;
    const copy = [...row, 5];
    await sleep(ms(1));
    show(copy);
  }
});

program.every(ms(300), () => {
  program.state.round += 1;
  const { round } = program.state;
  program.state.last = `round ${round}`;
  program.state.names = [...program.state.names, `n${round}`];
  program.state.grid = [...program.state.grid, makeRow(round)];
  if (round === 3) {
    showAll(program.state.grid);
    log(`${program.state.names.join()}\n`);
  }
  if (round > 4) {
    program.state.last = "done";
    program.state.names = noNames;
    program.state.grid = noRows;
  }
});
