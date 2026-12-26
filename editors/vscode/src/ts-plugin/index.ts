import path from "node:path";

import type ts from "ts5";

import { isPanioProject } from "../shared/config-reader.ts";
import { enrichCompletions } from "./completions.ts";
import { enrichQuickInfo } from "./hover.ts";
import { createSubsetRules, findUnsupported } from "./subset.ts";
import type { Finding, PluginContext, SubsetRules, TypeScript } from "./types.ts";

interface PluginModules {
  readonly typescript: TypeScript;
}

function isSource(root: string, fileName: string): boolean {
  const [folder] = path.relative(root, fileName).split(/[/\\]/u);
  return folder === "src" && !fileName.endsWith(".d.ts");
}

function toDiagnostic(
  ts: TypeScript,
  file: ts.SourceFile,
  { node, code, message }: Finding,
): ts.Diagnostic {
  const start = node.getStart(file);
  return {
    category: ts.DiagnosticCategory.Error,
    code,
    file,
    start,
    length: node.end - start,
    messageText: message,
    source: "panio",
  };
}

function subsetDiagnostics(
  { ts, languageService, root }: PluginContext,
  rules: SubsetRules,
  fileName: string,
): readonly ts.Diagnostic[] {
  const file = isSource(root, fileName)
    ? languageService.getProgram()?.getSourceFile(fileName)
    : undefined;
  return file === undefined
    ? []
    : findUnsupported(ts, rules, file).map((finding) => toDiagnostic(ts, file, finding));
}

function decorate(context: PluginContext, reportsDiagnostics: () => boolean): ts.LanguageService {
  const { ts, languageService } = context;
  const rules = createSubsetRules(ts);
  return {
    ...languageService,
    getCompletionsAtPosition: (fileName, position, ...options) => {
      const found = languageService.getCompletionsAtPosition(fileName, position, ...options);
      return found && enrichCompletions(context, fileName, position, found);
    },
    getQuickInfoAtPosition: (fileName, position, ...options) => {
      const info = languageService.getQuickInfoAtPosition(fileName, position, ...options);
      return enrichQuickInfo(context, fileName, position, info);
    },
    getSemanticDiagnostics: (fileName) => {
      const diagnostics = languageService.getSemanticDiagnostics(fileName);
      return reportsDiagnostics()
        ? [...diagnostics, ...subsetDiagnostics(context, rules, fileName)]
        : diagnostics;
    },
  };
}

/** `tsserver` calls this once per project. */
export default function init({ typescript }: PluginModules): ts.server.PluginModule {
  let reportsDiagnostics = true;
  let project: ts.server.Project | undefined;
  return {
    create: ({ config, languageService, project: created, serverHost }) => {
      const root = created.getCurrentDirectory();
      const readText = (file: string): string | undefined => serverHost.readFile(file);
      if (!isPanioProject(root, readText)) {
        return languageService;
      }
      project = created;
      reportsDiagnostics = config.diagnostics !== false;
      const context = { ts: typescript, languageService, root, readText };
      return decorate(context, () => reportsDiagnostics);
    },
    onConfigurationChanged: (config) => {
      reportsDiagnostics = config.diagnostics !== false;
      project?.refreshDiagnostics();
    },
  };
}
