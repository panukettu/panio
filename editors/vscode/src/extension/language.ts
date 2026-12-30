import * as vscode from "vscode";

import { completeAt } from "../language/completions.ts";
import { hoverAt } from "../language/hover.ts";
import { diagnoseSource } from "../language/subset.ts";
import type {
  CompletionCandidate,
  LanguageDocument,
  SourceParser,
  SyntaxFinding,
} from "../language/types.ts";
import type { Projects } from "./projects.ts";
import { TsrsClient } from "./tsrs-client.ts";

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
  readonly #tokens = new Map<string, number>();
  readonly #projects: Projects;
  readonly #parser: SourceParser;
  #disposed = false;

  constructor(projects: Projects, parser: SourceParser) {
    this.#projects = projects;
    this.#parser = parser;
  }

  async inspect(document: vscode.TextDocument): Promise<void> {
    const key = document.uri.toString();
    const token = this.#bump(key);
    const { version } = document;
    const root = this.#projects.containingFirmware(document.fileName);
    if (root === undefined || !isLiveEnabled(document.uri)) {
      this.#collection.delete(document.uri);
      return;
    }
    const findings = await diagnoseSource(
      root,
      document.fileName,
      document.getText(),
      this.#parser,
    );
    if (this.#disposed || this.#tokens.get(key) !== token || document.version !== version) {
      return;
    }
    this.#collection.set(document.uri, findings.map(toDiagnostic));
  }

  clear(uri: vscode.Uri): void {
    this.#bump(uri.toString());
    this.#collection.delete(uri);
  }

  refreshAll(): void {
    this.#collection.clear();
    for (const key of this.#tokens.keys()) {
      this.#bump(key);
    }
    for (const document of vscode.workspace.textDocuments) {
      void this.inspect(document);
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#tokens.clear();
    this.#collection.dispose();
  }

  #bump(key: string): number {
    const next = (this.#tokens.get(key) ?? 0) + 1;
    this.#tokens.set(key, next);
    return next;
  }
}

function createCompletionProvider(
  projects: Projects,
  parser: SourceParser,
): vscode.CompletionItemProvider {
  return {
    provideCompletionItems: async (document, position) => {
      const target = toDocument(projects, document);
      if (target === undefined) {
        return undefined;
      }
      const items = await completeAt(target, document.offsetAt(position), parser);
      return items.length === 0 ? undefined : items.map(toCompletionItem);
    },
  };
}

function createHoverProvider(projects: Projects, parser: SourceParser): vscode.HoverProvider {
  return {
    provideHover: async (document, position) => {
      const target = toDocument(projects, document);
      if (target === undefined) {
        return undefined;
      }
      const card = await hoverAt(target, document.offsetAt(position), parser);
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

/** Registers TS7/tsrs completion, hover, and live syntax diagnostic providers. */
export function registerLanguageFeatures(projects: Projects): readonly vscode.Disposable[] {
  const client = new TsrsClient(() => projects.roots);
  const live = new LiveDiagnostics(projects, client);
  return [
    client,
    live,
    client.onDidReady(() => live.refreshAll()),
    vscode.languages.registerCompletionItemProvider(
      SELECTOR,
      createCompletionProvider(projects, client),
      ...TRIGGERS,
    ),
    vscode.languages.registerHoverProvider(SELECTOR, createHoverProvider(projects, client)),
    vscode.workspace.onDidOpenTextDocument((document) => void live.inspect(document)),
    vscode.workspace.onDidChangeTextDocument(({ document }) => void live.inspect(document)),
    vscode.workspace.onDidCloseTextDocument(({ uri }) => live.clear(uri)),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`panio.${LIVE_DIAGNOSTICS_SETTING}`)) {
        live.refreshAll();
      }
    }),
    projects.onDidChange(() => live.refreshAll()),
  ];
}
