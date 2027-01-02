import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { getBoard } from "#boards";
import {
  type ArrayTerm,
  type LengthOperator,
  type LengthProgram,
  type LengthStep,
  type LengthSteps,
  type LengthTest,
  checkProject,
  solveLengths,
} from "#compiler";

/* ---- Brute force: every interleaving at `await`, with helpers inlined ---- */

type Instruction =
  | { op: "resize"; to: number; from: number[]; add: number; atMost: number }
  | { op: "pause" | "end" | "stuck" }
  | { op: "jump"; to: number }
  | { op: "fork"; yes: number; no: number }
  | { op: "test"; array: number; operator: LengthOperator; limit: number; yes: number; no: number }
  | { op: "zero" | "next"; counter: number }
  | { op: "rounds"; counter: number; rounds: number; no: number }
  | { op: "elements"; counter: number; array: number; no: number };

type Patch = (target: number) => void;
type Slots = readonly number[];

interface Exits {
  return: Patch[];
  break: Patch[];
  continue: Patch[];
  labeledBreak: Map<string, Patch[]>;
  labeledContinue: Map<string, Patch[]>;
}

interface Outcome {
  yes: Patch[];
  no: Patch[];
}

/** Calls inside each other that are followed before a path is given up. */
const MAX_CALLS = 5;

/** Lengths up to which arrays without a limit are followed. */
const MAX_LENGTH = 12;

const COMPARISONS: Record<LengthOperator, (length: number, limit: number) => boolean> = {
  "<": (length, limit) => length < limit,
  "<=": (length, limit) => length <= limit,
  ">": (length, limit) => length > limit,
  ">=": (length, limit) => length >= limit,
  "===": (length, limit) => length === limit,
  "!==": (length, limit) => length !== limit,
};

function slotOf(term: ArrayTerm, slots: Slots, params: Slots): number {
  return typeof term === "number" ? slots[term]! : params[term.param]!;
}

class Unit {
  readonly code: Instruction[] = [];
  counters = 0;
  private calls = 0;

  constructor(
    private readonly program: LengthProgram,
    steps: LengthSteps,
    slots: Slots,
  ) {
    const exits: Exits = {
      return: [],
      break: [],
      continue: [],
      labeledBreak: new Map(),
      labeledContinue: new Map(),
    };
    this.steps(steps, slots, slots, exits);
    this.land(exits.return);
    this.put({ op: "end" });
  }

  private put<T extends Instruction>(instruction: T): T {
    this.code.push(instruction);
    return instruction;
  }

  private land(patches: Patch[], target = this.code.length): void {
    for (const patch of patches) patch(target);
  }

  private jump(): Patch {
    const jump = this.put({ op: "jump", to: -1 });
    return (target) => (jump.to = target);
  }

  private steps(steps: LengthSteps, slots: Slots, params: Slots, exits: Exits): void {
    for (const step of steps) this.step(step, slots, params, exits);
  }

  private step(step: LengthStep, slots: Slots, params: Slots, exits: Exits): void {
    const at = (term: ArrayTerm): number => slotOf(term, slots, params);
    switch (step.kind) {
      case "resize":
        this.put({
          op: "resize",
          to: at(step.to),
          from: step.from.map(at),
          add: step.add,
          atMost: step.atMost ?? Infinity,
        });
        break;
      case "pause":
        this.put({ op: "pause" });
        break;
      case "return":
        exits.return.push(this.jump());
        break;
      case "break":
      case "continue": {
        const patch = this.jump();
        if (step.label !== undefined) {
          const table = step.kind === "break" ? exits.labeledBreak : exits.labeledContinue;
          table.get(step.label)?.push(patch);
        } else {
          exits[step.kind].push(patch);
        }
        break;
      }
      case "branch": {
        const { yes, no } = this.test(step.test, slots, params);
        this.land(yes);
        this.steps(step.yes, slots, params, exits);
        const end = this.jump();
        this.land(no);
        this.steps(step.no, slots, params, exits);
        this.land([end]);
        break;
      }
      case "block": {
        const ownBreak: Patch[] = [];
        const labeledBreak = new Map(exits.labeledBreak);
        for (const label of step.labels ?? []) labeledBreak.set(label, ownBreak);
        const inner: Exits = {
          ...exits,
          break: step.isSwitch === true ? ownBreak : exits.break,
          labeledBreak,
        };
        this.steps(step.body, slots, params, inner);
        this.land(ownBreak);
        break;
      }
      case "call":
        this.call(
          step.helper,
          slots,
          step.args.map((arg) => (arg === undefined ? -1 : at(arg))),
        );
        break;
      default:
        this.loop(step, slots, params, exits);
    }
  }

  private call(helper: number, slots: Slots, params: Slots): void {
    if (this.calls === MAX_CALLS) {
      this.put({ op: "stuck" });
      return;
    }
    this.calls += 1;
    const exits: Exits = {
      return: [],
      break: [],
      continue: [],
      labeledBreak: new Map(),
      labeledContinue: new Map(),
    };
    this.steps(this.program.helpers[helper]!, slots, params, exits);
    this.land(exits.return);
    this.calls -= 1;
  }

  private loop(
    step: Extract<LengthStep, { kind: "count" | "each" | "while" }>,
    slots: Slots,
    params: Slots,
    exits: Exits,
  ): void {
    const counter = this.counters++;
    this.put({ op: "zero", counter });
    const skip = step.kind === "while" && step.startsWithBody ? [this.jump()] : [];
    const top = this.code.length;
    const out: Patch[] = [];
    if (step.kind === "while") {
      const { yes, no } = this.test(step.test, slots, params);
      this.land(yes);
      out.push(...no);
    } else {
      const check =
        step.kind === "count"
          ? this.put({ op: "rounds", counter, rounds: step.rounds, no: -1 })
          : this.put({ op: "elements", counter, array: slotOf(step.over!, slots, params), no: -1 });
      out.push((target) => (check.no = target));
    }
    this.land(skip);
    const isCallback = step.kind === "each" && step.isCallback;
    const ownBreak: Patch[] = [];
    const ownContinue: Patch[] = [];
    const labeledBreak = new Map(isCallback ? [] : exits.labeledBreak);
    const labeledContinue = new Map(isCallback ? [] : exits.labeledContinue);
    for (const label of step.labels ?? []) {
      labeledBreak.set(label, ownBreak);
      labeledContinue.set(label, ownContinue);
    }
    const inner: Exits = {
      return: isCallback ? [] : exits.return,
      break: ownBreak,
      continue: ownContinue,
      labeledBreak,
      labeledContinue,
    };
    this.steps(step.body, slots, params, inner);
    this.land(ownContinue);
    if (isCallback) this.land(inner.return);
    if (step.kind === "while") this.steps(step.next, slots, params, exits);
    else this.put({ op: "next", counter });
    this.land([this.jump()], top);
    this.land([...out, ...ownBreak]);
  }

  private test(test: LengthTest, slots: Slots, params: Slots): Outcome {
    switch (test.kind) {
      case "length": {
        const { operator, limit } = test;
        const array = slotOf(test.array, slots, params);
        return this.outcome(this.put({ op: "test", array, operator, limit, yes: -1, no: -1 }));
      }
      case "unknown":
        return this.outcome(this.put({ op: "fork", yes: -1, no: -1 }));
      case "known": {
        const jump = this.jump();
        return test.value ? { yes: [jump], no: [] } : { yes: [], no: [jump] };
      }
      case "not": {
        const { yes, no } = this.test(test.test, slots, params);
        return { yes: no, no: yes };
      }
      case "after":
        this.steps(test.steps, slots, params, {
          return: [],
          break: [],
          continue: [],
          labeledBreak: new Map(),
          labeledContinue: new Map(),
        });
        return this.test(test.test, slots, params);
      default: {
        const left = this.test(test.left, slots, params);
        this.land(test.kind === "and" ? left.yes : left.no);
        const right = this.test(test.right, slots, params);
        return test.kind === "and"
          ? { yes: right.yes, no: [...left.no, ...right.no] }
          : { yes: [...left.yes, ...right.yes], no: right.no };
      }
    }
  }

  private outcome(instruction: { yes: number; no: number }): Outcome {
    return {
      yes: [(target) => (instruction.yes = target)],
      no: [(target) => (instruction.no = target)],
    };
  }
}

interface Found {
  peak: number[];
  /** Whether every state was seen, so that `peak` is exact. */
  isComplete: boolean;
}

/** Searches for lengths above `limits`. */
function explore(program: LengthProgram, limits: readonly number[], budget: number): Found {
  const count = program.initial.length;
  const bodies = [program.boot, ...program.handlers.map(({ body }) => body)];
  const locals = [...program.locals];
  // every handler has local arrays of its own
  const slotsOf = (unit: number): number[] =>
    program.initial.map((_, array) =>
      program.locals.has(array) ? count + unit * locals.length + locals.indexOf(array) : array,
    );
  const units = bodies.map((body, unit) => new Unit(program, body, slotsOf(unit)));
  const lengths = count + units.length * locals.length;
  const owner = Array.from({ length: lengths }, (_, slot) =>
    slot < count ? slot : locals[(slot - count) % locals.length]!,
  );
  const active = lengths;
  const bases: number[] = [];
  let size = lengths + 1;
  for (const { counters } of units) {
    bases.push(size);
    size += 1 + counters;
  }
  const peak = [...program.initial];
  const seen = new Set<string>();
  const states: number[][] = [];
  let isComplete = true;
  const add = (state: number[]): void => {
    for (let slot = 0; slot < lengths; slot++) {
      const array = owner[slot]!;
      peak[array] = Math.max(peak[array]!, state[slot]!);
      if (state[slot]! > Math.min(limits[array]!, MAX_LENGTH)) {
        isComplete = false;
        return;
      }
    }
    const key = state.join();
    if (seen.has(key)) return;
    if (seen.size >= budget) {
      isComplete = false;
      return;
    }
    seen.add(key);
    states.push(state);
  };
  add([...program.initial, ...Array<number>(size - count).fill(0)]);
  for (let head = 0; head < states.length; head++) {
    const state = states[head]!;
    const unit = state[active]!;
    if (unit < 0) {
      for (let other = 1; other < units.length; other++) {
        if (state[bases[other]!]! >= 0) add(state.with(active, other));
      }
      continue;
    }
    const pc = bases[unit]!;
    const instruction = units[unit]!.code[state[pc]!]!;
    const next = state.with(pc, state[pc]! + 1);
    const go = (target: number): void => add(state.with(pc, target));
    switch (instruction.op) {
      case "resize": {
        let length = instruction.add;
        for (const slot of instruction.from) length += state[slot]!;
        next[instruction.to] = Math.min(Math.max(0, length), instruction.atMost);
        add(next);
        break;
      }
      case "pause":
        next[active] = -1;
        add(next);
        break;
      case "end": {
        const isRepeated = unit > 0 && program.handlers[unit - 1]!.isRepeated;
        const end = state.with(active, -1);
        end.fill(0, pc, pc + 1 + units[unit]!.counters);
        end[pc] = isRepeated ? 0 : -1;
        add(end);
        break;
      }
      case "stuck":
        isComplete = false;
        break;
      case "jump":
        go(instruction.to);
        break;
      case "fork":
        go(instruction.yes);
        go(instruction.no);
        break;
      case "test": {
        const { array, operator, limit, yes, no } = instruction;
        go(COMPARISONS[operator](state[array]!, limit) ? yes : no);
        break;
      }
      case "zero":
        next[pc + 1 + instruction.counter] = 0;
        add(next);
        break;
      case "next":
        next[pc + 1 + instruction.counter]! += 1;
        add(next);
        break;
      default: {
        const { counter, no } = instruction;
        const rounds = instruction.op === "rounds" ? instruction.rounds : state[instruction.array]!;
        if (state[pc + 1 + counter]! < rounds) add(next);
        else go(no);
      }
    }
  }
  return { peak, isComplete };
}

/* ---- Random programs ---- */

interface Shape {
  names: ArrayTerm[];
  /** Helpers that can be called from here. */
  helpers: number[];
  canPause: boolean;
  isLoop: boolean;
  isCallback: boolean;
  breakLabels: readonly string[];
  continueLabels: readonly string[];
}

const OPERATORS: LengthOperator[] = ["<", "<", "<=", ">", ">=", "===", "!=="];

class Generator {
  constructor(private seed: number) {}

  private below(count: number): number {
    this.seed = (Math.imul(this.seed, 1103515245) + 12345) & 0x7fffffff;
    return (this.seed >>> 8) % count;
  }

  private pick<T>(values: readonly T[]): T {
    return values[this.below(values.length)]!;
  }

  private test(depth: number, shape: Shape): LengthTest {
    const kind = this.below(depth > 0 ? 16 : 11);
    if (kind < 9) {
      const [array, operator] = [this.pick(shape.names), this.pick(OPERATORS)];
      return { kind: "length", array, operator, limit: this.below(6) - 1 + this.below(2) };
    }
    if (kind < 11) return { kind: "unknown" };
    if (kind === 11) return { kind: "not", test: this.test(depth - 1, shape) };
    if (kind === 12) {
      const steps = this.block(0, { ...shape, canPause: false, isCallback: true });
      return { kind: "after", steps, test: this.test(depth - 1, shape) };
    }
    const [left, right] = [this.test(depth - 1, shape), this.test(depth - 1, shape)];
    return { kind: kind < 15 ? "and" : "or", left, right };
  }

  private block(depth: number, shape: Shape): LengthStep[] {
    return Array.from({ length: 1 + this.below(3) }, () =>
      this.below(8) ? [this.step(depth, shape)] : this.results(shape),
    ).flat();
  }

  /** `to = from.splice(0, n, ...items)`, or `to = [...from.slice(-n), ...items]`. */
  private results({ names }: Shape): LengthStep[] {
    const [to, from] = [this.pick(names), this.pick(names)];
    const [count, items] = [this.below(4), this.below(3)];
    const resize = { kind: "resize" } as const;
    return this.below(2)
      ? [
          { ...resize, to, from: [from], add: 0 },
          { ...resize, to: from, from: [from], add: -count },
          { ...resize, to: from, from: [from], add: items },
        ]
      : [
          { ...resize, to, from: [from], add: 0, atMost: count + 1 },
          { ...resize, to, from: [to], add: items },
        ];
  }

  private step(depth: number, shape: Shape): LengthStep {
    const kind = this.below(depth > 0 ? 23 : 11);
    return kind < 11 ? this.simpleStep(kind, shape) : this.nestedStep(kind, depth - 1, shape);
  }

  private simpleStep(kind: number, shape: Shape): LengthStep {
    const [to, other] = [this.pick(shape.names), this.pick(shape.names)];
    const resize = { kind: "resize", to } as const;
    if (kind < 4) return { ...resize, from: [to], add: 1 + this.below(2) };
    if (kind === 4) return { ...resize, from: [to, other], add: this.below(2) };
    if (kind === 5) return { ...resize, from: [other], add: this.below(2) };
    if (kind === 6 && shape.canPause) return { kind: "pause" };
    if (kind === 7 && shape.helpers.length > 0) {
      return { kind: "call", helper: this.pick(shape.helpers), args: [to, other] };
    }
    if (kind === 8 && this.below(2) && !shape.isCallback) {
      if (shape.breakLabels.length > 0 && this.below(3) === 0) {
        return { kind: "break", label: this.pick(shape.breakLabels) };
      }
      if (shape.continueLabels.length > 0 && this.below(3) === 0) {
        return { kind: "continue", label: this.pick(shape.continueLabels) };
      }
      return { kind: shape.isLoop ? this.pick(["break", "continue", "return"]) : "return" };
    }
    if (kind === 9) return { ...resize, from: [], add: this.below(2) };
    if (kind === 10) return { ...resize, from: [other], add: 0, atMost: 2 };
    return { ...resize, from: [to], add: -1 };
  }

  private nestedStep(kind: number, depth: number, shape: Shape): LengthStep {
    if (kind < 17) {
      const no = this.below(2) ? this.block(depth, shape) : [];
      return { kind: "branch", test: this.test(2, shape), yes: this.block(depth, shape), no };
    }
    if (kind === 17) {
      const isSwitch = this.below(2) === 0;
      const label = isSwitch ? undefined : `b${depth}`;
      const blockShape: Shape =
        label === undefined ? shape : { ...shape, breakLabels: [...shape.breakLabels, label] };
      const exit: LengthStep = label === undefined ? { kind: "break" } : { kind: "break", label };
      const yes = [...this.block(depth, blockShape), exit];
      const body: LengthStep[] = [{ kind: "branch", test: this.test(1, shape), yes, no: [] }];
      return {
        kind: "block",
        ...(isSwitch ? { isSwitch: true } : { labels: [label!] }),
        body: [...body, ...this.block(depth, blockShape)],
      };
    }
    const loopLabel = !shape.isCallback && this.below(3) === 0 ? `l${depth}` : undefined;
    const loopShape: Shape = {
      ...shape,
      isLoop: !shape.isCallback,
      ...(loopLabel !== undefined && {
        breakLabels: [...shape.breakLabels, loopLabel],
        continueLabels: [...shape.continueLabels, loopLabel],
      }),
    };
    const labels = loopLabel === undefined ? {} : { labels: [loopLabel] };
    const body = this.block(depth, loopShape);
    if (kind === 18) return { kind: "count", rounds: this.below(4), body, ...labels };
    if (kind < 21) {
      const next = this.below(3) ? [] : this.block(0, { ...shape, isCallback: true });
      const startsWithBody = this.below(3) === 0;
      return { kind: "while", test: this.test(1, shape), body, next, startsWithBody, ...labels };
    }
    const over = this.pick(shape.names);
    if (kind === 21) return { kind: "each", over, body, isCallback: false, ...labels };
    const inner = {
      ...shape,
      canPause: false,
      isCallback: true,
      breakLabels: [],
      continueLabels: [],
    };
    return { kind: "each", over, body: this.block(depth, inner), isCallback: true };
  }

  program(): LengthProgram {
    const names = [...Array(1 + this.below(3)).keys()];
    const local = names.length;
    const hasLocal = this.below(3) === 0;
    const isRecursive = this.below(4) === 0;
    const count = this.below(3);
    const plain = {
      names,
      helpers: [],
      canPause: false,
      isLoop: false,
      isCallback: false,
      breakLabels: [],
      continueLabels: [],
    };
    const helpers = Array.from({ length: count }, (_, helper) =>
      this.block(1, {
        ...plain,
        names: [{ param: 0 }, { param: 1 }, ...names],
        helpers: [...Array(isRecursive ? count : helper).keys()],
        canPause: !isRecursive && this.below(2) === 0,
      }),
    );
    const handler = { ...plain, helpers: [...Array(count).keys()], canPause: true };
    const handlers = Array.from({ length: 1 + this.below(3) }, () => ({
      isRepeated: this.below(3) > 0,
      body: hasLocal
        ? [
            { kind: "resize", to: local, from: [], add: this.below(3) } as const,
            ...this.block(2, { ...handler, names: [...names, local] }),
          ]
        : this.block(2, handler),
    }));
    return {
      initial: [...names.map(() => (this.below(3) ? 0 : this.below(4))), ...(hasLocal ? [0] : [])],
      locals: new Set(hasLocal ? [local] : []),
      helpers,
      boot: this.below(2) ? [] : this.block(1, plain),
      handlers,
    };
  }
}

/* ---- Programs in TypeScript ---- */

const PRELUDE = `import { board } from "@0xp/panio/board";
import { Program, log, ms, sleep } from "@0xp/panio/std";
import type { f32, u8 } from "@0xp/panio/hal";
const program = new Program(board, { state: { kept: [1, 2] as u8[], on: false } });
const one: readonly u8[] = [1];
const xs: u8[] = [];
const ys: u8[] = [];
function grow(array: u8[]): void {
  const alias = array;
  alias.push(1);
}
`;

/** Ways to add one element to an array. */
const PUSHES: Record<string, (array: string) => string> = {
  directly: (array) => `${array}.push(1);`,
  "in a helper": (array) => `grow(${array});`,
  "in a callback": (array) => `one.forEach((v) => { ${array}.push(v); });`,
};

/** The room for `xs`, or the code of the first error and the line that it points to. */
async function roomFor(source: string): Promise<number | string | undefined> {
  const { diagnostics, memory } = await checkProject({
    board: getBoard("pico"),
    entry: "main.ts",
    projectRoot: join(import.meta.dir, "virtual"),
    virtualFiles: { "main.ts": `${PRELUDE}${source}` },
  });
  const first = diagnostics.find(({ severity }) => severity === "error");
  if (first !== undefined) {
    const line = `${PRELUDE}${source}`.split("\n")[first.line - 1] ?? "";
    return `${first.code} at ${line.slice(first.col - 1).split(";")[0]}`;
  }
  const named = (name: string) => memory?.arrays.find((array) => array.name === name);
  return (named("xs") ?? named("kept"))?.length;
}

type Row = readonly [
  name: string,
  source: (push: (array: string) => string) => string,
  room: number | "error",
];

const every = (body: string, kind = ""): string =>
  `program.every(ms(10), ${kind}() => { ${body} });\n`;
const task = (body: string): string => `program.spawn(async () => { ${body} });\n`;
const pause = "await sleep(ms(1));";
const trim = "if (xs.length > 32) xs.shift();";

/** The table under "Results" in the handoff. */
const RESULTS: readonly Row[] = [
  ["push, then trim to 32", (push) => every(`${push("xs")} ${trim}`), 33],
  [
    "two pushes behind length < 32",
    (push) => every(`if (xs.length < 32) { ${push("xs")} ${push("xs")} }`),
    33,
  ],
  ["task: push, await, push", (push) => task(`${push("xs")} ${pause} ${push("xs")}`), 2],
  [
    "one handler: length < 4, await, push",
    (push) => every(`if (xs.length < 4) { ${pause} ${push("xs")} }`, "async "),
    4,
  ],
  [
    "setup task pushes 3, handler pushes behind length < 10",
    (push) =>
      task(`${push("xs")} ${push("xs")} ${push("xs")}`) +
      every(`if (xs.length < 10) { ${push("xs")} }`),
    13,
  ],
  [
    "helper(z, z) pushes to both parameters",
    (push) =>
      `function both(a: u8[], b: u8[]): void { ${push("a")} ${push("b")} }\n${task("both(xs, xs);")}`,
    2,
  ],
  [
    "forEach over 3 elements pushes to another array",
    (push) => `const three: u8[] = [1, 2, 3];\n${task(`three.forEach(() => { ${push("xs")} });`)}`,
    3,
  ],
  [
    "copy, after await, of an array that another handler grows to 5",
    (push) =>
      every(
        `if (ys.length === 0) { ${pause} xs.length = 0; for (const _ of ys) { ${push("xs")} } }`,
        "async ",
      ) + every(`if (ys.length < 5) { ${push("ys")} }`),
    5,
  ],
  [
    "two handlers: length < 4, await, push",
    (push) => every(`if (xs.length < 4) { ${pause} ${push("xs")} }`, "async ").repeat(2),
    "error",
  ],
  [
    "trimmed push, and a second handler that only pushes",
    (push) => every(`${push("xs")} ${trim}`) + every(push("xs")),
    "error",
  ],
  ["push in one handler, trim only in another", (push) => every(push("xs")) + every(trim), "error"],
  [
    "two arrays that are copied into each other with one more element",
    (push) =>
      every(`xs.length = 0; for (const _ of ys) { ${push("xs")} } ${push("xs")}`) +
      every(`ys.length = 0; for (const _ of xs) { ${push("ys")} } ${push("ys")}`),
    "error",
  ],
  [
    "awaited helper with an open-ended loop, and a second task that pushes",
    (push) =>
      `async function fill(a: u8[]): Promise<void> { while (true) { ${pause} ${push("a")} } }\n` +
      task("await fill(xs);") +
      task(push("xs")),
    "error",
  ],
];

const UNBOUNDED = "ARRAY_UNBOUNDED at xs.push(1)";
const TOO_LONG = "LIMIT_EXCEEDED at xs.push(1)";

const five = "if (ys.length < 5) ys.push(1);";

const PROGRAMS: readonly (readonly [name: string, source: string, room: number | string])[] = [
  [
    "starts from the first elements of a state field",
    every("if (program.state.kept.length < 4) program.state.kept.push(1, 1);"),
    5,
  ],
  [
    "a local array starts over in a loop",
    task("while (true) { const xs: u8[] = []; xs.push(1); await sleep(ms(1)); }"),
    1,
  ],
  [
    "a local array starts over in a helper that is called twice",
    `function sum(): number { const xs: u8[] = [1]; xs.push(1); return xs.length; }\n${every("log(`${sum()} ${sum()}`);")}`,
    2,
  ],
  [
    "a local array keeps its limit while other handlers run",
    every(
      "const xs: u8[] = []; if (xs.length < 2) { await sleep(ms(1)); xs.push(1); }",
      "async ",
    ).repeat(2),
    1,
  ],
  [
    "functions that call each other with swapped arrays",
    `function swap(a: u8[], b: u8[], n: u8): void { a.push(1); if (n > 0) swap(b, a, 0); }\n${every("swap(xs, ys, 1);")}`,
    "ARRAY_UNBOUNDED at a.push(1)",
  ],
  [
    "a recursive function that checks the length",
    `function fill(a: u8[]): void { if (a.length < 7) { a.push(1); fill(a); } }\n${every("fill(xs);")}`,
    7,
  ],
  [
    "counted loops",
    task("for (let i = 0; i < 16; i += 3) for (let j = 5; j > 0; j--) xs.push(1);"),
    30,
  ],
  [
    "a counted loop that ends early",
    task("for (let i = 0; i < 1_000_000; i++) if (xs.length < 9) xs.push(1);"),
    9,
  ],
  [
    "a counted loop with too many rounds",
    task("for (let i = 0; i < 1_000_000; i++) xs.push(1);"),
    TOO_LONG,
  ],
  [
    "a counter that a callback changes",
    task("for (let i = 0; i < 4; i++) { xs.push(1); one.forEach(() => { i--; }); }"),
    UNBOUNDED,
  ],
  [
    "a counter that comes from outside the loop",
    task("let i = 0; for (; i < 4; i++) xs.push(1);"),
    UNBOUNDED,
  ],
  [
    "a task that waits an unknown number of times",
    task(
      "for (let i = 0; i < 3; i++) { while (program.state.on) await sleep(ms(1)); xs.push(1); }",
    ),
    3,
  ],
  [
    "an index that runs over another array",
    task("for (let i = 0; i < one.length; i++) xs.push(1);"),
    1,
  ],
  ["constants on the left", every("if (32 > xs.length) xs.push(1);"), 32],
  ["!=", every("if (xs.length != 6) xs.push(1);"), 6],
  ["a length as a condition", every("if (!xs.length) xs.push(1, 1);"), 2],
  [
    "&& and ||",
    every(
      "if (program.state.on && xs.length < 5) xs.push(1); if (xs.length >= 8 || program.state.on) return; xs.push(1);",
    ),
    8,
  ],
  ["short circuits", every("xs.length < 3 && xs.push(1); xs.length > 3 || xs.push(1);"), 4],
  ["a conditional expression", every("const n = xs.length < 3 ? xs.push(1) : 0; log(`${n}`);"), 3],
  ["the result of push", task("while (xs.push(1) < 5) log(`x`);"), 5],
  ["do ... while", task("do { xs.push(1); } while (xs.length < 5);"), 5],
  [
    "cases of a switch",
    every(
      "switch (xs.length) { case 0: case 1: xs.push(1); break; case 2: xs.push(1, 1); break; default: xs.length = 0; }",
    ),
    4,
  ],
  [
    "break and continue in a loop",
    task(
      "while (true) { if (xs.length === 6) break; if (program.state.on) continue; xs.push(1); }",
    ),
    6,
  ],
  ["a limit with a fraction", every("if (xs.length < 4.5) xs.push(1);"), UNBOUNDED],
  [
    "a limit that is no constant",
    every("if (xs.length < ys.length) xs.push(1); if (ys.length < 3) ys.push(1);"),
    UNBOUNDED,
  ],
  ["push without elements", every("xs.push(); xs.pop();"), 0],
  [
    "a loop header that only reads its counter",
    task("for (let i = 0; i < 2; i + 1) xs.push(1);"),
    UNBOUNDED,
  ],
  [
    "a counter that another variable of the loop header changes",
    task("for (let i = 0, _ = one.some(() => { i = -10; return true; }); i < 2; i++) xs.push(1);"),
    UNBOUNDED,
  ],
  [
    "a counter that stops counting because `f32` rounds it",
    task("for (let i: f32 = 16_777_216; i < 16_777_220; i++) xs.push(1);"),
    UNBOUNDED,
  ],
  [
    "a counter that can be undefined",
    task("for (let i: u8 | undefined = 0; i < 4; i++) xs.push(1);"),
    UNBOUNDED,
  ],
  [
    "a counter that starts below any `i32`",
    task("for (let i = -3_000_000_000; i < 2; i += 1_000_000_000) xs.push(1);"),
    UNBOUNDED,
  ],
  [
    "a default value that no call needs",
    `function use(a: u8[] = [xs.pop() ?? 0]): number { return a.length; }\n${every("xs.push(1); use(ys);")}`,
    UNBOUNDED,
  ],
  [
    "a default value that every call needs",
    `function use(a: u8[] = [xs.pop() ?? 0]): number { return a.length; }\n${every("xs.push(1); use();")}`,
    1,
  ],
  [
    "a constant that `f32` rounds to 0",
    `const tiny = 1e-50;\n${every("if (tiny) return; xs.push(1);")}`,
    UNBOUNDED,
  ],
  [
    "two handlers that wait for a helper without an `await`",
    `async function done(): Promise<void> {}\n${every(`if (xs.length < 4) { await done(); xs.push(1); }`, "async ").repeat(2)}`,
    UNBOUNDED,
  ],
  [
    "a case next to `default`",
    every("switch (one.length) { case xs.push(1): default: log(`x`); }"),
    `${UNBOUNDED}: default: log(\`x\`)`,
  ],
  ["map", every(`${five} const xs = ys.map((y) => y); log(\`\${xs.length}\`);`), 5],
  ["filter", every(`${five} const xs = ys.filter((y) => y > 1); log(xs.join());`), 5],
  ["the end of an array", every(`${five} const xs = ys.slice(-2); log(\`\${xs.length}\`);`), 2],
  ["the start of an array", every(`${five} const xs = ys.slice(0, 3); log(\`\${xs.length}\`);`), 3],
  [
    "a slice without constants",
    every(`${five} const xs = ys.slice(-ys.length, ys.length); log(\`\${xs.length}\`);`),
    5,
  ],
  ["concat", every(`${five} const xs = ys.concat(one, 1, ys); log(\`\${xs.length}\`);`), 12],
  ["spread", every(`${five} const xs = [0, ...ys, ...one]; log(\`\${xs.length}\`);`), 7],
  [
    "spread in push and unshift",
    every("if (xs.length < 4) { xs.push(...one); xs.unshift(1, ...one); }"),
    6,
  ],
  ["unshift without a check", every("xs.unshift(1);"), "ARRAY_UNBOUNDED at xs.unshift(1)"],
  [
    "a splice that removes the first elements",
    every("if (xs.length > 3) xs.splice(0, 2); xs.push(1);"),
    4,
  ],
  ["a splice that may remove nothing", every("if (xs.length < 3) xs.splice(1, 2, 7);"), 3],
  [
    "what a splice removed",
    every(`${five} if (ys.length > 4) { const xs = ys.splice(1); log(\`\${xs.length}\`); }`),
    4,
  ],
  [
    "a window over the last values of a state field",
    every("program.state.kept = [...program.state.kept.slice(-7), 1];"),
    8,
  ],
  [
    "a state field that is replaced by itself and one more",
    every("program.state.kept = [...program.state.kept, 1];"),
    "ARRAY_UNBOUNDED at [...program.state.kept, 1]",
  ],
  [
    "a new array that a helper returns",
    `function make(n: number): u8[] { const made: u8[] = [1]; if (n > 1) made.push(1); return made; }\n${every("const xs = make(1); xs.push(1);")}`,
    3,
  ],
  [
    "the longest of the arrays that a helper returns",
    `function make(isAll: boolean): u8[] { if (isAll) return ys.slice(); const few = [...one]; return few; }\n${every(`${five} const xs = make(true); log(\`\${xs.length}\`);`)}`,
    5,
  ],
  [
    "an array that a helper passes through",
    `const same = (array: u8[]): u8[] => array;\n${every("if (same(xs).length < 3) same(xs).push(1);")}`,
    3,
  ],
  [
    "a result that lives on while another handler changes its source",
    every("const xs = ys.filter((y) => y > 0); await sleep(ms(1)); log(xs.join());", "async ") +
      every(five),
    5,
  ],
  [
    "a returned array that is made in every round",
    `async function make(): Promise<u8[]> { const made: u8[] = []; for (let i = 0; i < 3; i++) { ${pause} made.push(1); } return made; }\n${task("for (;;) { const xs = await make(); log(`${xs.length}`); }")}`,
    3,
  ],
];

describe("length analysis", () => {
  test.each(Object.entries(PUSHES))("gives the limits of the plan for push %s", async (_, push) => {
    const found = await Promise.all(
      RESULTS.map(async ([name, source]) => {
        const room = await roomFor(source(push));
        const isUnbounded =
          typeof room === "string" && /^ARRAY_UNBOUNDED at \w+\.push\(\w\)/u.test(room);
        return [name, isUnbounded ? "error" : room];
      }),
    );
    expect(found).toEqual(RESULTS.map(([name, , room]) => [name, room]));
  });

  test("follows conditions, loops and calls", async () => {
    const found = await Promise.all(
      PROGRAMS.map(async ([name, source]) => [name, await roomFor(source)]),
    );
    expect(found).toEqual(PROGRAMS.map(([name, , room]) => [name, room]));
  }, 30_000);

  test("never reserves less than a program can reach, and rarely more", () => {
    const generator = new Generator(1);
    const counts = { programs: 0, compared: 0, exact: 0 };
    while (counts.programs < 3000) {
      const program = generator.program();
      const { limits, conflicts } = solveLengths(program);
      if (conflicts.length === 0) {
        counts.programs += 1;
        const { peak, isComplete } = explore(program, limits, 1000);
        if (peak.some((length, array) => length > limits[array]!)) {
          throw new Error(`limits ${limits}, reached ${peak}: ${JSON.stringify(program)}`);
        }
        if (isComplete) {
          counts.compared += limits.length;
          counts.exact += limits.filter((limit, array) => limit === peak[array]).length;
        }
      }
    }
    expect(counts.compared).toBeGreaterThan(2000);
    expect(counts.exact / counts.compared).toBeGreaterThan(0.85);
  });
});
