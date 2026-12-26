import path from "node:path";

import { isPluginCode, pluginMessage } from "../shared/plugin-codes.ts";
import type { Diagnostic, Problem, ProjectFiles, ShownDiagnostic } from "./types.ts";

const TYPESCRIPT_CODE = /^TS\d+$/u;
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

/** VS Code reports TypeScript's own errors already. */
export function toProblems(
  project: ProjectFiles,
  diagnostics: readonly Diagnostic[],
): readonly Problem[] {
  return diagnostics
    .filter(({ code }) => !TYPESCRIPT_CODE.test(code))
    .map((diagnostic) => toProblem(project, diagnostic));
}

/** Drops what the TypeScript plugin reports at the same place. */
export function withoutShown(
  problems: readonly Problem[],
  shown: readonly ShownDiagnostic[],
): readonly Problem[] {
  const own = shown.filter(({ code }) => isPluginCode(code));
  return problems.filter(
    ({ line, start, code }) =>
      !own.some(
        (other) =>
          other.line === line &&
          other.start === start &&
          other.message.startsWith(pluginMessage(code, "")),
      ),
  );
}
