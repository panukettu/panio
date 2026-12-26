import type {
  ArrayTerm,
  CallStep,
  EachStep,
  LengthConflict,
  LengthProgram,
  LengthStep,
  LengthSteps,
  LengthTest,
  ResizeStep,
} from "../types.ts";

/** The arrays behind the parameters of a helper. */
export type Env = readonly (number | undefined)[];

/** A step, and the arrays behind the parameters that it names. */
export interface Reached<Step = LengthStep> {
  readonly step: Step;
  readonly env: Env;
}

export function arrayAt(term: ArrayTerm | undefined, env: Env): number | undefined {
  return typeof term === "object" ? env[term.param] : term;
}

export function argumentsOf({ args }: CallStep, env: Env): Env {
  return args.map((arg) => arrayAt(arg, env));
}

/** Whether nobody knows the length: `to` stands for all arrays that need no limit. */
export function isOpen({ initial }: LengthProgram, array: number): boolean {
  return initial[array] === Infinity;
}

export function callKey(helper: number, env: Env): string {
  return `${helper}:${env.join(",")}`;
}

export function sumOf(counts: readonly number[]): number {
  let sum = 0;
  for (const count of counts) {
    sum += count;
  }
  return sum;
}

/** Whether the step can leave its array longer than it was. */
export function canGrow({ step: { to, from, add }, env }: Reached<ResizeStep>): boolean {
  const target = arrayAt(to, env);
  return add > 0 || from.length > 1 || from.some((source) => arrayAt(source, env) !== target);
}

/* ---- Walking the tree ---- */

function partsOf(test: LengthTest): readonly LengthTest[] {
  switch (test.kind) {
    case "not":
    case "after": {
      return [test, ...partsOf(test.test)];
    }
    case "and":
    case "or": {
      return [test, ...partsOf(test.left), ...partsOf(test.right)];
    }
    default: {
      return [test];
    }
  }
}

export function testsOf(step: LengthStep): readonly LengthTest[] {
  return step.kind === "branch" || step.kind === "while" ? partsOf(step.test) : [];
}

export function innerSteps(step: LengthStep): readonly LengthSteps[] {
  switch (step.kind) {
    case "branch": {
      return [step.yes, step.no];
    }
    case "while": {
      return [step.body, step.next];
    }
    case "block":
    case "count":
    case "each": {
      return [step.body];
    }
    default: {
      return [];
    }
  }
}

/** What runs while the condition of the step is evaluated. */
export function testedSteps(step: LengthStep): readonly LengthSteps[] {
  return testsOf(step).flatMap((test) => (test.kind === "after" ? [test.steps] : []));
}

/** The steps with everything inside them, except for helpers. */
export function ownSteps(steps: LengthSteps): readonly LengthStep[] {
  return steps.flatMap((step) => [
    step,
    ...[...testedSteps(step), ...innerSteps(step)].flatMap(ownSteps),
  ]);
}

/** The steps with everything that they run, each helper once for the same arrays. */
export function reachedSteps(
  program: LengthProgram,
  steps: LengthSteps,
  env: Env = [],
  seen = new Set<string>(),
): readonly Reached[] {
  return ownSteps(steps).flatMap((step): readonly Reached[] => {
    if (step.kind !== "call") {
      return [{ step, env }];
    }
    const args = argumentsOf(step, env);
    const key = callKey(step.helper, args);
    if (seen.has(key)) {
      return [];
    }
    seen.add(key);
    return reachedSteps(program, program.helpers[step.helper] ?? [], args, seen);
  });
}

/** Every array whose length the steps can change, through helpers too. */
export function changedArrays(
  program: LengthProgram,
  steps: LengthSteps,
  env: Env = [],
): ReadonlySet<number | undefined> {
  const reached = reachedSteps(program, steps, env);
  return new Set(
    reached.flatMap(({ step, env: inner }) =>
      step.kind === "resize" ? [arrayAt(step.to, inner)] : [],
    ),
  );
}

/* ---- Arrays that depend on each other ---- */

type Flow = readonly [to: number, from: readonly number[]];

function flowsIn(program: LengthProgram, body: LengthSteps): readonly Flow[] {
  return reachedSteps(program, body).flatMap(({ step, env }): readonly Flow[] => {
    const to = step.kind === "resize" ? arrayAt(step.to, env) : undefined;
    if (step.kind !== "resize" || to === undefined || !canGrow({ step, env })) {
      return [];
    }
    const sources = step.from.map((source) => arrayAt(source, env));
    return [[to, sources.filter((source) => source !== undefined)]];
  });
}

/** The arrays whose lengths can end up in that of each array; itself too if it can keep growing. */
export function originsOf(program: LengthProgram): readonly ReadonlySet<number>[] {
  const origins = program.initial.map(() => new Set<number>());
  const bodies = [program.boot, ...program.handlers.map(({ body }) => body)];
  for (const [to, sources] of bodies.flatMap((body) => flowsIn(program, body))) {
    addAll(origins[to] ?? new Set(), sources);
  }
  for (const own of origins) {
    for (const source of own) {
      addAll(own, origins[source] ?? []);
    }
  }
  return origins;
}

export function addAll<T>(set: Set<T>, values: Iterable<T>): void {
  for (const value of values) {
    set.add(value);
  }
}

/* ---- Lengths that change under a loop ---- */

/** A loop over an array, with the arrays that each other handler changes. */
interface Iteration {
  readonly loop: EachStep;
  readonly env: Env;
  readonly over: number;
  readonly others: readonly ReadonlySet<number | undefined>[];
}

function iterationsIn(
  program: LengthProgram,
  body: LengthSteps,
  others: Iteration["others"],
): readonly Iteration[] {
  return reachedSteps(program, body).flatMap(({ step, env }) => {
    const over = step.kind === "each" ? arrayAt(step.over, env) : undefined;
    const isKnown = over !== undefined && !isOpen(program, over);
    return step.kind === "each" && isKnown ? [{ loop: step, env, over, others }] : [];
  });
}

/** The step in the body of the loop that changes the length of the array. */
function changeIn(
  program: LengthProgram,
  { loop, env, over }: Iteration,
): CallStep | ResizeStep | undefined {
  return ownSteps(loop.body)
    .filter((step) => step.kind === "call" || step.kind === "resize")
    .find((step) => changedArrays(program, [step], env).has(over));
}

function changesDuringPause(program: LengthProgram, iteration: Iteration): boolean {
  const { loop, env, over, others } = iteration;
  return (
    !program.locals.has(over) &&
    others.some((changed) => changed.has(over)) &&
    reachedSteps(program, loop.body, env).some(({ step }) => step.kind === "pause")
  );
}

function conflictOf(program: LengthProgram, iteration: Iteration): readonly LengthConflict[] {
  const { loop, over } = iteration;
  const change = changeIn(program, iteration);
  if (change !== undefined) {
    return [{ node: change.node, over, isOther: false }];
  }
  return changesDuringPause(program, iteration) ? [{ node: loop.node, over, isOther: true }] : [];
}

/**
 * Changes of the length of an array while a loop runs over it, in the body of the loop or in another
 * handler while the loop waits.
 */
export function lengthConflicts(program: LengthProgram): readonly LengthConflict[] {
  const changed = program.handlers.map(({ body }) => changedArrays(program, body));
  const iterations = [
    ...iterationsIn(program, program.boot, []),
    ...program.handlers.flatMap(({ body }, index) =>
      iterationsIn(
        program,
        body,
        changed.filter((_, other) => other !== index),
      ),
    ),
  ];
  return iterations.flatMap((iteration) => conflictOf(program, iteration));
}
