import { EM_XTENSA, type ElfSymbol, readSymbols } from "./elf.ts";
import type { LinkPart } from "./map.ts";
import { run } from "./process.ts";

interface FunctionRange {
  readonly symbol: ElfSymbol;
  readonly part: LinkPart;
  readonly step: number;
}

function addresses({ symbol, step, part }: FunctionRange) {
  return Array.from({ length: Math.ceil(Math.min(symbol.bytes, part.flashBytes) / step) }, (_, i) =>
    (symbol.address + i * step).toString(16),
  );
}

/** The assembler can relax instructions differently with debug information.
 * Only the ordinary link determines the byte budget of each function. */
function divide({ symbol, part, step }: FunctionRange, frames: Iterator<string, undefined>) {
  const counts = new Map<string, number>();
  const limit = Math.min(symbol.bytes, part.flashBytes);
  for (let at = 0; at < limit; at += step) {
    const frame = frames.next().value;
    const inner = frame?.split("\n", 1)[0];
    const name = inner && inner !== "??" ? inner : symbol.name;
    counts.set(name, (counts.get(name) ?? 0) + Math.min(step, limit - at));
  }
  if (limit < part.flashBytes) {
    counts.set(symbol.name, (counts.get(symbol.name) ?? 0) + part.flashBytes - limit);
  }
  return Array.from(counts, ([name, bytes]) => ({
    ...part,
    symbol: name,
    owner: name.split(/[.$]/u)[0],
    flashBytes: bytes,
    sramBytes: part.sramBytes ? bytes : 0,
  }));
}

async function functionRanges(parts: LinkPart[], elf: string) {
  const file = await Bun.file(elf).bytes();
  const machine = new DataView(file.buffer, file.byteOffset).getUint16(18, true);
  const symbols = new Map(
    readSymbols(file, machine)
      .filter((s) => s.isFunction)
      .map((s) => [s.name, s]),
  );
  const functions: FunctionRange[] = [];
  const other: LinkPart[] = [];
  for (const part of parts) {
    const symbol = part.origin === "app" && part.symbol && symbols.get(part.symbol);
    if (symbol) {
      functions.push({ part, symbol, step: machine === EM_XTENSA ? 1 : 2 });
    } else {
      other.push(part);
    }
  }
  return { other, functions };
}

export async function splitInline(parts: LinkPart[], elf: string, compiler: string) {
  const { other, functions } = await functionRanges(parts, elf);
  const input = `${functions.flatMap(addresses).join("\n")}\n`;
  const output = await run([compiler.replace(/gcc$/u, "addr2line"), "-afi", "-e", elf], input);
  const frames = output
    .split(/^0x[\da-f]+\n/gmu)
    .slice(1)
    .values();
  return [...other, ...functions.flatMap((fn) => divide(fn, frames))];
}
