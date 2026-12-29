import * as vscode from "vscode";

import { completeAt } from "../language/completions.ts";
import { hoverAt } from "../language/hover.ts";
import { diagnoseSource } from "../language/subset.ts";
import type { CompletionCandidate, LanguageDocument, SyntaxFinding } from "../language/types.ts";
import type { Projects } from "./projects.ts";

const SELECTOR: readonly vscode.DocumentFilter[] = [
  { scheme: "file", language: "typescript" },
  { scheme: "file", language: "json" },
];
const TRIGGERS = [".", '"', "'"];
const LIVE_DIAGNOSTICS_SETTING = "liveDiagnostics";

function toDocument(
  projects: Projects,
  document: vscode.TextDocument,
): LanguageDocument | undefined {
  const root = projects.containingFirmware(document.fileName);
  if (root === undefined) {
    return undefined;
  }
  return {
    fileName: document.fileName,
    text: document.getText(),
    root,
    readText: projects.files(root).readText,
  };
}

function toCompletionItem({
  label,
  description,
  documentation,
  sortText,
  kind,
}: CompletionCandidate): vscode.CompletionItem {
  const itemKind =
    kind === "board" ? vscode.CompletionItemKind.Value : vscode.CompletionItemKind.Property;
  const item = new vscode.CompletionItem({ label, description }, itemKind);
  item.documentation = new vscode.MarkdownString(documentation);
  if (sortText !== undefined) {
    item.sortText = sortText;
  }
  return item;
}

function toDiagnostic({
  line,
  start,
  endLine,
  end,
  code,
  message,
}: SyntaxFinding): vscode.Diagnostic {
  const range = new vscode.Range(line, start, endLine, end);
  const diagnostic = new vscode.Diagnostic(range, message, vscode.DiagnosticSeverity.Error);
  diagnostic.code = code;
  diagnostic.source = "panio";
  return diagnostic;
}

function isLiveEnabled(uri: vscode.Uri): boolean {
  return vscode.workspace.getConfiguration("panio", uri).get(LIVE_DIAGNOSTICS_SETTING, true);
}

export class LiveDiagnostics {
  readonly #collection = vscode.languages.createDiagnosticCollection("panio-syntax");
  readonly #projects: Projects;

  constructor(projects: Projects) {
    this.#projects = projects;
  }

  inspect(document: vscode.TextDocument): void {
    const root = this.#projects.containingFirmware(document.fileName);
    if (root === undefined || !isLiveEnabled(document.uri)) {
      this.#collection.delete(document.uri);
      return;
    }
    const findings = diagnoseSource(root, document.fileName, document.getText());
    this.#collection.set(document.uri, findings.map(toDiagnostic));
  }

  clear(uri: vscode.Uri): void {
    this.#collection.delete(uri);
  }

  refreshAll(): void {
    this.#collection.clear();
    for (const document of vscode.workspace.textDocuments) {
      this.inspect(document);
    }
  }

  dispose(): void {
    this.#collection.dispose();
  }
}

function createCompletionProvider(projects: Projects): vscode.CompletionItemProvider {
  return {
    provideCompletionItems: (document, position) => {
      const target = toDocument(projects, document);
      if (target === undefined) {
        return undefined;
      }
      const items = completeAt(target, document.offsetAt(position));
      return items.length === 0 ? undefined : items.map(toCompletionItem);
    },
  };
}

function createHoverProvider(projects: Projects): vscode.HoverProvider {
  return {
    provideHover: (document, position) => {
      const target = toDocument(projects, document);
      if (target === undefined) {
        return undefined;
      }
      const card = hoverAt(target, document.offsetAt(position));
      if (card === undefined) {
        return undefined;
      }
      const range = new vscode.Range(
        document.positionAt(card.start),
        document.positionAt(card.end),
      );
      return new vscode.Hover(new vscode.MarkdownString(card.text), range);
    },
  };
}

/** Registers TS7-compatible completion, hover, and live syntax diagnostic providers. */
export function registerLanguageFeatures(projects: Projects): readonly vscode.Disposable[] {
  const live = new LiveDiagnostics(projects);
  return [
    live,
    vscode.languages.registerCompletionItemProvider(
      SELECTOR,
      createCompletionProvider(projects),
      ...TRIGGERS,
    ),
    vscode.languages.registerHoverProvider(SELECTOR, createHoverProvider(projects)),
    vscode.workspace.onDidOpenTextDocument((document) => live.inspect(document)),
    vscode.workspace.onDidChangeTextDocument(({ document }) => live.inspect(document)),
    vscode.workspace.onDidCloseTextDocument(({ uri }) => live.clear(uri)),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`panio.${LIVE_DIAGNOSTICS_SETTING}`)) {
        live.refreshAll();
      }
    }),
    projects.onDidChange(() => live.refreshAll()),
  ];
}
