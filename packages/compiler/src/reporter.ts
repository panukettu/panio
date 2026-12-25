import path from "node:path";

import type { Node } from "typescript/ast";
import {
  DiagnosticCategory,
  type Diagnostic as TsDiagnostic,
  flattenDiagnosticMessage,
} from "typescript/async";

import type { Diagnostic, DiagnosticCode, Reporter, Severity } from "./types.ts";

/** `TsDiagnostic` types its category as a plain number. */
const ERROR_CATEGORY: number = DiagnosticCategory.Error;

export interface DiagnosticLog extends Reporter {
  readonly diagnostics: readonly Diagnostic[];
  readonly add: (diagnostic: Diagnostic) => void;
}

function fromNode(
  root: string,
  node: Node,
  severity: Severity,
  code: DiagnosticCode,
  message: string,
): Diagnostic {
  const file = node.getSourceFile();
  const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
  return {
    file: path.relative(root, file.fileName),
    line: line + 1,
    col: character + 1,
    code,
    severity,
    message,
  };
}

function isSame(a: Diagnostic, b: Diagnostic): boolean {
  return a.file === b.file && a.line === b.line && a.col === b.col && a.code === b.code;
}

/** Phases overlap, so a second report of the same code at the same place is dropped. */
export function createLog(root: string): DiagnosticLog {
  const diagnostics: Diagnostic[] = [];
  const add = (diagnostic: Diagnostic): void => {
    if (!diagnostics.some((known) => isSame(known, diagnostic))) {
      diagnostics.push(diagnostic);
    }
  };
  return {
    diagnostics,
    add,
    error: (node, code, message) => {
      add(fromNode(root, node, "error", code, message));
    },
    warn: (node, code, message) => {
      add(fromNode(root, node, "warning", code, message));
    },
  };
}

export function hasErrors(diagnostics: readonly Diagnostic[]): boolean {
  return diagnostics.some(({ severity }) => severity === "error");
}

export function fromTypeScript(root: string, diagnostic: TsDiagnostic): Diagnostic {
  const { fileName, startPosition, category, code } = diagnostic;
  return {
    file: fileName === undefined ? "" : path.relative(root, fileName),
    line: (startPosition?.line ?? 0) + 1,
    col: (startPosition?.character ?? 0) + 1,
    code: `TS${code}`,
    severity: category === ERROR_CATEGORY ? "error" : "warning",
    message: flattenDiagnosticMessage(diagnostic, "\n"),
  };
}
