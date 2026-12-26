/**
 * Prototype of the length analysis in handoff-arrays.md §4, compared with brute-force execution of
 * random programs. `bun .agents/array-lengths-prototype.ts [seed] [programs]`
 */
type Op = "<" | "<=" | ">" | ">=" | "===" | "!==";
/** An array by index, or a parameter of the helper being walked. */
type A = number | { p: number };
type S =
  | { k: "push"; to: A; n: number; all?: A }
  | { k: "pop" | "clear"; to: A }
  | { k: "set"; to: A; from: A; n: number } // to = [...from, n items]
  | { k: "await" | "return" | "break" | "continue" }
  | { k: "if"; of: A; op: Op; c: number; a: S[]; b: S[] }
  | { k: "maybe"; a: S[]; b: S[] }
  | { k: "for"; n: number; body: S[] }
  | { k: "while"; of: A; op: Op; c: number; body: S[] }
  | { k: "loop"; body: S[] } // unknown condition
  | { k: "each"; of: A; body: S[] } // array callback
  | { k: "of"; of: A; body: S[] } // for...of
  | { k: "call"; f: number; args: A[] };
interface Handler { once: boolean; body: S[] }
interface Program { arrays: number; helpers: S[][]; boot: S[]; handlers: Handler[] }

const NOT: Record<Op, Op> = { "<": ">=", "<=": ">", ">": "<=", ">=": "<", "===": "!==", "!==": "===" };
const holds = (l: number, op: Op, c: number): boolean =>
  ({ "<": l < c, "<=": l <= c, ">": l > c, ">=": l >= c, "===": l === c, "!==": l !== c })[op];
const at = (x: A, env: readonly number[]): number => (typeof x === "number" ? x : env[x.p]!);
const nested = (s: S): S[][] => ("a" in s ? [s.a, s.b] : "body" in s ? [s.body] : []);

/** Every array whose length the statements can change, through helpers too. */
function changed(p: Program, ss: S[], env: readonly number[], out = new Set<number>()): Set<number> {
  for (const s of ss) {
    if ("to" in s) out.add(at(s.to, env));
    if (s.k === "call") changed(p, p.helpers[s.f]!, s.args.map((x) => at(x, env)), out);
    for (const inner of nested(s)) changed(p, inner, env, out);
  }
  return out;
}
/** Suspensions on the longest path; Infinity when one sits in a loop without a constant count. */
function pauses(p: Program, ss: S[]): number {
  let sum = 0;
  for (const s of ss) {
    if (s.k === "await") sum += 1;
    else if ("a" in s) sum += Math.max(pauses(p, s.a), pauses(p, s.b));
    else if (s.k === "for") sum += s.n === 0 ? 0 : s.n * pauses(p, s.body);
    else if (s.k === "call") sum += pauses(p, p.helpers[s.f]!);
    else if ("body" in s && pauses(p, s.body) > 0) return Infinity;
  }
  return sum;
}
/** Compile errors that the analysis relies on: no length change of an array while iterating it. */
function rejected(p: Program): boolean {
  const byHandler = p.handlers.map((h) => changed(p, h.body, []));
  const bad = (ss: S[], env: readonly number[], self: number): boolean => ss.some((s) => {
    if (s.k === "each" || s.k === "of") {
      const of = at(s.of, env);
      if (changed(p, s.body, env).has(of)) return true;
      if (pauses(p, s.body) > 0 && byHandler.some((set, i) => i !== self && set.has(of))) return true;
    }
    if (s.k === "call" && bad(p.helpers[s.f]!, s.args.map((x) => at(x, env)), self)) return true;
    return nested(s).some((inner) => bad(inner, env, self));
  });
  return bad(p.boot, [], -1) || p.handlers.some((h, i) => bad(h.body, [], i));
}

/* ---- Analysis ---- */
type M = number[]; // upper limit per array; undefined = unreachable
interface Exits { fall?: M; ret?: M; brk?: M; cont?: M }
const join = (a?: M, b?: M): M | undefined => (a && b ? a.map((x, i) => Math.max(x, b[i]!)) : (a ?? b));

function narrow(m: M | undefined, i: number, op: Op, c: number): M | undefined {
  if (!m) return undefined;
  const x = m[i]!;
  let y = x;
  if (op === "<") y = Math.min(x, c - 1);
  if (op === "<=") y = Math.min(x, c);
  if (op === ">") y = x > c ? x : -1;
  if (op === ">=") y = x >= c ? x : -1;
  if (op === "===") y = x >= c ? c : -1;
  if (op === "!==") y = x === c ? c - 1 : x;
  return y < 0 ? undefined : m.with(i, y);
}

export function infer(p: Program): M {
  const constants = Array.from({ length: p.arrays }, () => new Set<number>());
  const collect = (ss: S[], env: readonly number[]): void => ss.forEach((s) => {
    if ("c" in s) constants[at(s.of, env)]!.add(s.c);
    if (s.k === "call") collect(p.helpers[s.f]!, s.args.map((x) => at(x, env)));
    nested(s).forEach((inner) => collect(inner, env));
  });
  [p.boot, ...p.handlers.map((h) => h.body)].forEach((ss) => collect(ss, []));
  const marks = constants.map((set) => [...set].toSorted((a, b) => a - b));
  const peak: M = Array(p.arrays).fill(0);
  let shared: M = [...peak];
  let given: M = [...peak]; // highest limits handed to other handlers, at `await` and at the end

  /** Repeats `step` until nothing rises; jumps to the next compared constant after three rises. */
  function settle(start: M, step: (m: M) => M | undefined): M {
    let m = start;
    const rises = m.map(() => 0);
    for (;;) {
      const next = join(m, step(m))!;
      if (next.every((x, i) => x <= m[i]!)) return m;
      m = next.map((x, i) => {
        if (x <= m[i]!) return x;
        rises[i]! += 1;
        if (rises[i]! <= 3) return x;
        rises[i] = 0;
        return Math.max(x, marks[i]!.find((c) => c > m[i]!) ?? Infinity);
      });
    }
  }
  /** `alone`: arrays that only the walked handler changes; their limit survives `await`. */
  function walk(ss: S[], start: M | undefined, env: readonly number[], alone: ReadonlySet<number>): Exits {
    let m = start;
    let ret: M | undefined, brk: M | undefined, cont: M | undefined;
    const grow = (i: number, x: number): void => { m = m!.with(i, x); peak[i] = Math.max(peak[i]!, x); };
    const leave = (x: Exits): void => { ret = join(ret, x.ret); brk = join(brk, x.brk); cont = join(cont, x.cont); };
    for (const s of ss) {
      if (!m) break;
      const now: M = m;
      switch (s.k) {
        case "push": grow(at(s.to, env), now[at(s.to, env)]! + s.n + (s.all === undefined ? 0 : now[at(s.all, env)]!)); break;
        case "set": grow(at(s.to, env), now[at(s.from, env)]! + s.n); break;
        case "pop": m = now.with(at(s.to, env), Math.max(0, now[at(s.to, env)]! - 1)); break;
        case "clear": m = now.with(at(s.to, env), 0); break;
        case "await": given = join(given, now)!; m = now.map((x, i) => (alone.has(i) ? x : shared[i]!)); break;
        case "return": ret = join(ret, now); m = undefined; break;
        case "break": brk = join(brk, now); m = undefined; break;
        case "continue": cont = join(cont, now); m = undefined; break;
        case "if": case "maybe": {
          const [yes, no] = s.k === "if" ? [narrow(now, at(s.of, env), s.op, s.c), narrow(now, at(s.of, env), NOT[s.op], s.c)] : [now, now];
          const a = walk(s.a, yes, env, alone), b = walk(s.b, no, env, alone);
          leave(a); leave(b); m = join(a.fall, b.fall); break;
        }
        case "call": { const x = walk(p.helpers[s.f]!, now, s.args.map((y) => at(y, env)), alone); m = join(x.fall, x.ret); break; }
        case "for": {
          let out: M | undefined;
          for (let i = 0; i < s.n && m; i++) { const x = walk(s.body, m, env, alone); ret = join(ret, x.ret); out = join(out, x.brk); m = join(x.fall, x.cont); }
          m = join(m, out); break;
        }
        case "while": case "loop": case "each": case "of": {
          let out: M | undefined;
          const step = (e: M): M | undefined => {
            const x = walk(s.body, s.k === "while" ? narrow(e, at(s.of, env), s.op, s.c) : e, env, alone);
            if (s.k === "each") return join(join(x.fall, x.cont), x.ret);
            ret = join(ret, x.ret); out = join(out, x.brk); return join(x.fall, x.cont);
          };
          const most = s.k === "each" || (s.k === "of" && pauses(p, s.body) === 0) ? now[at(s.of, env)]! : Infinity;
          if (most < 1000) { let e: M = now; for (let i = 0; i < most; i++) { const next = join(e, step(e))!; if (next.every((x, j) => x <= e[j]!)) break; e = next; } m = e; }
          else m = settle(now, step);
          m = join(s.k === "while" ? narrow(m, at(s.of, env), NOT[s.op], s.c) : m, out); break;
        }
      }
    }
    return { fall: m, ret, brk, cont };
  }
  const first = walk(p.boot, [...peak], [], new Set(peak.keys()));
  const booted = join(first.fall, first.ret);
  if (!booted) return peak; // the module body never ends, so no handler runs
  const sets = p.handlers.map((h) => changed(p, h.body, []));
  const alone = sets.map((own, i) => new Set([...own].filter((a) => !sets.some((other, j) => j !== i && other.has(a)))));
  const steps = p.handlers.map((h) => (h.once ? pauses(p, h.body) + 1 : Infinity));
  const own = p.handlers.map(() => booted); // where a repeating handler starts, for arrays it changes alone
  /** Runs handlers from the shared limits and returns the limits they hand out. */
  function pass(which: (i: number) => boolean, limits: M): M {
    shared = limits; given = limits;
    p.handlers.forEach((h, i) => {
      if (!which(i)) return;
      const run = (e: M): M => { const x = walk(h.body, limits.map((s, a) => (alone[i]!.has(a) ? e[a]! : s)), [], alone[i]!); return join(x.fall, x.ret) ?? e; };
      if (!h.once) own[i] = settle(own[i]!, (e) => run(e).map((x, a) => (alone[i]!.has(a) ? x : 0)));
      const end = run(h.once ? booted : own[i]!); // raises `given` at every `await`
      given = join(given, end)!;
    });
    return given;
  }
  const repeats = (i: number): boolean => steps[i] === Infinity;
  let m = settle(booted, (x) => pass(repeats, x));
  for (let left = steps.reduce((n, x) => (x === Infinity ? n : n + x), 0); left > 0; left--) {
    const next = pass((i) => !repeats(i), m);
    if (next.every((x, i) => x <= m[i]!)) break;
    m = settle(next, (x) => pass(repeats, x));
  }
  return peak;
}

/* ---- Brute force: every interleaving at `await`, helpers inlined ---- */
type I =
  | { o: "push"; to: number; n: number; all: number } | { o: "set"; to: number; from: number; n: number }
  | { o: "pop" | "clear"; to: number } | { o: "await" | "end" } | { o: "jump" | "fork"; t: number }
  | { o: "test"; of: number; op: Op; c: number; t: number } | { o: "zero" | "inc"; r: number }
  | { o: "count"; r: number; n: number; t: number } | { o: "more"; r: number; of: number; t: number };

function compile(p: Program, ss: S[]): { code: I[]; regs: number } {
  const code: I[] = [];
  let regs = 0;
  interface Jumps { ret: number[]; brk: number[]; cont: number[] }
  const put = (i: I): number => code.push(i) - 1;
  const land = (jumps: number[], t = code.length): void => jumps.forEach((j) => { (code[j] as { t: number }).t = t; });
  const emit = (ss: S[], env: readonly number[], js: Jumps): void => ss.forEach((s) => {
    switch (s.k) {
      case "push": put({ o: "push", to: at(s.to, env), n: s.n, all: s.all === undefined ? -1 : at(s.all, env) }); break;
      case "set": put({ o: "set", to: at(s.to, env), from: at(s.from, env), n: s.n }); break;
      case "pop": case "clear": put({ o: s.k, to: at(s.to, env) }); break;
      case "await": put({ o: "await" }); break;
      case "return": js.ret.push(put({ o: "jump", t: -1 })); break;
      case "break": js.brk.push(put({ o: "jump", t: -1 })); break;
      case "continue": js.cont.push(put({ o: "jump", t: -1 })); break;
      case "if": case "maybe": {
        const no = put(s.k === "if" ? { o: "test", of: at(s.of, env), op: s.op, c: s.c, t: -1 } : { o: "fork", t: -1 });
        emit(s.a, env, js); const end = put({ o: "jump", t: -1 }); land([no]); emit(s.b, env, js); land([end]); break;
      }
      case "call": { const inner: Jumps = { ret: [], brk: [], cont: [] }; emit(p.helpers[s.f]!, s.args.map((x) => at(x, env)), inner); land(inner.ret); break; }
      default: {
        const r = regs++; put({ o: "zero", r }); const top = code.length;
        const out = put(s.k === "for" ? { o: "count", r, n: s.n, t: -1 } : s.k === "while" ? { o: "test", of: at(s.of, env), op: s.op, c: s.c, t: -1 } : s.k === "loop" ? { o: "fork", t: -1 } : { o: "more", r, of: at(s.of, env), t: -1 });
        const inner: Jumps = { ret: s.k === "each" ? [] : js.ret, brk: [], cont: [] };
        emit(s.body, env, inner); land(inner.cont); if (s.k === "each") land(inner.ret);
        if (s.k !== "while" && s.k !== "loop") put({ o: "inc", r });
        put({ o: "jump", t: top }); land([out, ...inner.brk]);
      }
    }
  });
  const top: Jumps = { ret: [], brk: [], cont: [] };
  emit(ss, [], top); land(top.ret); put({ o: "end" });
  return { code, regs };
}

/** Searches for lengths above `limits`. `done`: every state was seen, so `peak` is exact. */
function explore(p: Program, limits: M, budget: number): { peak: M; done: boolean } {
  const units = [p.boot, ...p.handlers.map((h) => h.body)].map((ss) => compile(p, ss));
  const once = [true, ...p.handlers.map((h) => h.once)];
  const N = p.arrays;
  const bases: number[] = []; let size = N + 1;
  for (const u of units) { bases.push(size); size += 1 + u.regs; }
  const peak: M = Array(N).fill(0);
  const seen = new Set<string>(); const todo: number[][] = [];
  let done = true;
  const add = (s: number[]): void => {
    for (let i = 0; i < N; i++) peak[i] = Math.max(peak[i]!, s[i]!);
    if (s.slice(0, N).some((x, i) => x > (limits[i] === Infinity ? 12 : limits[i]!))) { done = false; return; }
    const key = s.join(); if (seen.has(key)) return;
    if (seen.size >= budget) { done = false; return; }
    seen.add(key); todo.push(s);
  };
  add(Array(size).fill(0)); // the module body is unit 0 and active first
  for (let head = 0; head < todo.length; head++) {
    const s = todo[head]!; const act = s[N]!;
    const but = (...set: [number, number][]): void => { const n = [...s]; for (const [i, v] of set) n[i] = v; add(n); };
    if (act < 0) { for (let u = 1; u < units.length; u++) if (s[bases[u]!]! >= 0) but([N, u]); continue; }
    const pc = bases[act]!; const reg = (r: number): number => pc + 1 + r;
    const i = units[act]!.code[s[pc]!]!; const next: [number, number] = [pc, s[pc]! + 1];
    switch (i.o) {
      case "push": but([i.to, s[i.to]! + i.n + (i.all < 0 ? 0 : s[i.all]!)], next); break;
      case "set": but([i.to, s[i.from]! + i.n], next); break;
      case "pop": but([i.to, Math.max(0, s[i.to]! - 1)], next); break;
      case "clear": but([i.to, 0], next); break;
      case "await": but([N, act === 0 ? 0 : -1], next); break;
      case "end": but([N, -1], [pc, once[act] ? -1 : 0], ...Array.from({ length: units[act]!.regs }, (_, r): [number, number] => [reg(r), 0])); break;
      case "jump": but([pc, i.t]); break;
      case "fork": but(next); but([pc, i.t]); break;
      case "test": but(holds(s[i.of]!, i.op, i.c) ? next : [pc, i.t]); break;
      case "zero": but([reg(i.r), 0], next); break;
      case "inc": but([reg(i.r), s[reg(i.r)]! + 1], next); break;
      case "count": but(s[reg(i.r)]! < i.n ? next : [pc, i.t]); break;
      case "more": but(s[reg(i.r)]! < s[i.of]! ? next : [pc, i.t]); break;
    }
  }
  return { peak, done };
}

/* ---- Random programs ---- */
let seed = Number(process.argv[2] ?? 1);
const rnd = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
const pick = <T>(xs: readonly T[]): T => xs[rnd(xs.length)]!;
const OPS: Op[] = ["<", "<", "<=", ">", ">=", "===", "!=="];
interface Shape { names: A[]; loop: boolean; callback: boolean; pause: boolean; helpers: number }
const block = (d: number, h: Shape): S[] => Array.from({ length: 1 + rnd(3) }, () => statement(d, h));
function statement(d: number, h: Shape): S {
  const x = pick(h.names), y = pick(h.names), r = rnd(d > 0 ? 22 : 10);
  if (r < 4) return { k: "push", to: x, n: 1 + rnd(2) };
  if (r === 4) return { k: "push", to: x, n: rnd(2), all: y };
  if (r === 5) return { k: "set", to: x, from: y, n: rnd(2) };
  if (r === 6) return { k: rnd(3) ? "pop" : "clear", to: x };
  if (r === 7) return h.pause ? { k: "await" } : { k: "pop", to: x };
  if (r === 8 && h.helpers > 0) return { k: "call", f: rnd(h.helpers), args: [x, y] };
  if (r === 9 && rnd(2)) return { k: h.loop ? pick(["break", "continue", "return"] as const) : "return" };
  if (r < 10) return { k: "clear", to: x };
  if (r < 15) return { k: "if", of: x, op: pick(OPS), c: rnd(6) - 1 + rnd(2), a: block(d - 1, h), b: rnd(2) ? block(d - 1, h) : [] };
  if (r === 15) return { k: "maybe", a: block(d - 1, h), b: [] };
  const inner = { ...h, loop: true };
  if (r === 16) return { k: "for", n: rnd(4), body: block(d - 1, inner) };
  if (r === 17) return { k: "while", of: x, op: pick(OPS), c: rnd(5), body: block(d - 1, inner) };
  if (r === 18) return { k: "loop", body: block(d - 1, inner) };
  if (r === 19) return { k: "of", of: x, body: block(d - 1, inner) };
  return { k: "each", of: x, body: block(d - 1, { ...h, loop: false, callback: true, pause: false, helpers: 0 }) };
}
function program(): Program {
  const arrays = 1 + rnd(3), names = [...Array(arrays).keys()];
  const params: A[] = [{ p: 0 }, { p: 1 }, ...names];
  const base = { loop: false, callback: false, helpers: 0 };
  const helpers = Array.from({ length: rnd(3) }, () => block(1, { ...base, names: params, pause: rnd(2) === 0 }));
  const sync = helpers.every((h) => pauses({ arrays, helpers, boot: [], handlers: [] }, h) === 0);
  return {
    arrays, helpers, boot: rnd(2) ? [] : block(1, { ...base, names, pause: false, helpers: sync ? helpers.length : 0 }),
    handlers: Array.from({ length: 1 + rnd(3) }, () => ({ once: rnd(3) === 0, body: block(2, { ...base, names, pause: true, helpers: helpers.length }) })),
  };
}

/* ---- Programs from the plan and the reviews ---- */
const push = (n = 1, to: A = 0): S => ({ k: "push", to, n });
const less = (c: number, a: S[], of: A = 0): S => ({ k: "if", of, op: "<", c, a, b: [] });
const pause: S = { k: "await" };
const trim: S = { k: "if", of: 0, op: ">", c: 32, a: [{ k: "pop", to: 0 }], b: [] };
const task = (...body: S[]): Handler => ({ once: true, body });
const every = (...body: S[]): Handler => ({ once: false, body });
const app = (arrays: number, handlers: Handler[], helpers: S[][] = [], boot: S[] = []): Program => ({ arrays, helpers, boot, handlers });
const grow: S = { k: "loop", body: [pause, push()] };
const NAMED: Record<string, Program> = {
  "push, then trim to 32": app(1, [every(push(), trim)]),
  "two pushes behind length < 32": app(1, [every(less(32, [push(), push()]))]),
  "task: push, await, push": app(1, [task(push(), pause, push())]),
  "one handler: length < 4, await, push": app(1, [every(less(4, [pause, push()]))]),
  "two handlers: length < 4, await, push": app(1, [every(less(4, [pause, push()])), every(less(4, [pause, push()]))]),
  "setup task pushes 3, handler pushes behind length < 10": app(1, [task(push(3)), every(less(10, [push()]))]),
  "trimmed push, second handler only pushes": app(1, [every(push(), trim), every(push())]),
  "push in one handler, trim in another": app(1, [every(push()), every(trim)]),
  "helper(z, z) pushes to both parameters": app(1, [task({ k: "call", f: 0, args: [0, 0] })], [[push(1, { p: 0 }), push(1, { p: 1 })]]),
  "forEach over 3 elements pushes": app(2, [task({ k: "each", of: 0, body: [push(1, 1)] })], [], [push(3)]),
  "copy of an array that another handler grows, after await": app(2, [every({ k: "if", of: 0, op: "===", c: 0, a: [pause, { k: "set", to: 1, from: 0, n: 0 }], b: [] }), every(less(5, [push()]))]),
  "a = [...b, 1] and b = [...a, 1] in two handlers": app(2, [every({ k: "set", to: 0, from: 1, n: 1 }), every({ k: "set", to: 1, from: 0, n: 1 })]),
  "awaited helper pauses 5 times, second task pushes": app(1, [task({ k: "call", f: 0, args: [0] }), task(push(2))], [[{ k: "for", n: 5, body: [pause, push()] }]]),
  "awaited helper with an open loop, second task pushes": app(1, [task({ k: "call", f: 0, args: [0] }), task(push())], [[grow]]),
  "loop that never runs around an await, then push 3": app(1, [task({ k: "for", n: 0, body: [grow] }, push(3)), every({ k: "clear", to: 0 })]),
};
for (const [name, p] of Object.entries(NAMED)) {
  const limits = infer(p), found = explore(p, limits, 20_000);
  const text = (m: M): string => m.map((x) => (x === Infinity ? "unlimited" : x)).join(", ");
  console.log(`${name.padEnd(58)} ${text(limits).padEnd(22)} ${found.done ? `reached ${text(found.peak)}` : "search cut off"}`);
}

const total = Number(process.argv[3] ?? 20_000);
const count = { programs: 0, tooSmall: 0, compared: 0, exact: 0, tooLarge: 0, wronglyUnlimited: 0 };
while (count.programs < total) {
  const p = program();
  if (rejected(p)) continue;
  count.programs += 1;
  const got = infer(p), { peak, done } = explore(p, got, 4000);
  if (peak.some((x, i) => x > got[i]!)) { count.tooSmall += 1; if (count.tooSmall <= 2) console.log("TOO SMALL", got, peak, JSON.stringify(p)); }
  if (!done) continue;
  count.compared += p.arrays;
  got.forEach((x, i) => { count[x === peak[i] ? "exact" : x === Infinity ? "wronglyUnlimited" : "tooLarge"] += 1; });
}
console.log(count);
