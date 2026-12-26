import path from "node:path";

import { isPluginCode, pluginMessage } from "../shared/plugin-codes.ts";
import type { Diagnostic, Problem, ProjectFiles, ShownDiagnostic } from "./types.ts";

const TOKEN = /^(?:[\w$]+|"[^"]*"|'[^']*'|`[^`]*`)/u;

/** One character where there is no word or string, so that the problem stays visible. */
function tokenLength(text: string): number {
  return TOKEN.exec(text)?.[0].length ?? 1;
}

function toProblem(
  { root, configFile, readText }: ProjectFiles,
  { file, line, col, code, severity, message }: Diagnostic,
): Problem {
  const absolute = file === "" ? configFile : path.join(root, file);
  const text = readText(absolute)?.split("\n")[line - 1] ?? "";
  const start = col - 1;
  const end = start + tokenLength(text.slice(start));
  return { file: absolute, line: line - 1, start, end, code, severity, message };
}

export function toProblems(
  project: ProjectFiles,
  diagnostics: readonly Diagnostic[],
): readonly Problem[] {
  return diagnostics.map((diagnostic) => toProblem(project, diagnostic));
}

function isSame({ line, start, code }: Problem, other: ShownDiagnostic): boolean {
  if (other.line !== line) {
    return false;
  }
  return isPluginCode(other.code)
    ? other.start === start && other.message.startsWith(pluginMessage(code, ""))
    : code === `TS${other.code}`;
}

/** Drops what TypeScript or its plugin reports at the same place. */
export function withoutShown(
  problems: readonly Problem[],
  shown: readonly ShownDiagnostic[],
): readonly Problem[] {
  return problems.filter((problem) => !shown.some((other) => isSame(problem, other)));
}
