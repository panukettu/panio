import type {
  ArrayTerm,
  BlockStep,
  CallStep,
  CountStep,
  EachStep,
  ExitStep,
  LengthOperator,
  LengthProblem,
  LengthProgram,
  LengthResult,
  LengthStep,
  LengthSteps,
  LengthTest,
  ResizeStep,
  WhileStep,
} from "../types.ts";
import { MAX_ELEMENTS } from "./constants.ts";
import {
  type Env,
  type Reached,
  argumentsOf,
  arrayAt,
  callKey,
  canGrow,
  changedArrays,
  innerSteps,
  isOpen,
  ownSteps,
  lengthConflicts,
  originsOf,
  reachedSteps,
  sumOf,
  testedSteps,
  testsOf,
} from "./length-steps.ts";

/** The most elements that each array can have at one point of the program. */
type Limits = readonly number[];

type LabeledLimits = ReadonlyMap<string, Limits>;

/** The limits by the way in which some steps end; absent for those that cannot happen. */
interface Exits {
  readonly next?: Limits | undefined;
  readonly return?: Limits | undefined;
  readonly break?: Limits | undefined;
  readonly continue?: Limits | undefined;
  readonly breaks?: LabeledLimits | undefined;
  readonly continues?: LabeledLimits | undefined;
}

/** The limits when a condition holds, and when it does not. */
interface Outcome {
  readonly yes?: Limits | undefined;
  readonly no?: Limits | undefined;
}

/** What leaves a loop before its end. */
interface EarlyExits {
  return?: Limits | undefined;
  break?: Limits | undefined;
  breaks?: LabeledLimits | undefined;
  continues?: LabeledLimits | undefined;
}

interface Solver {
  readonly program: LengthProgram;
  readonly origins: ReturnType<typeof originsOf>;
  /** Constants that can limit each length, and those just below, in ascending order. */
  readonly marks: readonly (readonly number[])[];
  /** Helpers that can call themselves. */
  readonly recursive: ReadonlySet<number>;
  readonly pauses: Map<LengthSteps, number>;
  readonly peak: number[];
  readonly problems: Map<number, LengthProblem>;
  /** The limits after an `await`, when other handlers may have run. */
  shared: Limits;
  /** The highest limits that handlers leave to each other. */
  given: Limits;
  /** Rounds of loops that can still be followed one by one. */
  rounds: number;
}

/** Functions that call each other. Nobody knows how often, so what they add to has no limit. */
interface Cycle {
  readonly base: Limits;
  readonly grown: ReadonlySet<number | undefined>;
  readonly seen: Set<string>;
}

interface Run {
  readonly solver: Solver;
  readonly env: Env;
  /** Arrays that nothing else changes, so their limit survives an `await`. */
  readonly alone: ReadonlySet<number | undefined>;
  readonly cycle?: Cycle;
}

type Round = (start: Limits) => Limits | undefined;

type LoopStep = CountStep | EachStep | WhileStep;

/** Keeps the compiler fast for nested loops with thousands of rounds. */
const MAX_ROUNDS = 200_000;

/** How often a limit rises by itself before it jumps to the next compared constant. */
const FREE_RISES = 3;

const OPPOSITES: Readonly<Record<LengthOperator, LengthOperator>> = {
  "<": ">=",
  "<=": ">",
  ">": "<=",
  ">=": "<",
  "===": "!==",
  "!==": "===",
};

/* ---- Limits ---- */

function join(a: Limits | undefined, b: Limits | undefined): Limits | undefined {
  return a && b ? a.map((limit, array) => Math.max(limit, b[array] ?? 0)) : (a ?? b);
}

function isWithin(limits: Limits, bounds: Limits): boolean {
  return limits.every((limit, array) => limit <= (bounds[array] ?? 0));
}

function joinLabeled(
  a: LabeledLimits | undefined,
  b: LabeledLimits | undefined,
): LabeledLimits | undefined {
  if (a === undefined || b === undefined) {
    return a ?? b;
  }
  const merged = new Map(a);
  for (const [label, limits] of b) {
    merged.set(label, join(merged.get(label), limits) ?? limits);
  }
  return merged;
}

function takeLabels(
  map: LabeledLimits | undefined,
  labels: readonly string[] | undefined,
): readonly [matched: Limits | undefined, rest: LabeledLimits | undefined] {
  if (map === undefined || labels === undefined || labels.length === 0) {
    return [undefined, map];
  }
  let matched: Limits | undefined;
  const rest = new Map<string, Limits>();
  for (const [label, limits] of map) {
    if (labels.includes(label)) {
      matched = join(matched, limits);
    } else {
      rest.set(label, limits);
    }
  }
  return [matched, rest.size === 0 ? undefined : rest];
}

/** How `first` and then `second` end. */
function followedBy(first: Exits, second: Exits): Exits {
  return {
    next: second.next,
    return: join(first.return, second.return),
    break: join(first.break, second.break),
    continue: join(first.continue, second.continue),
    breaks: joinLabeled(first.breaks, second.breaks),
    continues: joinLabeled(first.continues, second.continues),
  };
}

function joinExits(a: Exits, b: Exits): Exits {
  const next = join(a.next, b.next);
  return followedBy(a, { ...b, next });
}

/** The longest that an array of at most `limit` elements can be if it passes the comparison. */
const NARROWED: Readonly<Record<LengthOperator, (limit: number, other: number) => number>> = {
  "<": (limit, other) => Math.min(limit, other - 1),
  "<=": (limit, other) => Math.min(limit, other),
  ">": (limit, other) => (limit > other ? limit : -1),
  ">=": (limit, other) => (limit >= other ? limit : -1),
  "===": (limit, other) => (limit >= other ? other : -1),
  "!==": (limit, other) => (limit === other ? other - 1 : limit),
};

function narrow(
  limits: Limits,
  array: number | undefined,
  operator: LengthOperator,
  other: number,
): Limits | undefined {
  if (array === undefined) {
    return limits;
  }
  const limit = NARROWED[operator](limits[array] ?? 0, other);
  return limit < 0 ? undefined : limits.with(array, limit);
}

/* ---- Steps ---- */

/** The array that a term stands for, unless it needs no limit. */
function limitedAt({ solver, env }: Run, term: ArrayTerm): number | undefined {
  const array = arrayAt(term, env);
  return array === undefined || isOpen(solver.program, array) ? undefined : array;
}

function resize(run: Run, step: ResizeStep, now: Limits): Limits {
  const { solver, env } = run;
  const to = limitedAt(run, step.to);
  if (to === undefined) {
    return now;
  }
  const from = step.from.map((source) => arrayAt(source, env));
  const total = sumOf(from.map((source) => now[source ?? -1] ?? 0)) + step.add;
  const length = Math.min(Math.max(0, total), step.atMost ?? Infinity);
  const limit = length > MAX_ELEMENTS ? Infinity : length;
  if (canGrow({ step, env })) {
    recordPeak(solver, to, limit, { step, from, isTooLong: Number.isFinite(length) });
  }
  return now.with(to, limit);
}

function recordPeak(
  { peak, problems }: Solver,
  array: number,
  limit: number,
  problem: LengthProblem,
): void {
  peak[array] = Math.max(peak[array] ?? 0, limit);
  if (limit === Infinity && !problems.has(array)) {
    problems.set(array, problem);
  }
}

function pause({ solver, alone }: Run, now: Limits): Limits {
  solver.given = join(solver.given, now) ?? now;
  return now.map((limit, array) => (alone.has(array) ? limit : (solver.shared[array] ?? 0)));
}

function walk(run: Run, steps: LengthSteps, start: Limits | undefined): Exits {
  let exits: Exits = { next: start };
  for (const step of steps) {
    if (exits.next === undefined) {
      return exits;
    }
    exits = followedBy(exits, walkStep(run, step, exits.next));
  }
  return exits;
}

function walkBlock(run: Run, step: BlockStep, now: Limits): Exits {
  const { next, break: left, breaks, ...exits } = walk(run, step.body, now);
  const [labeled, rest] = takeLabels(breaks, step.labels);
  const caught = step.isSwitch === true ? join(left, labeled) : labeled;
  return {
    ...exits,
    ...(step.isSwitch === true ? {} : { break: left }),
    breaks: rest,
    next: join(next, caught),
  };
}

function walkExit({ kind, label }: ExitStep, now: Limits): Exits {
  if (label === undefined) {
    return { [kind]: now };
  }
  const map = new Map([[label, now]]);
  return kind === "continue" ? { continues: map } : { breaks: map };
}

function walkStep(run: Run, step: LengthStep, now: Limits): Exits {
  switch (step.kind) {
    case "resize": {
      return { next: resize(run, step, now) };
    }
    case "pause": {
      return { next: pause(run, now) };
    }
    case "branch": {
      const { yes, no } = check(run, step.test, now);
      return joinExits(walk(run, step.yes, yes), walk(run, step.no, no));
    }
    case "block": {
      return walkBlock(run, step, now);
    }
    case "call": {
      return { next: walkCall(run, step, now) };
    }
    default: {
      return isLoop(step) ? walkLoop(run, step, now) : walkExit(step, now);
    }
  }
}

function check(run: Run, test: LengthTest, now: Limits | undefined): Outcome {
  if (now === undefined) {
    return {};
  }
  switch (test.kind) {
    case "length": {
      const array = limitedAt(run, test.array);
      return {
        yes: narrow(now, array, test.operator, test.limit),
        no: narrow(now, array, OPPOSITES[test.operator], test.limit),
      };
    }
    case "known": {
      return test.value ? { yes: now } : { no: now };
    }
    case "not": {
      const { yes, no } = check(run, test.test, now);
      return { yes: no, no: yes };
    }
    case "after": {
      return check(run, test.test, walk(run, test.steps, now).next);
    }
    case "unknown": {
      return { yes: now, no: now };
    }
    default: {
      return checkBoth(run, test, now);
    }
  }
}

/** The right side starts from what the left side leaves when it does not decide the result. */
function checkBoth(
  run: Run,
  { kind, left, right }: Extract<LengthTest, { readonly kind: "and" | "or" }>,
  now: Limits,
): Outcome {
  const first = check(run, left, now);
  if (kind === "and") {
    const second = check(run, right, first.yes);
    return { yes: second.yes, no: join(first.no, second.no) };
  }
  const second = check(run, right, first.no);
  return { yes: join(first.yes, second.yes), no: second.no };
}

/* ---- Helpers ---- */

function walkCall(run: Run, step: CallStep, now: Limits): Limits | undefined {
  const { solver, env } = run;
  const args = argumentsOf(step, env);
  if (solver.recursive.has(step.helper)) {
    return walkCycle(run, step.helper, args, now);
  }
  const exits = walk({ ...run, env: args }, solver.program.helpers[step.helper] ?? [], now);
  return join(exits.next, exits.return);
}

function withoutLimit(limits: Limits, arrays: Cycle["grown"]): Limits {
  return limits.map((limit, array) => (arrays.has(array) ? Infinity : limit));
}

function startCycle({ program }: Solver, helper: number, env: Env, now: Limits): Cycle {
  const reached = reachedSteps(program, [{ kind: "call", helper, args: env }]);
  const grown = new Set(
    reached.flatMap(({ step, env: inner }) =>
      step.kind === "resize" && canGrow({ step, env: inner }) ? [arrayAt(step.to, inner)] : [],
    ),
  );
  return { base: withoutLimit(now, grown), grown, seen: new Set() };
}

/**
 * Walks each function of a cycle once for the same arrays, from the highest limits it can meet. None
 * of them can `await`, so no other handler runs in between.
 */
function walkCycle(run: Run, helper: number, env: Env, now: Limits): Limits {
  const { solver } = run;
  const cycle = run.cycle ?? startCycle(solver, helper, env, now);
  const key = callKey(helper, env);
  if (!cycle.seen.has(key)) {
    cycle.seen.add(key);
    walk({ ...run, env, cycle }, solver.program.helpers[helper] ?? [], cycle.base);
  }
  return withoutLimit(now, cycle.grown);
}

/* ---- Loops ---- */

function isLoop(step: LengthStep): step is LoopStep {
  return step.kind === "count" || step.kind === "each" || step.kind === "while";
}

/** Raises the limits until `round` stays within them. */
function settle(solver: Solver, start: Limits, round: Round): Limits {
  const rises = start.map(() => 0);
  let now = start;
  let next = join(now, round(now)) ?? now;
  while (!isWithin(next, now)) {
    now = raise(solver, rises, now, next);
    next = join(now, round(now)) ?? now;
  }
  return now;
}

/** The next length that the program compares with. */
function markAfter({ marks }: Solver, array: number, limit: number): number {
  return marks[array]?.find((mark) => mark > limit) ?? Infinity;
}

/** Whether a limit rises by itself, instead of following others that rise. */
function feedsItself({ origins }: Solver, array: number, now: Limits, next: Limits): boolean {
  const sources = [...(origins[array] ?? [])];
  return (
    sources.includes(array) &&
    !sources.some(
      (other) => origins[other]?.has(array) === false && (next[other] ?? 0) > (now[other] ?? 0),
    )
  );
}

/** A limit that follows others stops when they do; one that feeds itself has to jump. */
function raise(solver: Solver, rises: number[], now: Limits, next: Limits): Limits {
  return next.map((limit, array) => {
    const before = now[array] ?? 0;
    if (limit <= before || !feedsItself(solver, array, now, next)) {
      return limit;
    }
    const mark = markAfter(solver, array, before);
    const count = (rises[array] ?? 0) + 1;
    const isAtMark = limit >= mark || count > FREE_RISES;
    rises[array] = isAtMark ? 0 : count;
    return isAtMark ? Math.max(limit, mark) : limit;
  });
}

/** Follows a loop round by round, or until nothing changes. */
function repeat(solver: Solver, rounds: number, start: Limits, round: Round): Limits | undefined {
  let now = start;
  for (let left = rounds; left > 0; left -= 1) {
    if (rounds === Infinity || solver.rounds === 0) {
      return settle(solver, now, round);
    }
    solver.rounds -= 1;
    const next = round(now);
    if (next === undefined || (isWithin(next, now) && isWithin(now, next))) {
      return next;
    }
    now = next;
  }
  return now;
}

interface RoundStep {
  readonly body: LengthSteps;
  readonly isCallback: boolean;
  readonly labels?: readonly string[] | undefined;
}

/** Runs a loop body once. Its `continue`, and `return` in a callback, only end this round. */
function walkRound(
  run: Run,
  { body, isCallback, labels }: RoundStep,
  start: Limits | undefined,
  early: EarlyExits,
): Limits | undefined {
  const exits = walk(run, body, start);
  const [ownBreak, outerBreaks] = takeLabels(exits.breaks, labels);
  const [ownContinue, outerContinues] = takeLabels(exits.continues, labels);
  const end = join(join(exits.next, exits.continue), ownContinue);
  early.break = join(join(early.break, exits.break), ownBreak);
  early.breaks = joinLabeled(early.breaks, outerBreaks);
  early.continues = joinLabeled(early.continues, outerContinues);
  if (isCallback) {
    return join(end, exits.return);
  }
  early.return = join(early.return, exits.return);
  return end;
}

function walkLoop(run: Run, step: LoopStep, now: Limits): Exits {
  const early: EarlyExits = {};
  const next = walkRounds(run, step, now, early);
  return {
    next: join(next, early.break),
    return: early.return,
    breaks: early.breaks,
    continues: early.continues,
  };
}

function walkRounds(run: Run, step: LoopStep, now: Limits, early: EarlyExits): Limits | undefined {
  if (step.kind === "count") {
    return walkCount(run, step, now, early);
  }
  return step.kind === "each" ? walkEach(run, step, now, early) : walkWhile(run, step, now, early);
}

function walkCount(run: Run, step: CountStep, now: Limits, early: EarlyExits): Limits | undefined {
  const loop = { body: step.body, isCallback: false, labels: step.labels };
  return repeat(run.solver, step.rounds, now, (start) => walkRound(run, loop, start, early));
}

/** The loop can end after any round, because the array can be shorter than its limit. */
function walkEach(run: Run, step: EachStep, now: Limits, early: EarlyExits): Limits | undefined {
  const { solver, env } = run;
  const over = arrayAt(step.over, env);
  const canChange = over === undefined || pausesIn(solver, step.body) > 0;
  const rounds = canChange ? Infinity : (now[over] ?? 0);
  return repeat(solver, rounds, now, (start) => join(start, walkRound(run, step, start, early)));
}

function walkWhile(run: Run, step: WhileStep, now: Limits, early: EarlyExits): Limits | undefined {
  const loop = { body: step.body, isCallback: false, labels: step.labels };
  const round = (start: Limits | undefined): Limits | undefined =>
    walk(run, step.next, walkRound(run, loop, start, early)).next;
  const start = step.startsWithBody ? round(now) : now;
  const settled =
    start && settle(run.solver, start, (limits) => round(check(run, step.test, limits).yes));
  return check(run, step.test, settled).no;
}

/* ---- Pauses ---- */

/** Times that the steps can `await` on their longest path; `Infinity` in a loop without a count. */
function pausesIn(solver: Solver, steps: LengthSteps): number {
  const known = solver.pauses.get(steps);
  if (known !== undefined) {
    return known;
  }
  solver.pauses.set(steps, 0);
  const count = sumOf(steps.map((step) => pausesOf(solver, step)));
  solver.pauses.set(steps, count);
  return count;
}

function pausesOf(solver: Solver, step: LengthStep): number {
  const inner = innerSteps(step).map((steps) => pausesIn(solver, steps));
  const tested = sumOf(testedSteps(step).map((steps) => pausesIn(solver, steps)));
  switch (step.kind) {
    case "pause": {
      return 1;
    }
    case "call": {
      return pausesIn(solver, solver.program.helpers[step.helper] ?? []);
    }
    case "branch": {
      return tested + Math.max(...inner);
    }
    default: {
      return repeated(tested + sumOf(inner), step);
    }
  }
}

function repeated(pauses: number, step: LengthStep): number {
  const rounds = step.kind === "count" ? step.rounds : Infinity;
  if (pauses === 0 || rounds === 0) {
    return 0;
  }
  return isLoop(step) ? pauses * rounds : pauses;
}

/* ---- Handlers ---- */

interface Worker {
  readonly run: Run;
  readonly body: LengthSteps;
  readonly isRepeated: boolean;
  /** Steps between its pauses, which are as many as it can hand out new limits. */
  readonly steps: number;
  /** Where it starts, for the arrays that only it changes. */
  start: Limits;
}

/** The arrays that the handler at `index` need not share with the others. */
function aloneIn(
  { locals }: LengthProgram,
  changed: readonly ReadonlySet<number | undefined>[],
  index: number,
): ReadonlySet<number | undefined> {
  const own = [...(changed[index] ?? [])].filter((array) =>
    changed.every((arrays, other) => other === index || !arrays.has(array)),
  );
  return new Set([...own, ...locals]);
}

function workersOf(solver: Solver, booted: Limits): readonly Worker[] {
  const { program } = solver;
  const changed = program.handlers.map(({ body }) => changedArrays(program, body));
  return program.handlers.map(({ body, isRepeated }, index) => ({
    run: { solver, env: [], alone: aloneIn(program, changed, index) },
    body,
    isRepeated,
    steps: isRepeated ? Infinity : pausesIn(solver, body) + 1,
    start: booted,
  }));
}

/** Runs a handler from the shared limits, except for the arrays that only it changes. */
function runOnce({ run, body }: Worker, own: Limits): Limits | undefined {
  const { solver, alone } = run;
  const start = solver.shared.map((limit, array) => (alone.has(array) ? (own[array] ?? 0) : limit));
  const exits = walk(run, body, start);
  return join(exits.next, exits.return);
}

/** Runs each handler from the same limits. Returns the highest ones that they leave. */
function pass(solver: Solver, workers: readonly Worker[], limits: Limits): Limits {
  solver.shared = limits;
  solver.given = limits;
  for (const worker of workers) {
    const { alone } = worker.run;
    if (worker.isRepeated) {
      worker.start = settle(solver, worker.start, (own) =>
        runOnce(worker, own)?.map((limit, array) => (alone.has(array) ? limit : 0)),
      );
    }
    const end = runOnce(worker, worker.start);
    solver.given = join(solver.given, end) ?? limits;
  }
  return solver.given;
}

/** Handlers that wait a known number of times take turns; the others run until nothing rises. */
function runHandlers(solver: Solver, booted: Limits): void {
  const workers = workersOf(solver, booted);
  const open = workers.filter(({ steps }) => steps === Infinity);
  const counted = workers.filter(({ steps }) => steps !== Infinity);
  const steps = sumOf(counted.map((worker) => worker.steps));
  const settleAll = (limits: Limits): Limits =>
    settle(solver, limits, (now) => pass(solver, open, now));
  repeat(solver, steps, settleAll(booted), (limits) => settleAll(pass(solver, counted, limits)));
}

/* ---- The whole program ---- */

interface Comparison {
  readonly array: number | undefined;
  readonly limit: number;
}

function comparisonsAt({ step, env }: Reached): readonly Comparison[] {
  if (step.kind === "resize") {
    const { to, atMost = Infinity } = step;
    return Number.isFinite(atMost) ? [{ array: arrayAt(to, env), limit: atMost }] : [];
  }
  return testsOf(step).flatMap((test) =>
    test.kind === "length" ? [{ array: arrayAt(test.array, env), limit: test.limit }] : [],
  );
}

function marksOf(program: LengthProgram, origins: Solver["origins"]): Solver["marks"] {
  const bodies = [program.boot, ...program.handlers.map(({ body }) => body)];
  const comparisons = bodies.flatMap((body) => reachedSteps(program, body)).flatMap(comparisonsAt);
  return origins.map((sources, index) => {
    const own = comparisons.filter(({ array = -1 }) => array === index || sources.has(array));
    return [...new Set(own.flatMap(({ limit }) => [limit - 1, limit]))].toSorted((a, b) => a - b);
  });
}

function calledBy({ helpers }: LengthProgram, helper: number): readonly number[] {
  return ownSteps(helpers[helper] ?? []).flatMap((step) =>
    step.kind === "call" ? [step.helper] : [],
  );
}

function isRecursive(program: LengthProgram, helper: number): boolean {
  const reached = new Set(calledBy(program, helper));
  for (const called of reached) {
    for (const next of calledBy(program, called)) {
      reached.add(next);
    }
  }
  return reached.has(helper);
}

function createSolver(program: LengthProgram): Solver {
  const origins = originsOf(program);
  return {
    program,
    origins,
    marks: marksOf(program, origins),
    recursive: new Set(
      [...program.helpers.keys()].filter((helper) => isRecursive(program, helper)),
    ),
    pauses: new Map(),
    peak: [...program.initial],
    problems: new Map(),
    shared: program.initial,
    given: program.initial,
    rounds: MAX_ROUNDS,
  };
}

/** The most elements that each array can ever have, unless the length of one changes under a loop. */
export function solveLengths(program: LengthProgram): LengthResult {
  const solver = createSolver(program);
  const conflicts = lengthConflicts(program);
  if (conflicts.length === 0) {
    solve(solver);
  }
  return { limits: solver.peak, problems: solver.problems, conflicts };
}

function solve(solver: Solver): void {
  const { boot, initial } = solver.program;
  const exits = walk({ solver, env: [], alone: new Set(initial.keys()) }, boot, initial);
  const booted = join(exits.next, exits.return);
  if (booted !== undefined) {
    runHandlers(solver, booted);
  }
}
