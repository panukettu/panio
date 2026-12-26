/** Compares random programs over arrays. `bun .agents/array-fuzz.ts <seed> [programs] [heap|rich]`; rejected statements are dropped. `rich` adds arrays of arrays, objects that hold arrays, unions and built strings. */
import { compare } from "./compare-with-bun.ts";
let seed = Number(process.argv[2]); const programs = Number(process.argv[3] ?? 6); const isRich = process.argv[4] === "rich"; const hasHeap = isRich || process.argv[4] === "heap";
const r = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
const pick = <T>(xs: readonly T[]): T => xs[r(xs.length)]!;
const TOP = `interface P { x: i32; y: i32 }
type M = "a" | "b" | "c";
const T8: readonly u8[] = [3, 1, 4, 1, 5]; const TF: readonly f32[] = [0.5, 1.25, -2]; const TS: readonly string[] = ["p", "q", "r"];
const TP: readonly P[] = [{ x: 1, y: 2 }, { x: 3, y: 4 }]; const TM: readonly M[] = ["a", "c"]; const B32 = [1, 4_000_000_000, 7];
const G = [5, 6, 7, 8]; const GS: string[] = ["m", "n"]; const GP: P[] = [{ x: 9, y: 8 }, { x: 7, y: 6 }, { x: 5, y: 4 }]; const GB = [true, false, true]; const GF: f32[] = [1.5, 2.5];
const ORIGIN = { x: 0, y: 1 };
function say(v: i32): i32 { log(\`<\${v}>\`); return v; }
function maybe(v: i32): i32 | undefined { return v > 2 ? v * 2 : undefined; }
function mk(v: i32): P { log(\`{\${v}}\`); return { x: v, y: v + 1 }; }
function wrap(v: i32, n: i32): i32 { return ((v % n) + n) % n; }
const N = [1, 2, 3]; const NEG = [-1, 4_000_000_000]; const PAIR: [number, number] = [2, -3]; const TUP = [4, 0, 2] as const;
function add(a: number, b: number): number { return a + b; }
function isOdd(v: number): boolean { return v % 2 === 1; }
function tell(v: number, at: number): void { log(\`\${at}:\${v} \`); }
function sum(xs: readonly number[]): number { let s = 0; for (const x of xs) s += x; return s; }
function total(xs: number[]): number { return xs.reduce((s, x) => s + x, 0); }
function top(xs: readonly number[]): number { let m = -Infinity; for (let i = 0; i < xs.length; i++) m = Math.max(m, xs[i]!); return m; }
function low(xs: readonly number[]) { return xs.reduce((m, x) => (x < m ? x : m), 100); }
function over(xs: readonly number[], n: number): number | undefined { return xs.find((x) => x > n); }
function near(xs: readonly number[], n: number): i32 { for (const x of xs) { if (xs.some((y) => y === x + n)) return xs.findIndex((y) => { if (y !== x) return false; return true; }); } return -1; }
function put(xs: number[], at: i32, v: number): void { xs[((at % xs.length) + xs.length) % xs.length] = v; }
function shift(xs: number[], v: number): number { const { length } = xs; for (let i = length - 1; i > 0; i--) xs[i] = xs[i - 1] ?? 0; put(xs, 0, v); return length; }
function deep(xs: number[], at: i32): i32 { if (at <= 0) { return 0; } put(xs, at, at); return deep(xs, at - 1); }
function swap(ps: P[], at: i32): void { const p = ps[0]!; ps[0] = { ...ps.at(at) ?? ORIGIN, y: p.x % 100 }; }
function has(ss: readonly string[], s: string): boolean { return ss.includes(s); }
async function slow(xs: readonly number[], n: i32): Promise<number> { let s = 0; for (const x of xs) { await sleep(ms(4)); s += x * n; } return s + xs.length; }
async function fill(xs: number[], v: number): Promise<number> { for (let i = 0; i < xs.length; i++) { await sleep(ms(4)); xs[i] = v + i; } return total(xs); }
const Q: i32[] = []; const QS: string[] = ["k"]; const QP: P[] = [];
function keep(xs: number[], v: number, w: number): number { const alias = xs; const n = alias.push(v, w); while (xs.length > 4) alias.shift(); return n * 100 + xs.length; }
function tail(xs: number[]): number | undefined { return xs.pop(); }
function empty(xs: number[]): i32 { const { length } = xs; xs.length = 0; return length + xs.length; }
function digits(n: i32): number { const xs = [n]; if (n < 0) return -1; while (xs[0]! > 2 && xs.length < 6) { xs.push(xs[0]! % 3); xs[0] = Math.floor(xs[0]! / 3); } let s = 0; while (xs.length > 0) s = s * 10 + (xs.pop() ?? 0); return s; }
async function later(xs: number[], v: number): Promise<number> { const own: number[] = []; for (let i = 0; i < 3; i++) { own.push(v + i, xs.shift() ?? 0); await sleep(ms(4)); } own.shift(); const sum = total(own); return sum + xs.push(v); }
function evens(xs: readonly number[]) { return xs.filter((x) => x % 2 === 0); }
function upTo(n: i32, by = 1): number[] { const xs: number[] = []; for (let i = 0; i < n && xs.length < 4; i++) xs.push(i * by); return xs; }
function ends(xs: readonly number[], v: number): number[] { if (xs.length < 2) return [v]; return [xs[0]!, v, ...xs.slice(-1)]; }
function self(xs: number[]): number[] { log("="); return xs; }
function hot(): number[] { const xs = program.state.sr.filter((x) => x > 1); return xs; }
const pairs = (xs: readonly number[]) => xs.slice(0, 2).map((x) => ({ x: Math.round(x) % 100, y: 1 }));
function both(a: readonly number[], b: readonly number[]): string { return a.length > b.length ? "more" : "less"; }
async function lazy(n: i32): Promise<number[]> { await sleep(ms(4)); return upTo(n, 3); }
function lazier(n: i32): Promise<number[]> { return lazy(n + 1); }
function reset(v: number): void { program.state.sr = [...program.state.sr.slice(-3), v]; }
function bump(v: i32): i32 { reset(v); return v + 1; }
function near2(xs: readonly number[], v: i32): number { const a = xs[0] ?? 0; if (v > 3) return a; return a + bump(v); }
function late(xs: readonly number[], v: i32): number { const b = bump(v); return b + xs.length; }
const again = (x: number) => { if (x > 40) reset(1); };
function show(xs: readonly number[]): void { for (const x of xs) log(\`\${x},\`); log(\`#\${xs.length} \`); }`;
/* Arrays that grow. The module body can leave them empty, so only their checked elements are used. */
const GROW = ["Q", "LQ", "program.state.sq", "sq"];
/* Arrays by what they hold: small integers that may be written, small integers, any numbers. */
const SMALL = ["G", "L", "M", "program.state.sa", "sa"]; const INTS = [...SMALL, "T8", "TUP", "program.state.sb", "PAIR"]; const ANY = [...INTS, "TF", "GF", "B32", "N", "NEG", "LF"];
const ints = () => (r(6) === 0 ? `[${int(0)}, ${int(0)}]` : pick(r(4) === 0 ? GROW : INTS)); const any = () => (r(5) === 0 ? pick(GROW) : r(8) === 0 ? pick(["[1, 0.5]", "[4_000_000_000, -1]", "[i, 7]"]) : pick(ANY));
const small = () => `wrap(${int()}, 50)`;
let depth = 0;
const nested = <T>(make: () => T, plain: T): T => { if (depth > 1) return plain; depth++; const made = make(); depth--; return made; };
const test = (e: string): string => nested(() => pick([
  () => `${e} > ${r(6)}`, () => `${e} === ${r(6)}`, () => `${e} % 2 === 0`, () => `${e} !== ${int(0)}`, () => `{ if (${e} > ${r(5)}) { return ${r(2) === 0}; } return ${e} < k; }`, () => `{ log("~"); return ${e} >= ${r(7)}; }`,
  () => `${ints()}.some((q) => q === ${e})`, () => `{ for (const z of T8) { if (z === ${e}) { return true; } } return false; }`, () => `{ switch (${e}) { case ${r(4)}: return true; case 5: break; default: return ${e} > 3; } return false; }`,
])(), `${e} > 1`);
const params = () => { const e = pick(["x", "e", "i", "k0"]); return r(3) === 0 ? { e, list: `(${e}, at)`, body: r(2) === 0 ? `${e} > at` : `at === ${r(4)}` } : { e, list: `(${e})`, body: undefined }; };
const tester = () => { if (r(7) === 0) return "isOdd"; const { e, list, body } = params(); return `${list} => ${body ?? test(e)}`; };
const folder = () => pick(["add", "(a, x) => a + x", "(a, x, at) => a + x * at", "(a, x) => { if (x > 3) return a; return a + x; }", "(a, x) => Math.max(a, x)", "(a, x) => (x < a ? x : a)", "(a) => a + 1", "(a, x) => { log(\"^\"); return a + x + k; }"]);
const found = (): string => pick([() => `${ints()}.at(${idx()})`, () => `${ints()}.at(-${1 + r(4)})`, () => `${ints()}.find(${tester()})`, () => `over(${ints()}, ${int(0)})`])();
const NUMBERS = [() => `${ints()}.findIndex(${tester()})`, () => `${ints()}.indexOf(${int(0)}${r(3) === 0 ? `, ${int(0)}` : ""})`, () => `${ints()}.reduce(${folder()}, ${int(0)})`, () => `sum(${ints()})`, () => `total(${pick(SMALL)})`, () => `top(${ints()})`, () => `low(${ints()})`, () => `near(${ints()}, ${r(3)})`, () => `${pick(INTS)}.length`, () => `${found()} ?? ${int(0)}`, () => `${found()} ?? ${found()} ?? ${int(0)}`];
const TESTS = [() => `${ints()}.some(${tester()})`, () => `${ints()}.every(${tester()})`, () => `${ints()}.includes(${int(0)}${r(3) === 0 ? `, ${int(0)}` : ""})`, () => `has(${pick(["TS", "GS"])}, TS[${idx()}] ?? "m")`, () => `GP.some(({ x, y }) => x > y + ${r(4)})`, () => `${found()} === ${int(0)}`, () => `TM.includes("${pick(["a", "b", "c"])}")`];
const NUM = [["T8", 5], ["G", 4], ["L", 3], ["LF0", 0]] as const;
const int = (d = 1): string => pick([() => String(r(7) - 1), () => "i", () => "k", () => "program.state.n", () => `(${int(0)} + ${1 + r(3)})`, () => (d > 0 ? `(${num(0)})` : "i"), () => (r(4) === 0 ? `say(${r(5)})` : "k")])();
const idx = () => pick([() => "i", () => "k", () => "program.state.n", () => `i + ${r(4)}`, () => `k - ${r(4)}`, () => (r(3) === 0 ? `say(${r(6)})` : "i")])();
const num = (d = 1): string => pick([() => `T8[${idx()}] ?? ${int(0)}`, () => `G[${idx()}] ?? ${int(0)}`, () => `L[${idx()}] ?? ${int(0)}`, () => `GP[${idx()}]?.x ?? ${int(0)}`, () => `TP[${idx()}]?.y ?? T8[${idx()}] ?? ${int(0)}`, () => `maybe(${int(0)}) ?? ${int(0)}`, () => `G[${r(4)}]!`, () => `T8[${r(5)}]!`, () => (d > 0 ? int(0) : "2")])();
const cond = (): string => (r(3) === 0 ? pick([...TESTS, () => `${pick(TESTS)()} ${pick(["&&", "||"])} ${pick(TESTS)()}`])() : oldCond());
const oldCond = (): string => pick([() => `T8[${idx()}] === ${int(0)}`, () => `G[${idx()}] !== L[${idx()}]`, () => `GB[${idx()}]`, () => `!GB[${idx()}]`, () => `TM[${idx()}] === "${pick(["a", "b", "c"])}"`, () => `GP[${idx()}] === undefined`, () => `maybe(${int(0)}) === ${int(0)}`, () => `${int(0)} > ${r(4)}`, () => `(${num()}) > ${r(6)}`, () => `L[${idx()}] !== undefined && ${int(0)} < 4`, () => `GP[${idx()}]?.x === T8[${idx()}]`])();
let id = 0;
/* New arrays, from any numbers; they are at most a few elements longer than the ones above. */
const COMPARE = ["(a, b) => a - b", "(a, b) => b - a", "(a, b) => (a % 2) - (b % 2)", "(a, b) => (a < b ? 1 : a > b ? -1 : 0)", "() => 0", "(a, b) => { if (a === b) return 0; return a > b ? 0.5 : -0.5; }"];
const end = () => pick([() => String(r(7) - 3), () => idx(), () => "undefined", () => "-k"])();
const start = () => pick([() => String(r(7) - 3), () => idx(), () => "-k"])();
const range = () => pick(["", end(), `${end()}, ${end()}`]); const removed = () => pick([start(), `${start()}, ${end()}`]);
const mapper = () => pick(["(x) => x + 1", "(x, at) => x * at", "(x) => x / 2", "(x) => say(x % 9)", "(x) => { if (x > 3) return 3; return x - k; }", "(x) => (x > 2 ? 1 : 0)", "(x) => i"]);
const fresh = (d = 1): string => pick([
  () => `${any()}.slice(${range()})`, () => `${any()}.filter(${tester()})`, () => `${any()}.map(${mapper()})`, () => `${any()}.concat(${pick([any(), int(0), `${any()}, ${int(0)}`, `[${int(0)}], ${any()}`])})`,
  () => `[${int(0)}, ...${any()}]`, () => `[...${any()}, ${int(0)}, ...${any()}]`, () => `evens(${any()})`, () => `upTo(${int(0)}${pick(["", ", 0.5", ", 3"])})`, () => `ends(${any()}, ${int(0)})`, () => "hot()",
  () => (d > 0 ? `${fresh(0)}.${pick([`slice(${range()})`, `filter(${tester()})`, `map(${mapper()})`, "reverse()", `sort(${pick(COMPARE)})`, `fill(${int(0)}, ${range() || 0})`])}` : "upTo(3)"), () => (d > 0 ? `self(${fresh(0)})` : "upTo(2)"),
])();
/* `f32` has no room for the digits of a total with 4_000_000_000 and 0.5 in it. */
const tame = () => `${fresh()}.filter((x) => x < 900)`;
const inPlace = () => pick([() => "reverse()", () => `sort(${pick(COMPARE)})`, () => `fill(${small()}${pick(["", `, ${end()}`, `, ${end()}, ${end()}`])})`])();
const resultStmt = (d: number): string => { const q = pick(GROW); const v = `v${id++}`; return pick([
  () => `show(${fresh()});`, () => `log(both(${fresh(0)}, ${fresh(0)}));`, () => `log(\`\${${fresh()}.length} \${${fresh(0)}[${idx()}] ?? -3} \`);`, () => `for (const x of ${fresh()}) { log(\`\${x}/\`); }`, () => `log(\`\${sum(${tame()})} \${${fresh(0)}.${pick(["at(-1) ?? 7", "indexOf(2)", "includes(3)", `findIndex(${tester()})`])}} \`);`,
  () => `{ const ${v} = ${fresh()}; if (${v}.length < 9) ${v}.${pick(["push", "unshift"])}(${int(0)}); show(${v}); ${v}.${inPlace()}; show(${v}); }`, () => `{ const ${v} = ${fresh(0)}; const w = ${fresh(0)}; ${v}.reverse(); show(${v}); show(w); }`,
  () => `${pick(SMALL)}.${inPlace()};`, () => `show(${pick(SMALL)}.${inPlace()});`, () => `show(self(${pick(SMALL)}).${inPlace()});`, () => `if (${q}.length > 1) ${q}.${inPlace()};`,
  () => `if (${q}.length < 7) log(\`\${${q}.unshift(${pick([int(0), `${int(0)}, ${int(0)}`, ""])})} \`);`, () => `if (${q}.length < 5) ${q}.${pick(["push", "unshift"])}(${int(0)}, ...${pick([q, "TUP", "T8", "L"])});`, () => `${q}.splice(${start()}, ${1 + r(3)});`, () => `show(${q}.splice(${removed()}));`,
  () => `if (${q}.length < 7) show(${q}.splice(${start()}, ${pick(["0", "1", "2", idx()])}, ${pick([int(0), `${int(0)}, ${int(0)}`, "...TUP"])}));`, () => `{ const ${v} = ${q}.splice(${start()}, 2); show(${v}); show(${q}); }`,
  () => `program.state.sr = ${tame()}.slice(${pick(["0, 5", "-5", "-3"])});`, () => `program.state.sr = [...program.state.sr.slice(-3), ${int(0)}];`, () => `program.state.sr = program.state.sr.map((x) => x + (program.state.sr[0] ?? 1)).map((x) => x % 50);`, () => `program.state.sr = [];`, () => `reset(${int(0)});`,
  () => `if (program.state.sr.length < 8) program.state.sr.${pick(["push", "unshift"])}(${pick(["i", "k", "0.5"])});`, () => `program.state.sr.${inPlace()};`, () => `show(program.state.sr);`, () => `show(hot());`,
  () => `for (const { x, y } of pairs(${any()})) { log(\`\${x}:\${y} \`); }`, () => `log(\`\${GP.filter((p) => p.x > ${r(9)}).length} \${GP.map(({ y }) => y).indexOf(${r(9)})} \${TS.map((s) => s === "q").indexOf(true)} \${TS.concat(GS).length} \`);`, () => `log(GS.slice().reverse()[${idx()}] ?? "!");`,
  () => `{ const ps = GP.slice().sort((a, b) => (a.x % 2) - (b.x % 2)); for (const { x } of ps) log(\`\${x}<\`); }`,
  () => (d > 0 ? `show(await ${pick(["lazy", "lazier"])}(${int(0)}));` : `log("z");`), () => (d > 0 ? `{ const ${v} = await lazy(${int(0)}); const w = ${fresh(0)}; await sleep(ms(4)); show(${v}); show(w); }` : `log("Z");`), () => (d > 0 ? `for (const x of ${fresh()}) { await sleep(ms(4)); log(\`\${x}"\`); }` : `log("y");`),
  () => (d > 0 ? `for (const x of await lazy(${int(0)})) { ${stmt(0)} log(\`\${x}*\`); }` : `log("Y");`),
])(); };
/* Names, loops and expressions that hold the array of a state field while other code may replace it. */
const SR = "program.state.sr";
const act = () => pick([() => stmt(0), () => `reset(${int(0)});`, () => `if (${cond()}) reset(i);`, () => `if (${cond()}) ${SR} = [k];`, () => `log(\`\${bump(${r(4)})} \`);`, () => `k = (k + 1) % 5;`, () => `if (${SR}.length < 8) ${SR}.push(i);`])();
const holdStmt = (): string => { const v = `v${id++}`; const see = `log(\`\${${v}.length} \${${v}[0] ?? -2} \`);`; return pick([
  () => `{ const ${v} = ${SR}; ${act()} ${see} }`, () => `{ const ${v} = ${SR}; for (let j = 0; j < 2; j++) { ${see} ${act()} } }`, () => `{ const ${v} = ${SR}; if (${cond()}) { ${act()} log("h"); } else { ${see} } }`,
  () => `{ const ${v} = ${SR}; for (const e of T8) { if (e === ${r(6)}) { ${act()} break; } ${see} } }`, () => `{ const ${v} = ${SR}; if (${cond()}) { ${act()} ${r(2) === 0 ? "continue;" : ""} } ${see} }`, () => `{ const { sr } = program.state; ${act()} log(\`\${sum(sr)} \`); }`,
  () => `{ const { length } = ${SR}; ${act()} log(\`\${length} \`); }`, () => `for (const x of ${SR}) { log(\`\${x}&\`); ${act()} ${pick(["break;", ""])} }`, () => `${SR}.forEach((x) => { log(\`\${x}%\`); ${act()} });`, () => `${SR}.${pick(["forEach(again)", "slice().forEach(again)", "slice().map((x) => x + 1).forEach(again)"])};`,
  () => `if (${SR}.length > 0) ${SR}[0] = bump(${r(5)});`, () => `log(\`\${${SR}[bump(${r(3)})] ?? -1} \`);`, () => `if (${SR}.length < 8) ${SR}.push(bump(${r(5)}));`, () => `show(${SR}.slice(0, bump(${r(3)})));`, () => `show(${SR}.slice().fill(bump(1)));`,
  () => `log(\`\${near2(${SR}, ${int(0)})} \`);`, () => `log(\`\${near2(${SR}, bump(2))} \`);`, () => `log(\`\${late(${SR}.slice(-2), k)} \`);`, () => `${SR} = ${SR}.map((x) => x + ${pick(["bump(1)", "i", `(${SR}.at(-1) ?? 0)`])}).map((x) => x % 60);`,
  () => `${SR} = self(${SR}.filter((x) => x < 100)).reverse();`, () => `${SR} = [...${SR}.slice(-2), bump(${r(4)})];`, () => `${SR} = [bump(${r(4)}), ...${SR}.slice(-2)];`, () => `{ let j = 0; while (j < 3) { j++; const ${v} = ${SR}; ${see} ${act()} } }`,
])(); };
const growStmt = (d: number): string => { const q = pick(GROW); return pick([
  () => `if (${q}.length < ${1 + r(8)}) ${q}.push(${int(0)});`, () => `log(\`\${${q}.push(${int(0)}, ${int(0)})} \`);`, () => `${q}.push(${q}.length, ${q}.length + 1);`, () => `log(\`\${keep(${q}, ${int(0)}, ${int(0)})} \`);`,
  () => `log(\`\${${q}.pop() ?? ${int(0)}} \${${q}.length} \`);`, () => `log(\`\${${q}.shift() ?? -7} \${${q}[${idx()}] ?? -8} \`);`, () => `if (${q}.length > 0) log(\`\${${q}.${pick(["pop", "shift"])}()! + 1} \`);`, () => `${q}.${pick(["pop", "shift"])}();`,
  () => `${q}.length = 0;`, () => `while (${q}.length > ${r(4)}) ${q}.${pick(["pop", "shift"])}();`, () => `while (${q}.push(${int(0)}) < ${r(6)}) log("+");`, () => `${cond()} ${pick(["&&", "||"])} ${q}.push(${int(0)});`, () => `${cond()} ${pick(["&&", "||"])} ${q}.pop();`,
  () => `${pick(["T8", "L", "G"])}.forEach((x) => { if (${pick(["x > 2", `${q}.length < 6`])}) ${q}.push(x % 40); });`, () => `if (${q}.pop() === ${r(5)}) { log("P"); } else { log("p"); }`, () => `if (${q}.shift()) log("S");`, () => `if (${q}.length > 1) ${q}[wrap(${int()}, 2)] = ${int(0)};`,
  () => `log(\`\${tail(${q}) ?? -5} \${empty(${pick(GROW)})} \`);`, () => `log(\`\${digits(${int()})} \`);`, () => `log(\`\${${q}.${pick(["reduce(add, 0)", "indexOf(3)", `at(${idx()}) ?? -6`, "findIndex(isOdd)", "at(-2) ?? 0"])}} \`);`,
  () => `if (QP.length < ${2 + r(4)}) QP.push(${pick(["mk(k)", "{ x: i, y: k }", "GP[1]!", "{ ...ORIGIN, y: QP.length }"])});`, () => `log(\`\${QP.${pick(["pop", "shift"])}()?.${pick(["x", "y"])} ?? -9} \${QP.length} \`);`, () => `for (const { x, y } of QP) { log(\`\${x * y}:\`); }`, () => `QP.length = 0;`,
  () => `if (QS.length < ${2 + r(4)}) QS.push(TS[${idx()}] ?? "z"${pick(["", ', "y"'])});`, () => `log(QS.${pick(["pop", "shift"])}() ?? "-");`, () => `log(\`\${QS.length} \${QS.includes("q")} \`);`, () => { const v = `v${id++}`; return `{ const ${v} = ${q}.${pick(["pop()", "shift()", `push(${int(0)})`])}; log(\`\${${v} ?? -4} \`); }`; },
  () => `switch (${q}.length) { case 0: ${q}.push(1); break; case ${1 + r(3)}: ${q}.pop(); break; default: log("m"); }`, () => (d > 0 ? `{ const own: i32[] = []; for (const x of T8) { own.push(x + 1); ${stmt(0)} if (own.length > 3) own.shift(); } log(\`\${sum(own)} \`); }` : `log("o");`),
  () => (d > 0 ? `log(\`\${await later(${q}, ${int(0)})} \`);` : `log("l");`), () => (d > 0 ? `for (const x of ${q}) { await sleep(ms(4)); log(\`\${x}'\`); }` : `log("'");`),
])(); };
const newStmt = (d: number): string => pick([
  () => `log(\`\${${pick(NUMBERS)()}} \`);`, () => `log(\`\${${pick(NUMBERS)()}} \${${pick(NUMBERS)()}} \`);`, () => `log(${pick(TESTS)()} ? "Y" : "N");`,
  () => `log(\`\${sum(${any()})} \${top(${any()})} \${low(${any()})} \`);`, () => `log(\`\${${any()}.reduce(${folder()}, ${pick(["0", "-1", "Infinity", "k"])})} \`);`,
  () => `log(\`\${${any()}.find(${tester()}) ?? ${pick(["-1", "0.5", "7"])}} \${${any()}.at(${idx()}) ?? -1} \`);`, () => `log(\`\${${any()}.indexOf(${pick(["0.5", "4_000_000_000", "-1", "i"])})} \`);`,
  () => `${any()}.forEach(${r(3) === 0 ? "tell" : `(x${r(2) === 0 ? ", at" : ""}) => ${pick([`{ log(\`\${x}|\`); }`, `{ if (x > 2) { return; } log("s"); k = (k + 1) % 5; }`, `{ last += 1; if (x === 1) log("one"); }`])}`});`,
  () => `put(${pick(SMALL)}, ${int()}, ${small()});`, () => `put(N, ${pick(["0, B32[1]!", "0, B32[i] ?? 5", `${1 + r(2)}, ${small()}`, "0, i"])});`, () => `put(LF, i, ${pick(["0.5", "i", "TF[k] ?? 2"])});`, () => `log(\`\${shift(${pick(SMALL)}, ${small()})} \`);`,
  () => `put(program.state.sb, ${int()}, ${small()});`, () => `program.state.sa[wrap(${int()}, 3)] = ${small()};`, () => `program.state.sb[${r(4)}] = ${small()};`, () => `program.state.sa[${r(3)}]! += ${r(3)};`, () => `sa[${r(3)}] = ${small()};`,
  () => `program.state.sp[wrap(${int()}, 2)] = { ...${pick(["ORIGIN", "GP[1]!", "program.state.sp[0]!"])}, x: ${small()} };`, () => `swap(${pick(["GP", "program.state.sp"])}, ${int(0)});`, () => `log(\`\${deep(${pick(SMALL)}, ${r(4)})} \`);`,
  () => (d > 0 ? `log(\`\${await slow(${any()}, ${r(3)})} \`);` : `log("-");`), () => (d > 0 ? `log(\`\${await fill(${pick([...SMALL, "N"])}, ${pick(["i", "k", String(r(9))])})} \`);` : `log("=");`),
  () => (d > 0 ? `{ let w = 0; while (${pick(TESTS)()} && w < 4) { w += 1; ${stmt(0)} } }` : `log("w");`), () => (d > 0 ? `{ let g = 0; do { g++; if (g === 2) continue; ${stmt(0)} } while (g < 4 && ${pick(TESTS)()}); }` : `log("d");`),
  () => (d > 0 ? `switch (${pick(NUMBERS)()}) { case ${r(4)}: ${stmt(0)} break; case 9: log("nine"); break; default: ${stmt(0)} }` : `log("c");`), () => (d > 0 ? `for (let j = 0; j < 6 && ${pick(TESTS)()}; j += 2) { ${stmt(0)} }` : `log("f");`),
  () => `for (const e of ${any()}) { log(\`\${e};\`); }`, () => { const v = `v${id++}`; return `{ const ${v} = ${pick(NUMBERS)()}; log(\`\${${v}}\${${v} === k} \`); }`; }, () => { const v = `v${id++}`; return `{ let ${v} = 0; ${any()}.forEach((x) => { ${v} += x; }); ${d > 0 && r(2) === 0 ? "await sleep(ms(4)); " : ""}log(\`\${${v}} \`); }`; },
])();
/* Arrays that names, fields, choices and calls pass around, and that all hold `i32`. */
const HEAP_TOP = `
const H: i32[] = [1, 2]; const HF: readonly i32[] = [3, 1, 4]; const IDLE: i32[] = [6];
function either(isFirst: boolean, a: i32[], b: i32[]): i32[] { return isFirst ? a : b; }
function orNew(isNew: boolean, xs: i32[]): i32[] { if (isNew) return [...xs.slice(-3), 9]; return xs; }
function rec(n: i32): i32[] { if (n <= 0) return []; const xs = rec(n - 1); xs.unshift(n); return xs; }
function walk(n: i32, xs: i32[]): i32[] { if (n <= 0) { return xs; } const next = [...xs.slice(-2), n]; return walk(n - 1, next); }
function keepIt(xs: i32[]): void { program.state.sh = xs; }
function hold(xs: i32[], next: i32[]): number { const before = xs.length; program.state.sh = next; program.state.su = next; if (xs.length < 9) xs.push(before); const all = sum(xs); return all * 100 + xs.length; }
function local(xs: readonly i32[], v: i32): i32[] { let ys = [v]; const first = ys; for (const x of xs) { if (x > 4) break; if (x === 2) continue; ys = [...ys.slice(-3), x]; } first.push(ys.length); if (v > 2) return first; return ys; }
function mostly(xs: i32[], v: i32): i32[] { let ys = v > 1 ? [v, ...xs.slice(0, 2)] : xs; if (v === 3) { ys = [3]; } return ys; }
function views(xs: readonly i32[], v: i32): readonly i32[] { let ys = xs; if (v > 2) ys = HF; if (v > 4) ys = ys.slice(1); return ys; }
async function lazyPick(xs: i32[], n: i32): Promise<i32[]> { const own = [...xs.slice(-2), n]; await sleep(ms(4)); own.push(xs.length); return n > 2 ? own : xs; }
async function lazySwap(xs: i32[], n: i32): Promise<i32[]> { let ys = xs; for (let i = 0; i < 2; i++) { ys = i === n ? ys : [...ys.slice(-2), i]; await sleep(ms(4)); if (ys.length > 2) return ys; } return [n]; }
async function lazyKeep(xs: i32[]): Promise<void> { await sleep(ms(4)); program.state.sh = xs; await sleep(ms(4)); program.state.su = [xs.length]; }
function firstOver(xs: readonly i32[], n: i32): i32 { for (const x of xs.slice()) { const ys = [x, n]; for (const y of ys.concat(xs)) { if (y > n) return y; } } return -1; }
function nested(xs: readonly i32[]): number { return xs.reduce((s, x) => { let ys = [x]; if (x > 3) return s; ys = [...ys, ...xs.slice(0, 2)]; if (ys.length > 2) { return s + sum(ys); } return s + 1; }, 0); }
function note(x: i32): void { if (x > 2) program.state.sh = [x, ...program.state.sh.slice(-2)]; }
function chop(ps: P[], isAll: boolean): P[] { let qs = ps.slice(0, 2); if (isAll) { qs = ps; } else { qs = [...qs, { x: 1, y: qs.length }]; } return qs; }
function mixed(v: number, isBig: boolean): number[] { let xs = [v]; if (isBig) xs = [...xs, 0.5]; return isBig ? xs : [1, ...xs]; }
async function relay(xs: i32[], n: i32): Promise<i32> { const ys = await lazyPick(xs, n); if (ys.length > 2) { return ys[0] ?? 0; } for (const y of ys) { const zs = await lazyPick([y, n], y); if (zs.length > 2) return sum(zs); await sleep(ms(1)); } return ys.length; }
function names(isLong: boolean): string[] { return isLong ? GS.concat("x") : GS; }`;
const WR = ["A", "A", "H", "LA", "program.state.sh", "program.state.sh", "program.state.su"]; const RD = [...WR, "B", "HF", "HF"];
const choice = () => pick([oldCond, () => `${pick(RD)}.length > ${r(5)}`, () => "true", () => `i === ${r(3)}`])();
/* An array that can be changed. */
const src = (d = 2): string => { const s = () => (d > 0 ? src(d - 1) : pick(WR)); return pick([
  () => pick(WR), () => pick(WR), () => `[${int(0)}, ${int(0)}]`, () => "[]", () => `[...${pick(RD)}.slice(-4), ${int(0)}]`, () => `${pick(RD)}.slice(${range()})`, () => `${pick(RD)}.filter(${tester()})`, () => `${s()}.slice(-3).concat(${pick(RD)}.slice(0, 3))`,
  () => `(${choice()} ? ${s()} : ${s()})`, () => `(${choice()} ? ${s()} : ${s()})`, () => `either(${choice()}, ${s()}, ${s()})`, () => `orNew(${choice()}, ${s()})`, () => `rec(${r(4)})`, () => `walk(${r(3)}, ${s()})`, () => `local(${pick(RD)}, ${int(0)})`, () => `mostly(${s()}, ${int(0)})`, () => `${s()}.${inPlace()}`,
])(); };
const seen = (d = 2): string => pick([() => src(d), () => pick(RD), () => `views(${pick(RD)}, ${int(0)})`, () => `(${choice()} ? ${pick(RD)} : ${pick(RD)})`])();
const heapStmt = (d: number): string => { const v = `h${id++}`; const inner = () => (d > 0 ? stmt(d - 1) : "k = (k + 1) % 5;"); const trim = "if (A.length > 9) A = A.slice(-3); if (H.length > 9) H.length = 0; if (LA.length > 9) LA.length = 0; if (program.state.sh.length > 9) program.state.sh = [k]; if (program.state.su.length > 9) program.state.su = [];"; return `${pick([
  () => `A = ${src()};`, () => `A = ${src()};`, () => `B = ${seen()};`, () => `program.state.sh = ${src()};`, () => `program.state.sh = ${src()};`, () => `program.state.su = ${src()};`, () => `show(${seen()});`, () => `show(${seen()});`, () => `log(\`\${${seen()}.length} \`);`,
  () => `${src()}.push(${int(0)});`, () => `${pick(WR)}.${pick(["pop()", "shift()", "splice(1, 1)", "splice(0, 1, 8, 9)", "unshift(k)", "length = 0", inPlace()])};`, () => `if (${pick(WR)}.length > 0) ${pick(WR)}.push(...${pick(RD)});`, () => `log(\`\${${src()}.${pick(["pop() ?? -1", "shift() ?? -1", "at(-1) ?? -1", "indexOf(2)", "push(4)"])}} \`);`,
  () => `{ const ${v} = ${src()}; ${inner()} show(${v}); }`, () => `{ let ${v} = ${src()}; ${inner()} ${v} = ${src()}; ${inner()} show(${v}); }`, () => `{ let ${v} = ${seen()}; if (${choice()}) { ${v} = ${seen()}; } ${inner()} show(${v}); }`, () => `{ const { sh } = program.state; ${inner()} show(sh); }`,
  () => `for (const x of ${seen()}) { log(\`\${x}^\`); ${inner()} ${pick(["", "", "break;", "if (x > 2) continue; A = [x];", "if (x > 3) { A = [...A.slice(-2), x]; break; }"])} }`, () => `{ let ${v}: i32[] = []; for (let j = 0; j < 4; j++) { const made = [j, ${int(0)}]; if (${choice()}) ${v} = made; ${pick(["", "if (j === 2) break;", "if (made.length > 2) continue;", inner().replaceAll(/\bi\b/g, "j")])} made.push(${v}.length); } show(${v}); }`,
  () => `keepIt(${src()});`, () => `log(\`\${hold(${src()}, ${src()})} \`);`, () => `${seen()}.forEach((x) => { ${pick(["A = [x];", "if (x > 2) return; A = [...A.slice(-2), x];", "program.state.sh = [x];", "if (x > 1) { program.state.sh = A; return; }", "k = x % 5;"])} log(\`\${x}.\`); });`, () => `log(${seen()}.some((x) => { ${pick(["A = [x];", "program.state.sh = [x];", ""])} return x > ${r(4)}; }) ? "Y" : "N");`,
  () => `{ let ${v} = ${src()}; while (${v}.length < 5) { ${v} = [...${v}, ${v}.length]; ${pick(["", "if (k === 2) break;", inner()])} } show(${v}); }`, () => `switch (A.length) { case 0: A = ${src()}; break; case 1: A.push(1); ${pick(["", "break;"])} default: { const ${v} = ${src()}; show(${v}); } }`, () => `show(${seen()}.map((x) => { ${pick(["A = [x, 1];", "program.state.su = [x];", ""])} return x + A.length; }));`,
  () => `if (${src()}.length > ${r(4)} ${pick(["&&", "||"])} ${seen()}.length < ${r(5)}) { ${inner()} } else { ${inner()} }`, () => `{ let j = 0; while (j < 3 && ${src()}.length > ${r(3)}) { j++; ${inner()} ${pick(["", "continue;", "break;"])} } }`, () => `{ let j = 0; do { j++; if (${src()}.length > 3) continue; ${inner()} } while (${src()}.length > ${r(4)} && j < 3); }`,
  () => `for (let j = 0; j < ${src()}.length && j < 4; j += ${src()}.length > 2 ? 2 : 1) { ${inner().replaceAll(/\bi\b/g, "j")} }`, () => `switch (${src()}.length) { case 0: log("0"); break; case 1: { const ${v} = ${src()}; show(${v}); break; } case 2: A = ${src()}; break; default: ${inner()} }`, () => `${choice()} ${pick(["&&", "||"])} ${src()}.push(${int(0)});`,
  () => `log(${choice()} ? \`\${${src()}.length} \` : "- ");`, () => `k = ${choice()} ? (${src()}[${idx()}] ?? 1) % 5 : ${src()}.length % 5;`, () => `{ const ${v} = ${src()}[${idx()}] ?? ${src()}.at(-1) ?? k; log(\`\${${v}} \`); }`, () => `log(\`\${firstOver(${seen()}, ${int(0)})} \`);`, () => `log(\`\${nested(${seen()})} \`);`, () => `${seen()}.forEach(note);`,
  () => `{ let ${v} = chop(GP, ${choice()}); ${inner()} ${v} = ${choice()} ? chop(${v}, false) : GP.slice(1); for (const { x, y } of ${v}) log(\`\${x}:\${y} \`); }`, () => `{ let ${v} = mixed(${pick(["2", "i", "0.25", "k"])}, ${choice()}); ${inner()} ${v} = ${choice()} ? [0.75, k] : ${v}; for (const x of ${v}) log(\`\${x} \`); }`, () => `{ let ${v} = 0; ${seen()}.forEach((x) => { const made = [x, k]; if (x > 3) return; const more = ${choice()} ? made : A; ${v} += more.length; }); log(\`\${${v}} \`); }`,
  () => (d > 0 ? `log(\`\${await relay(${src()}, ${int(0)})} \`);` : `log("r");`), () => (d > 0 ? `{ let j = 0; while (j < 2 && ${src()}.length > 1) { j++; await sleep(ms(4)); ${inner()} } }` : `log("s");`), () => (d > 0 ? `if ((await lazyPick(${src()}, k)).length > 2) { ${inner()} await sleep(ms(4)); }` : `log("t");`), () => (d > 0 ? `{ let ${v}: i32[] = []; for (const x of ${seen()}) { if (x > 5) break; ${v} = await lazySwap([...${v}.slice(-2), x], k); if (${v}.length > 2) { ${inner()} continue; } await sleep(ms(1)); } show(${v}); }` : `log("u");`),
  () => `program.state.su = program.state.sh;`, () => (d > 0 ? `{ const ${v} = ${src()}.slice(); program.state.sw = ${v}; await sleep(ms(5)); ${v}.push(k); const old = program.state.sw; program.state.sw = ${src()}.slice(); old.push(7); await sleep(ms(30)); show(old); }` : `log("j");`), () => `program.state.sh = program.state.sh;`, () => `{ let ${v} = [1, i]; ${v} = ${choice()} ? [2, 5] : ${v}.concat(3); show(${v}); }`, () => `{ let ${v} = names(${choice()}); if (${choice()}) ${v} = names(${choice()}).slice(0, 2); log(\`\${${v}.length} \${${v}[0] ?? "-"} \`); }`, () => `{ let ${v} = GP; if (${choice()}) ${v} = ${v}.slice(1); log(\`\${${v}.length} \${${v}[0]?.x ?? -1} \`); }`,
  () => (d > 0 ? `A = await ${pick(["lazyPick", "lazySwap"])}(${src()}, ${int(0)});` : `log("a");`), () => (d > 0 ? `show(await ${pick(["lazyPick", "lazySwap"])}(${src()}, ${int(0)}));` : `log("b");`), () => (d > 0 ? `await lazyKeep(${src()});` : `log("c");`), () => (d > 0 ? `{ const ${v} = ${src()}; await sleep(ms(4)); ${inner()} show(${v}); }` : `log("e");`), () => (d > 0 ? `for (const x of ${seen()}) { await sleep(ms(4)); ${inner()} log(\`\${x}!\`); }` : `log("g");`), () => (d > 0 ? `{ const ${v} = await lazyPick(${src()}, k); program.state.sh = ${v}; await sleep(ms(4)); ${inner()} show(${v}); }` : `log("i");`),
])()} ${trim}`; };
/* Arrays, objects and strings inside arrays, objects and unions. */
const RICH_TOP = `
interface S { name: string; xs: i32[] }
type E = { kind: "a"; at: i32; v: f32 } | { kind: "b"; at: i32; xs: i32[]; s: string } | { kind: "c" } | { kind: "d"; at: i32; rows: i32[][] };
type A1 = Extract<E, { kind: "a" }>;
const WORDS: readonly string[] = ["p", "qq", "r"]; const RT: readonly S[] = [];
function rowsOf(rows: readonly (readonly number[])[]): void { for (const row of rows) log(\`[\${row.join(" ")}]\`); log(\`#\${rows.length} \`); }
function allOf(all: readonly S[]): void { for (const { name, xs } of all) log(\`\${name}:\${xs.join("+")};\`); log("# "); }
function half(a: A1): string { return \`\${a.at}/\${a.v}\`; }
function tellE(e: E): string { switch (e.kind) { case "a": return half(e); case "b": return e.s + e.xs.join("."); case "c": return "c"; case "d": return "d" + e.at + e.rows.map((row) => row.length).join(); } }
function mkE(n: i32): E { if (n === 1) return { kind: "a", at: n, v: 0.5 }; if (n === 2) return { kind: "b", at: n, xs: [n], s: \`s\${n}\` }; if (n > 2) return { kind: "d", at: n, rows: [[n], []] }; return { kind: "c" }; }
function mkS(n: i32): S { return { name: n > 2 ? "big" : \`n\${n}\`, xs: [n, n + 1] }; }
function mkRows(n: i32): i32[][] { const rows: i32[][] = []; for (let i = 0; i < n && i < 4; i++) rows.push(rec(i)); return rows; }
function firstRow(rows: i32[][]): i32[] { if (rows.length > 1) return rows[1]!; return rows[0] ?? [7]; }
function pickText(isFirst: boolean, a: string, b: string): string { return isFirst ? a : b; }
function keepRow(rows: i32[][], xs: i32[]): i32 { if (rows.length < 6) rows.push(xs); program.state.sm = rows; return rows.length; }
function tidy(s: string): string { let t = s; if (t.length > 20) t = t.length + "."; return t; }
function grow(e: E): E { if (e.kind === "b") { e.xs.push(e.at); return { ...e, s: e.s + "+" }; } if (e.kind === "d") return { ...e, rows: [...e.rows, [e.at]] }; return e; }
async function lazyRows(rows: i32[][], n: i32): Promise<i32[][]> { await sleep(ms(4)); return n > 2 ? rows : [...rows.slice(-2), [n]]; }
async function lazyText(s: string): Promise<string> { const t = s + "~"; await sleep(ms(4)); return t; }
async function lazyE(e: E, n: i32): Promise<E> { await sleep(ms(4)); return n > 2 ? e : mkE(n); }
async function lazyS(n: i32): Promise<S> { const one = mkS(n); await sleep(ms(4)); return { ...one, name: one.name + "'" }; }`;
const ROWS = ["R", "R", "program.state.sm"]; const TEXTS = ["T", "T", "program.state.st"]; const LISTS = ["TL", "TL", "program.state.sn"];
const again2 = <T>(d: number, make: (d: number) => T, plain: () => T): T => (d > 0 ? make(d - 1) : plain());
const row = (d = 1): string => pick([() => src(0), () => src(0), () => `[${int(0)}, ${int(0)}]`, () => `[${int(0)}]`, () => `firstRow(${rows(d - 1)})`, () => `(${pick(ROWS)}[${idx()}] ?? ${src(0)})`, () => `(SS[${idx()}]?.xs ?? [])`])();
const rows = (d = 1): string => (d < 0 ? pick(ROWS) : pick([
  () => pick(ROWS), () => pick(ROWS), () => `[${row(d - 1)}, ${row(d - 1)}]`, () => `[[k], ${row(d - 1)}]`, () => `mkRows(${int(0)})`, () => `${rows(d - 1)}.slice(${range()})`, () => `${rows(d - 1)}.filter((row) => row.length > ${r(3)})`,
  () => `${rows(d - 1)}.map((row) => ${pick(["row.slice(1)", "[...row.slice(-2), k]", "row", "row.map((x) => x + 1)"])})`, () => `${rows(d - 1)}.concat([${row(d - 1)}])`, () => `(${choice()} ? ${rows(d - 1)} : ${rows(d - 1)})`, () => `[...${rows(d - 1)}, ${row(d - 1)}]`,
  () => `${rows(d - 1)}.slice().${pick(["reverse()", "sort((a, b) => a.length - b.length)", "sort((a, b) => (b[0] ?? 0) - (a[0] ?? 0))", "fill([k], 1)"])}`,
])());
const text = (d = 1): string => (d < 0 ? pick(TEXTS) : pick([
  () => pick(TEXTS), () => pick(TEXTS), () => pick(['"p"', '"qq"', '""', '"h\u00e9"']), () => `\`v\${${int(0)}}\``, () => `(${text(d - 1)} + ${text(d - 1)})`, () => `(${text(d - 1)} + k)`, () => `\`\${${text(d - 1)}}-\${${oldCond()}}\``,
  () => `${pick([row(0), any(), "GB"])}.join(${pick(["", '"-"', '", "', '""', "T"])})`, () => `${pick(LISTS)}.join(${pick(["", '"|"'])})`, () => `pickText(${choice()}, ${text(d - 1)}, ${text(d - 1)})`, () => `(WORDS[${idx()}] ?? "-")`, () => `(${pick(LISTS)}[${idx()}] ?? ${text(d - 1)})`,
  () => `tellE(${ev(0)})`, () => `(SS[${idx()}]?.name ?? ${text(d - 1)})`, () => `(${choice()} ? ${text(d - 1)} : ${text(d - 1)})`, () => `tidy(${text(d - 1)})`, () => `${rows(0)}.map((row) => row.join("")).join("/")`,
])());
const ev = (d = 1): string => pick([
  () => `mkE(${int(0)})`, () => `{ kind: "a", at: ${int(0)}, v: ${pick(["0.25", "i", "2.5"])} }`, () => (d > 0 ? `{ kind: "b", at: k, xs: ${row(0)}, s: ${text(0)} }` : '{ kind: "c" }'), () => `(ES[${idx()}] ?? mkE(k))`, () => (d > 0 ? `{ kind: "d", at: i, rows: ${rows(0)} }` : "mkE(3)"), () => (d > 0 ? `grow(${ev(0)})` : "mkE(2)"),
])();
const one = (): string => pick([() => `mkS(${int(0)})`, () => `{ name: ${text(0)}, xs: ${row(0)} }`, () => `(SS[${idx()}] ?? mkS(k))`, () => `{ ...mkS(k), ${pick([`name: ${text(0)}`, `xs: ${row(0)}`])} }`])();
const RICH_TRIM = "if (R.length > 5) R.splice(2); if (T.length > 24) T = T.length + '!'; if (SS.length > 4) SS.splice(1, 2); if (ES.length > 4) ES.shift(); if (TL.length > 5) TL.splice(1); if (program.state.sm.length > 5) program.state.sm = []; if (program.state.st.length > 24) program.state.st = ''; if (program.state.sn.length > 5) program.state.sn = []; ";
const richStmt = (d: number): string => { const v = `q${id++}`; const inner = () => (d > 0 ? stmt(d - 1) : "k = (k + 1) % 5;"); const q = pick(ROWS); const l = pick(LISTS); return `${pick([
  () => `R = ${rows()};`, () => `program.state.sm = ${rows()};`, () => `rowsOf(${rows()});`, () => `${q}.${pick(["push", "unshift"])}(${row()});`, () => `${q}.${pick(["pop()", "shift()", "splice(0, 1)", "splice(1, 1, [k], [])", "reverse()", "length = 0", "fill([i, k])"])};`, () => `if (${q}.length > 1) ${q}[${r(2)}] = ${row()};`, () => `if (${q}.length > 0) ${q}[0]!.${pick(["push(k)", "pop()", "reverse()", "length = 0", "unshift(i)"])};`,
  () => `log(\`\${${rows()}[${idx()}]?.length ?? -1} \${${q}[${idx()}]?.[${idx()}] ?? -2} \`);`, () => `for (const row of ${rows()}) { ${inner()} log(row.join() + ";"); }`, () => `{ const ${v} = ${q}.${pick(["pop()", "shift()", "at(-1)"])}; ${inner()} if (${v} !== undefined) show(${v}); }`, () => `{ const ${v} = ${q}[0] ?? []; ${inner()} show(${v}); }`, () => `${pick(["A", "program.state.sh"])} = ${row()};`, () => `log(\`\${keepRow(${rows()}, ${row()})} \`);`,
  () => `{ const ${v} = ${rows()}; ${inner()} rowsOf(${v}); }`, () => `rowsOf(${q}.splice(${start()}, ${r(3)}, ${row()}));`, () => `{ let ${v} = ${row()}; for (const row of ${rows()}) { if (row.length > 2) ${pick(["break", "continue"])}; ${v} = row; ${inner()} } show(${v}); }`, () => `{ const m = [[0.5], [i, 1]]; m.push([k]); log(\`\${m.map((x) => x.join("_")).join()} \`); }`,
  () => `SS.${pick(["push", "unshift"])}(${one()});`, () => `SS.push(${one()});`, () => `allOf(SS);`, () => `if (SS.length > 0) { const { name, xs } = SS[0]!; ${inner()} log(name + xs.length); }`, () => `{ let ${v} = ${one()}; ${inner()} ${v} = { ...${v}, name: ${text()} }; ${pick(["", `${v}.xs.push(k);`, `${v} = { ...${v}, xs: ${row()} };`])} ${inner()} log(${v}.name + ${v}.xs.join()); }`, () => `SS.${pick(["pop()", "shift()", "splice(0, 1)", "reverse()", "sort((a, b) => a.xs.length - b.xs.length)"])};`,
  () => `log(SS.find((s) => s.name === ${text(0)})?.name ?? "?");`, () => `log(SS.map((s) => s.name).join() + SS.filter((s) => s.xs.length > 1).length);`, () => `if (SS.length > 0) SS[0] = { ...SS[0]!, ${pick([`name: ${text(0)}`, `xs: ${row(0)}`])} };`,
  () => `ES.${pick(["push", "unshift"])}(${ev()});`, () => `ES.push(${ev()});`, () => `for (const e of ES) { log(tellE(e) + ";"); }`, () => `for (const e of ES) { if (e.kind === "c") continue; ${inner()} log(\`\${e.at}@\`); if (e.kind === "b") e.xs.push(k); }`, () => `{ let ${v}: E = ${ev()}; ${inner()} log(tellE(${v})); ${v} = ${ev()}; ${inner()} if (${v}.kind === "b") show(${v}.xs); else if (${v}.kind === "d") rowsOf(${v}.rows); }`, () => `log(ES[${idx()}]?.kind ?? "-");`, () => `ES.${pick(["pop()", "shift()", "reverse()"])};`,
  () => `if (ES.length > 0) ES[0] = ${ev()};`, () => `{ const ${v} = ES.pop(); ${inner()} if (${v}?.kind === "b") log(${v}.s); else if (${v} !== undefined) log(tellE(${v})); }`, () => `log(\`\${ES.filter((e) => e.kind === "${pick(["a", "b", "c", "d"])}").length} \${ES.map((e) => e.kind).join("")}\`);`, () => `switch (mkE(${int(0)}).kind) { case "a": ${inner()} break; case "c": log("C"); break; default: ${inner()} }`,
  () => `T = ${text()};`, () => `T += ${text(0)};`, () => `program.state.st = ${text()};`, () => `program.state.st += ${pick(['"x"', "T", "k"])};`, () => `log(${text()});`, () => `log(\`\${${text()}} \${${text()}} \${${text(0)}.length}\`);`, () => `if (${text()} ${pick(["===", "!=="])} ${text()}) { log("="); } else { ${inner()} }`, () => `switch (${text()}) { case "p": log("P"); break; case "v1": ${inner()} break; default: log("D"); }`,
  () => `${l}.${pick(["push", "unshift"])}(${text()});`, () => `log(\`\${${l}.includes(${text(0)})} \${${l}.indexOf(${text(0)})} \${${l}.length}\`);`, () => `${l}.${pick(["pop()", "shift()", "splice(0, 2)", "reverse()"])};`, () => `program.state.sn = [...${pick(LISTS)}.slice(-2), ${text()}];`, () => `for (const s of ${l}) { ${inner()} log(s + ","); }`, () => `{ const ${v} = ${text()}; ${inner()} log(${v}); }`, () => `{ let ${v} = ""; for (let j = 0; j < 4; j++) { if (j === k) continue; ${v} += ${text(0)}; } log(${v}); }`,
  () => (d > 0 ? `R = await lazyRows(${rows()}, ${int(0)});` : 'log("A");'), () => (d > 0 ? `T = await lazyText(${text()});` : 'log("B");'), () => (d > 0 ? `ES.push(await lazyE(${ev()}, ${int(0)}));` : 'log("E");'), () => (d > 0 ? `SS.push(await lazyS(${int(0)}));` : 'log("G");'), () => (d > 0 ? `for (const row of ${rows()}) { await sleep(ms(4)); ${inner()} show(row); }` : 'log("I");'), () => (d > 0 ? `{ const ${v} = ${text()}; const e: E = ${ev()}; await sleep(ms(4)); ${inner()} log(${v} + tellE(e)); }` : 'log("J");'),
])()} ${RICH_TRIM}`; };
const RICH_WATCHERS = `
program.watch("sm", (sm) => { log(\`[sh \${sm.length} 0]\`); });
program.watch("st", (st, before) => { log(\`[st \${before}>\${st}]\`); });
program.watch("sn", async (sn) => { const n = sn.join(); await sleep(ms(3)); log(\`[sn \${n}]\`); });
program.spawn(async () => { await sleep(ms(1900)); program.state.sm = []; program.state.st = ""; program.state.sn = []; });`;
const stmt = (d = 1): string => (isRich && r(4) > 0 ? richStmt(d) : hasHeap && r(3) > 0 ? heapStmt(d) : plainStmt(d));
const plainStmt = (d: number): string => (r(8) === 0 ? holdStmt() : r(5) < 2 ? resultStmt(d) : r(3) === 0 ? growStmt(d) : r(5) < 3 ? newStmt(d) : oldStmt(d));
const oldStmt = (d = 1): string => pick([
  () => `log(\`\${${num()}} \`);`, () => `log(\`\${B32[${idx()}] ?? 1} \${TF[${idx()}] ?? 0} \`);`, () => `log(TS[${idx()}] ?? "-"); log(GS[${idx()}] ?? "+");`,
  () => `G[wrap(${int()}, 4)] = ${num()};`, () => `L[wrap(${int()}, 3)] = ${num()};`, () => `L[wrap(${int()}, 3)]! += ${int()};`, () => `G[${r(4)}]! -= ${int()};`, () => `L[${r(3)}]!++;`,
  () => `GS[wrap(${int()}, 2)] = TS[${idx()}] ?? "z";`, () => `GB[wrap(${int()}, 3)] = ${int(0)} > 2;`, () => `GF[wrap(${int()}, 2)] = TF[${idx()}] ?? 0.25;`,
  () => `GP[wrap(${int()}, 3)] = { ...${pick(["ORIGIN", `GP[${r(3)}]!`, `mk(${r(5)})`, `TP[${r(2)}]!`])}, ${pick(["x", "y"])}: ${int()} };`,
  () => { const v = `v${id++}`; return `{ const ${v} = ${pick([`G[${idx()}]`, `maybe(${int()})`, `B32[${idx()}]`, `B32[${idx()}] ?? B32[${idx()}]`, `${int(0)} > 1 ? B32[${idx()}] : undefined`, `B32[${idx()}] ?? (G[${idx()}] ?? undefined)`, `T8[${idx()}] ?? L[${idx()}]`])}; const w = ${v}; log(\`\${${v} ?? 0}/\${w ?? 1}/\${w === undefined} \`); }`; },
  () => { const v = `v${id++}`; return `{ const ${v} = GP[${idx()}]; if (${v} !== undefined) log(\`(\${${v}.x},\${${v}.y})\`); }`; },
  () => `if (${cond()}) { log("T"); } else { log("F"); }`, () => (d > 0 ? `if (${cond()}) { ${stmt(0)} }` : `log("!");`),
  () => (d > 0 ? `for (const e${id} of ${pick(["T8", "G", "L", `[${int()}, ${int()}]`])}) { if (e${id} === ${r(6)}) ${pick(["continue", "break"])}; log(\`\${e${id++}}\`); ${stmt(0)} }` : `k = (k + 1) % 5;`),
  () => `for (const { x, y } of ${pick(["TP", "GP"])}) { log(\`\${x * y},\`); }`, () => `for (const m of TM) { log(m); }`,
  () => (d > 0 ? `for (let j = 0; j < G.length; j++) { ${stmt(0).replaceAll(/\bi\b/g, "j")} }` : `log(\`\${G.length}\`);`), () => `k = (k + ${1 + r(3)}) % 5;`, () => `program.state.n = ${r(5)};`,
  () => (d > 0 ? `await sleep(ms(4));` : `log(".");`), () => (d > 0 ? `for (const e of T8) { await sleep(ms(4)); log(\`\${e}\`); k = (k + 1) % 4; }` : `log(",");`),
])();
const HEAP_WATCHERS = `
program.watch("sh", (sh) => { log(\`[sh \${sum(sh)} \${sh.length}]\`); if (sh.length === 6) program.state.sh = [5]; });
program.watch("sw", async (sw) => { await sleep(ms(3)); const before = sw.length; await sleep(ms(6)); log(\`[sw \${before} \${sum(sw)}]\`); });
program.spawn(async () => { await sleep(ms(1900)); program.state.sh = IDLE; });`;
/** In C a name that can stand for the array of a field or for another one always tells the watchers of the field; in JavaScript only a name read from `program.state` does. */
async function onlyNotifiesMore(id: string): Promise<boolean> {
  const [js, c] = await Promise.all(["js", "c"].map(async (name) => (await Bun.file(`${import.meta.dir}/temp/run/${id}/${name}.log`).text())));
  const strip = (log: string) => log.replaceAll(/\[sh -?\d+ \d+\]/gu, "");
  return hasHeap && strip(js!) === strip(c!) && c!.length > js!.length;
}
let same = 0, dropped = 0, kept = 0, notified = 0;
for (let n = 0; n < programs; n++) {
  let lines = Array.from({ length: hasHeap ? 30 : 40 }, () => stmt()); let board: "arduino-nano" | "pico" = pick(["arduino-nano", "pico"]);
  for (let attempt = 0; attempt < 20; attempt++) {
    const head = `${TOP}${hasHeap ? HEAP_TOP : ""}${isRich ? RICH_TOP : ""}\nconst program = new Program(board, { state: { n: 2, seen: 0, sa: [1, 2, 3], sb: new Array<u8>(4).fill(0), sp: [{ x: 1, y: 2 }, ORIGIN] as P[], sq: [4] as i32[], sr: [] as number[]${hasHeap ? ", sh: [1, 2] as i32[], su: [] as i32[], sw: [4] as i32[]" : ""}${isRich ? ", sm: [] as i32[][], st: 's' as string, sn: [] as string[]" : ""} } });${hasHeap ? HEAP_WATCHERS : ""}${isRich ? RICH_WATCHERS : ""}
program.watch("sq", (sq) => { log(\`[sq \${sum(sq)} \${sq.length}]\`); });
program.watch("sr", (sr) => { log(\`[sr \${sum(sr)} \${sr.length}]\`); });
${isRich ? "" : `program.watch("sa", (sa) => { log(\`[sa \${sum(sa)} \${sa.length}]\`); });
program.watch("sp", () => { log(\`[sp \${program.state.sp.reduce((s, { x }) => s + x, 0)}]\`); });
`}program.watch("sb", async (sb) => { const before = sum(sb); await sleep(ms(1)); log(\`[sb \${before} \${total(sb)}]\`); });
program.spawn(async () => {\nlet k = 1; let last = 0; const { sa, sq } = program.state;\nfor (let i = 0; i < 3; i++) {\nconst L: i32[] = [i, 4, 2]; const M = [2, i]; const LF: f32[] = [i, 0.5]; const LQ: i32[] = [i];\n${hasHeap ? "let A: i32[] = [i, 1]; let B: readonly i32[] = HF; const LA: i32[] = [i];\n" : ""}${isRich ? "let R: i32[][] = [[i], []]; let T = `t${i}`; const TL: string[] = ['k', T]; const SS: S[] = [mkS(i)]; const ES: E[] = [mkE(i)];\n" : ""}`;
    const source = `${head}${lines.join("\n")}\n}\nlog(\`end \${k} \${last}\`);\n});`;
    const id = `${process.argv[4] ?? "fuzz"}${process.argv[2]}_${n}_${attempt}`;
    const result = await compare(id, source, board, hasHeap ? 400 : undefined);
    /* GCC 7 warns of an index past the capacity, also behind the length check that skips it. The sanitizers still look. */
    const warnings = [...result.matchAll(/-Werror=([a-z-]+)/g)]; const isSkipped = warnings.length > 0 && warnings.every(([, name]) => name === "array-bounds" || name === "aggressive-loop-optimizations");
    if (result.includes("SRAM_OVERFLOW") || isSkipped) { board = "pico"; continue; }
    if (result.startsWith("rejected")) {
      const first = head.split("\n").length; const bad = new Set([...result.matchAll(/(?:^rejected: |\| )(\d+):/g)].map((m) => Number(m[1]) - first));
      const before = lines.length; lines = lines.filter((_, i) => !bad.has(i)); dropped += before - lines.length;
      if (before === lines.length) { console.log("STUCK", result.slice(0, 300)); break; }
      continue;
    }
    const isExtra = result.startsWith("DIFFERENT") && await onlyNotifiesMore(id); if (isExtra) notified++;
    if (isExtra || result.startsWith("same")) { same++; kept += lines.length; } else console.log(`seed ${process.argv[2]} program ${n}.${attempt}: ${result.slice(0, 900)}`);
    break;
  }
}
console.log(JSON.stringify({ seed: process.argv[2], same, programs, statements: kept, dropped, ...(hasHeap && { notified }) }));
