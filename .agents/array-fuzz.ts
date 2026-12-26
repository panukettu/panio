/** Compares random programs over arrays. `bun .agents/array-fuzz.ts <seed> [programs]`; rejected statements are dropped. */
import { compare } from "./compare-with-bun.ts";
let seed = Number(process.argv[2]); const programs = Number(process.argv[3] ?? 6);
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
async function later(xs: number[], v: number): Promise<number> { const own: number[] = []; for (let i = 0; i < 3; i++) { own.push(v + i, xs.shift() ?? 0); await sleep(ms(4)); } own.shift(); const sum = total(own); return sum + xs.push(v); }`;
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
const stmt = (d = 1): string => (r(3) === 0 ? growStmt(d) : r(5) < 3 ? newStmt(d) : oldStmt(d));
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
let same = 0, dropped = 0, kept = 0;
for (let n = 0; n < programs; n++) {
  let lines = Array.from({ length: 40 }, () => stmt()); let board: "arduino-nano" | "pico" = pick(["arduino-nano", "pico"]);
  for (let attempt = 0; attempt < 20; attempt++) {
    const head = `${TOP}\nconst program = new Program(board, { state: { n: 2, seen: 0, sa: [1, 2, 3], sb: new Array<u8>(4).fill(0), sp: [{ x: 1, y: 2 }, ORIGIN] as P[], sq: [4] as i32[] } });
program.watch("sq", (sq) => { log(\`[sq \${sum(sq)} \${sq.length}]\`); });
program.watch("sa", (sa) => { log(\`[sa \${sum(sa)} \${sa.length}]\`); });
program.watch("sb", async (sb) => { const before = sum(sb); await sleep(ms(1)); log(\`[sb \${before} \${total(sb)}]\`); });
program.watch("sp", () => { log(\`[sp \${program.state.sp.reduce((s, { x }) => s + x, 0)}]\`); });
program.spawn(async () => {\nlet k = 1; let last = 0; const { sa, sq } = program.state;\nfor (let i = 0; i < 3; i++) {\nconst L: i32[] = [i, 4, 2]; const M = [2, i]; const LF: f32[] = [i, 0.5]; const LQ: i32[] = [i];\n`;
    const source = `${head}${lines.join("\n")}\n}\nlog(\`end \${k} \${last}\`);\n});`;
    const result = await compare(`fuzz${process.argv[2]}_${n}_${attempt}`, source, board);
    /* GCC 7 warns of a constant index past the capacity, also behind the length check that skips it. The sanitizers still look. */
    const isSkipped = result.includes("array-bounds") && result.match(/error:/g)?.length === 1;
    if (result.includes("SRAM_OVERFLOW") || isSkipped) { board = "pico"; continue; }
    if (result.startsWith("rejected")) {
      const first = head.split("\n").length; const bad = new Set([...result.matchAll(/(?:^rejected: |\| )(\d+):/g)].map((m) => Number(m[1]) - first));
      const before = lines.length; lines = lines.filter((_, i) => !bad.has(i)); dropped += before - lines.length;
      if (before === lines.length) { console.log("STUCK", result.slice(0, 300)); break; }
      continue;
    }
    if (result.startsWith("same")) { same++; kept += lines.length; } else console.log(`seed ${process.argv[2]} program ${n}.${attempt}: ${result.slice(0, 900)}`);
    break;
  }
}
console.log(JSON.stringify({ seed: process.argv[2], same, programs, statements: kept, dropped }));
