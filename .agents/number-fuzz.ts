/** Compares random integer arithmetic over mixed signs. `bun .agents/number-fuzz.ts <seed> [programs]` */
import { compare } from "./compare-with-bun.ts";
let seed = Number(process.argv[2]); const programs = Number(process.argv[3] ?? 4);
const r = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
const pick = <T>(xs: readonly T[]): T => xs[r(xs.length)]!;
/** `u` holds a u32, `s` an i32, `w` a 64-bit result; `v` is the value for each set of arguments. */
interface E { t: string; k: "u" | "s" | "w"; neg: boolean; v: number[]; folded?: boolean }
const ARGS = [[5, 4294967295, 0, -1, 7, -2147483648, 200], [4000000000, 3, 4294967290, 12, -5, 2147483647, 0], [2147483648, 2147483647, 1, 0, 1, -1, 255]];
const VARS: E[] = ["a", "b", "c", "m", "n", "o", "t"].map((t, i) => ({ t, k: i < 3 ? "u" : "s", neg: i >= 3 && i < 6, v: ARGS.map((row) => row[i]!) }));
const constant = (): E => { const x = pick([0, 1, 2, 3, 7, 10, 1000, -1, -3, -10, 65536, 2147483647, 3000000000, 4294967295]); return { t: x < 0 ? `(${x})` : `${x}`, k: x > 2147483647 ? "u" : "s", neg: x < 0, v: ARGS.map(() => x), folded: true }; };
const join = (a: E, b: E): "u" | "s" | "w" => { const u = a.k === "u" || b.k === "u"; return a.k === "w" || b.k === "w" || (u && (a.neg || b.neg)) ? "w" : u ? "u" : "s"; };
/** Skips what is documented to differ: results past the size of their type. */
const fits = ({ k, v }: E) => v.every((x) => Number.isSafeInteger(x) && (k === "w" || (k === "u" ? x >= 0 && x < 2 ** 32 : x >= -(2 ** 31) && x < 2 ** 31)));
const of = (t: string, k: E["k"], f: (...xs: number[]) => number, ...es: E[]): E => ({ t, k, neg: k !== "u", v: ARGS.map((_, i) => f(...es.map((e) => e.v[i]!))) });
/** TypeScript rejects `===` between two sized types or two literals; adding 0 makes them plain numbers. */
const cond = (d: number): E => {
  const a = expr(d); let b = expr(d); while (b.t === a.t) b = expr(d);
  const op = pick(["<", ">", "<=", ">=", "===", "!=="]); const plain = (e: E) => (op.length === 3 ? `(${e.t} + 0)` : e.t);
  return of(`${plain(a)} ${op} ${plain(b)}`, "s", new Function("x", "y", `return x ${op} y ? 1 : 0`) as never, a, b);
};
/** Constant indices outside the array are errors by design. */
const index = (d: number): E => { for (;;) { const e = expr(d); if (/\b[abcmnot]\b/.test(e.t)) return e; } };
function make(d: number): E {
  if (d === 0) return r(4) === 0 ? constant() : pick(VARS);
  const a = expr(d - 1), b = expr(d - 1), k = join(a, b);
  return pick<() => E>([
    () => of(`(${a.t} + ${b.t})`, k, (x, y) => x + y, a, b), () => of(`(${a.t} * ${b.t})`, k, (x, y) => x * y, a, b),
    () => of(`(${a.t} - ${b.t})`, k === "u" ? "w" : k, (x, y) => x - y, a, b), () => of(`(${a.t} - ${b.t})`, k === "u" ? "w" : k, (x, y) => x - y, a, b),
    () => of(`(-${a.t})`, a.k === "u" ? "w" : a.k, (x) => 0 - x, a),
    () => (b.v.includes(0) ? a : of(`(${a.t} % ${b.t})`, k, (x, y) => x % y, a, b)),
    () => (b.v.includes(0) ? a : of(`Math.floor(${a.t} / ${b.t})`, k, (x, y) => Math.floor(x / y), a, b)), () => (b.v.includes(0) ? a : of(`Math.trunc(${a.t} / ${b.t})`, k, (x, y) => Math.trunc(x / y), a, b)),
    () => { const mixed = k === "w" && a.k !== "w" && b.k !== "w"; return of(`Math.min(${a.t}, ${b.t})`, mixed ? "s" : k, Math.min, a, b); },
    () => { const mixed = k === "w" && a.k !== "w" && b.k !== "w"; return of(`Math.max(${a.t}, ${b.t})`, mixed ? "u" : k, Math.max, a, b); },
    () => of(`Math.abs(${a.t})`, a.k, Math.abs, a),
    () => { const c = cond(0); return of(`(${c.t} ? ${a.t} : ${b.t})`, k, (z, x, y) => (z ? x : y), c, a, b); },
    () => of(`(${a.t} >>> ${r(9)})`, "u", () => 0, a), () => of(`(${a.t} | ${b.t})`, "s", (x, y) => x | y, a, b),
    () => of(`asI32(${a.t})`, "s", (x) => Math.min(2 ** 31 - 1, Math.max(-(2 ** 31), x)), a), () => of(`asU32(${a.t})`, "u", (x) => Math.min(2 ** 32 - 1, Math.max(0, x)), a), () => of(`asU8(${a.t})`, "s", (x) => Math.min(255, Math.max(0, x)), a),
  ])();
}
/** Values come from running the text itself, so mistakes above can only skip a program, not hide a difference. */
const clamp = (lo: number, hi: number) => (x: number) => Math.trunc(Math.min(hi, Math.max(lo, x))) || 0;
const run = (t: string) => ARGS.map((row) => Number(new Function("a", "b", "c", "m", "n", "o", "t", "asI32", "asU32", "asU8", `return ${t}`)(...row, clamp(-(2 ** 31), 2 ** 31 - 1), clamp(0, 2 ** 32 - 1), clamp(0, 255))));
/** The compiler computes these itself and sizes them by their value; `Math` and `?:` are left to C. */
const sized = (e: E): E => { const [x = 0] = e.v; const folded = !/\b[abcmnot]\b|Math|\?/.test(e.t); return folded ? { ...e, folded, k: x > 2 ** 32 - 1 || x < -(2 ** 31) ? "w" : x > 2 ** 31 - 1 ? "u" : "s", neg: x < 0 } : { ...e, neg: e.neg && !e.t.startsWith("asU8(") }; };
function expr(d: number): E { for (;;) { const e = make(d); const real = sized({ ...e, v: run(e.t) }); if (fits(real)) return real; } }
let id = 0;
const stmt = (): string => { const e = expr(1 + r(3)), f = expr(r(2)); const v = `v${id++}`, i = index(1 + r(2)), j = index(r(2)); return pick([
  () => `log(\`\${${e.t}} \`);`, () => `log(\`\${${cond(2).t}} \`);`, () => `const ${v} = ${e.t}; log(\`\${${v}} \${${v} < 0} \`);`, () => `const ${v} = ${e.t}; await sleep(ms(1)); log(\`\${${v}} \`);`,
  () => `for (const ${v} of [${e.t}, ${f.t}]) { log(\`\${${v}},\`); }`, () => `log(\`\${T[${i.t}] ?? -1} \${U[${j.t}] ?? ${e.t}} \`);`, () => `const ${v} = U[${j.t}] ?? undefined; log(\`\${${v} ?? ${e.t}} \`);`,
  () => `if (${cond(1).t}) { log("T"); } else { log("F"); }`, () => { functions.push(`function f${v}(${PARAMS}) { if (${cond(0).t}) { return ${f.t}; } return ${e.t}; }`); return `log(\`\${f${v}(a, b, c, m, n, o, t)} \`);`; }, () => `switch (${e.t} + 0) { case ${f.t} + 0: log("="); break; default: log("/"); }`,
])(); };
const PARAMS = "a: u32, b: u32, c: u32, m: i32, n: i32, o: i32, t: u8";
let functions: string[] = []; let same = 0;
for (let n = 0; n < programs; n++) {
  functions = []; let lines = Array.from({ length: 40 }, stmt);
  for (let attempt = 0; attempt < 6; attempt++) {
    const head = `import { asI32, asU32, asU8 } from "@0xp/panio/hal";\nconst T: readonly u8[] = [3, 1, 4, 1, 5]; const U: u32[] = [7, 4000000000, 9];\n${functions.join("\n")}\nasync function all(${PARAMS}): Promise<void> {\n`;
    const source = `${head}${lines.map((line, i) => `log("\\n${i}:"); ${line}`).join("\n")}\n}\nconst program = new Program(board, { state: { n: 2 } });\nprogram.spawn(async () => { ${ARGS.map((row) => `await all(${row.join(", ")});`).join(" ")} });`;
    const result = await compare(`num${process.argv[2]}_${n}_${attempt}`, source, pick(["arduino-nano", "pico"])).catch((e) => `THROWN ${e}`);
    if (result.startsWith("rejected")) {
      const first = head.split("\n").length; const bad = new Set([...result.matchAll(/(?:^rejected: |\| )(\d+):/g)].map((m) => Number(m[1]) - first)); const before = lines.length;
      console.log("REJECTED", result.slice(0, 260), "|", lines[[...bad][0]!]?.slice(0, 160)); lines = lines.filter((_, i) => !bad.has(i)); if (before === lines.length) break; continue;
    }
    if (result.startsWith("same")) same++; else {
      const before = /^ {3}js: (.*)$/m.exec(result)?.[1] ?? ""; const number = Number([...before.matchAll(/\\n(\d+):/g)].at(-1)?.[1] ?? -1); const text = lines[number] ?? "";
      const called = functions.find((f) => text.includes(/function (\w+)/.exec(f)![1]!)) ?? "";
      console.log(`seed ${process.argv[2]} program ${n}.${attempt}: ${result.slice(0, 500)}\n   at: ${text}\n   ${called}`);
    }
    break;
  }
}
console.log(JSON.stringify({ seed: process.argv[2], same, programs }));
