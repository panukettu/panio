import * as vscode from "vscode";

import { toProblems, withoutShown } from "./problems.ts";
import type { Diagnostic, Problem, ProjectFiles, ShownDiagnostic } from "./types.ts";

function toDiagnostic(problem: Problem): vscode.Diagnostic {
  const { line, start, end, message, severity, code } = problem;
  const { Error, Warning } = vscode.DiagnosticSeverity;
  const diagnostic = new vscode.Diagnostic(
    new vscode.Range(line, start, line, end),
    message,
    severity === "error" ? Error : Warning,
  );
  diagnostic.code = code;
  diagnostic.source = "panio";
  return diagnostic;
}

function shownIn(uri: vscode.Uri): readonly ShownDiagnostic[] {
  return vscode.languages.getDiagnostics(uri).flatMap(({ code, message, range }) => {
    const { line, character } = range.start;
    return typeof code === "number" ? [{ code, message, line, start: character }] : [];
  });
}

/** Problems from `panio`, without the ones that the TypeScript plugin shows at the moment. */
export class ProblemList {
  readonly #collection = vscode.languages.createDiagnosticCollection("panio");
  /** By file; every project owns the files it reported last. */
  readonly #found = new Map<string, readonly Problem[]>();
  readonly #shown = new Map<string, readonly Problem[]>();
  readonly #files = new Map<string, readonly string[]>();

  publish(project: ProjectFiles, diagnostics: readonly Diagnostic[]): void {
    const byFile = Map.groupBy(toProblems(project, diagnostics), ({ file }) => file);
    const previous = this.#files.get(project.root) ?? [];
    this.#files.set(project.root, [...byFile.keys()]);
    for (const file of new Set([...previous, ...byFile.keys()])) {
      this.#found.set(file, byFile.get(file) ?? []);
      this.refresh(vscode.Uri.file(file));
    }
  }

  /** Setting a collection reports a change too, so an unchanged list is not set again. */
  refresh(uri: vscode.Uri): void {
    const found = this.#found.get(uri.fsPath);
    if (found === undefined) {
      return;
    }
    const shown = withoutShown(found, shownIn(uri));
    const before = this.#shown.get(uri.fsPath) ?? [];
    if (shown.length !== before.length || shown.some((problem) => !before.includes(problem))) {
      this.#shown.set(uri.fsPath, shown);
      this.#collection.set(uri, shown.map(toDiagnostic));
    }
  }

  dispose(): void {
    this.#collection.dispose();
  }
}
