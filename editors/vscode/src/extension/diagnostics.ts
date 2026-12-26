import { isDeepStrictEqual } from "node:util";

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

function isEdited({ fsPath }: vscode.Uri): boolean {
  return vscode.workspace.textDocuments.some(
    ({ isDirty, uri }) => isDirty && uri.fsPath === fsPath,
  );
}

/** Problems from `panio`, without the ones that TypeScript or its plugin shows at the moment. */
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
      this.#update(vscode.Uri.file(file), byFile.get(file) ?? []);
    }
  }

  refresh(uri: vscode.Uri): void {
    const found = this.#found.get(uri.fsPath);
    if (found !== undefined) {
      this.#update(uri, found);
    }
  }

  forget(root: string): void {
    for (const file of this.#files.get(root) ?? []) {
      this.#found.delete(file);
      this.#shown.delete(file);
      this.#collection.delete(vscode.Uri.file(file));
    }
    this.#files.delete(root);
  }

  dispose(): void {
    this.#collection.dispose();
  }

  /** Problems are those of the saved text, so what is hidden stays hidden while it is edited. */
  #hidden(uri: vscode.Uri): readonly Problem[] {
    const shown = this.#shown.get(uri.fsPath) ?? [];
    const found = isEdited(uri) ? (this.#found.get(uri.fsPath) ?? []) : [];
    return found.filter((problem) => !shown.includes(problem));
  }

  /** Setting a collection reports a change too, so an unchanged list is not set again. */
  #update(uri: vscode.Uri, found: readonly Problem[]): void {
    const hidden = this.#hidden(uri);
    const shown = withoutShown(found, shownIn(uri)).filter(
      (problem) => !hidden.some((other) => isDeepStrictEqual(other, problem)),
    );
    const before = this.#shown.get(uri.fsPath) ?? [];
    this.#found.set(uri.fsPath, found);
    if (shown.length !== before.length || shown.some((problem) => !before.includes(problem))) {
      this.#shown.set(uri.fsPath, shown);
      this.#collection.set(uri, shown.map(toDiagnostic));
    }
  }
}
