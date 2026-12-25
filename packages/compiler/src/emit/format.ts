const INDENT = "  ";

function braceBalance(line: string): number {
  const code = line.replaceAll(/"(?:[^"\\]|\\.)*"/gu, "");
  return code.split("{").length - code.split("}").length;
}

/** Indents statements by their braces; one line holds at most one opening or closing brace. */
export function indent(lines: readonly string[]): readonly string[] {
  let depth = 0;
  return lines.map((line) => {
    const level = line.startsWith("}") ? depth - 1 : depth;
    depth += braceBalance(line);
    return `${INDENT.repeat(Math.max(0, level))}${line}`;
  });
}

export function defineFunction(signature: string, body: readonly string[]): readonly string[] {
  return ["", ...indent([`${signature} {`, ...body, "}"])];
}

/** A designated initializer, e.g. `{.pin = 25, .active_low = false}`. */
export function initializer(fields: Readonly<Record<string, string | number | boolean>>): string {
  const parts = Object.entries(fields).map(([name, value]) => `.${name} = ${String(value)}`);
  return `{${parts.join(", ")}}`;
}
