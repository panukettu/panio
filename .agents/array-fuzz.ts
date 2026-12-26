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
function wrap(v: i32, n: i32): i32 { return ((v % n) + n) % n; }`;
const NUM = [["T8", 5], ["G", 4], ["L", 3], ["LF0", 0]] as const;
const int = (d = 1): string => pick([() => String(r(7) - 1), () => "i", () => "k", () => "program.state.n", () => `(${int(0)} + ${1 + r(3)})`, () => (d > 0 ? `(${num(0)})` : "i"), () => (r(4) === 0 ? `say(${r(5)})` : "k")])();
const idx = () => pick([() => "i", () => "k", () => "program.state.n", () => `i + ${r(4)}`, () => `k - ${r(4)}`, () => (r(3) === 0 ? `say(${r(6)})` : "i")])();
const num = (d = 1): string => pick([() => `T8[${idx()}] ?? ${int(0)}`, () => `G[${idx()}] ?? ${int(0)}`, () => `L[${idx()}] ?? ${int(0)}`, () => `GP[${idx()}]?.x ?? ${int(0)}`, () => `TP[${idx()}]?.y ?? T8[${idx()}] ?? ${int(0)}`, () => `maybe(${int(0)}) ?? ${int(0)}`, () => `G[${r(4)}]!`, () => `T8[${r(5)}]!`, () => (d > 0 ? int(0) : "2")])();
const cond = (): string => pick([() => `T8[${idx()}] === ${int(0)}`, () => `G[${idx()}] !== L[${idx()}]`, () => `GB[${idx()}]`, () => `!GB[${idx()}]`, () => `TM[${idx()}] === "${pick(["a", "b", "c"])}"`, () => `GP[${idx()}] === undefined`, () => `maybe(${int(0)}) === ${int(0)}`, () => `${int(0)} > ${r(4)}`, () => `(${num()}) > ${r(6)}`, () => `L[${idx()}] !== undefined && ${int(0)} < 4`, () => `GP[${idx()}]?.x === T8[${idx()}]`])();
let id = 0;
const stmt = (d = 1): string => pick([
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
  () => (d > 0 ? `await sleep(ms(1));` : `log(".");`), () => (d > 0 ? `for (const e of T8) { await sleep(ms(1)); log(\`\${e}\`); k = (k + 1) % 4; }` : `log(",");`),
])();
let same = 0, dropped = 0, kept = 0;
for (let n = 0; n < programs; n++) {
  let lines = Array.from({ length: 45 }, () => stmt());
  for (let attempt = 0; attempt < 12; attempt++) {
    const head = `${TOP}\nconst program = new Program(board, { state: { n: 2 } });\nprogram.spawn(async () => {\nlet k = 1;\nfor (let i = 0; i < 3; i++) {\nconst L: i32[] = [i, 4, 2];\n`;
    const source = `${head}${lines.join("\n")}\n}\nlog(\`end \${k}\`);\n});`;
    const result = await compare(`fuzz${process.argv[2]}_${n}_${attempt}`, source, pick(["arduino-nano", "pico"]));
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
