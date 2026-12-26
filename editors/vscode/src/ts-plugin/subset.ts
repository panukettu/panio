import type ts from "ts5";

import { PLUGIN_CODES, pluginMessage } from "../shared/plugin-codes.ts";
import { descendants } from "./nodes.ts";
import type { Finding, SubsetRule, SubsetRules, TypeScript } from "./types.ts";

const DYNAMIC_CLASSES = new Set(["Map", "Set", "WeakMap", "WeakSet"]);
const DYNAMIC_CODE = new Set(["eval", "Function"]);

function reject(code: number, name: string, message: string): SubsetRule {
  return (node) => ({ node, code, message: pluginMessage(name, message) });
}

function unsupported(code: number, syntax: string): SubsetRule {
  return reject(code, "UNSUPPORTED", `${syntax} cannot be compiled for a microcontroller`);
}

/** Applies `rule` to the part of a node that `select` picks. */
function onPart(rule: SubsetRule, select: (node: ts.Node) => ts.Node | undefined): SubsetRule {
  return (node) => {
    const part = select(node);
    return part && rule(part);
  };
}

/** Without types, a name that a declaration in the file mentions counts as the file's own. */
function isDeclared(ts: TypeScript, file: ts.SourceFile, name: string): boolean {
  const { SyntaxKind } = ts;
  const declarations = [
    SyntaxKind.ImportSpecifier,
    SyntaxKind.ImportClause,
    SyntaxKind.VariableDeclaration,
    SyntaxKind.BindingElement,
    SyntaxKind.Parameter,
    SyntaxKind.FunctionDeclaration,
    SyntaxKind.ClassDeclaration,
  ];
  return descendants(ts, file).some(
    (node) =>
      ts.isIdentifier(node) && node.text === name && declarations.includes(node.parent.kind),
  );
}

function globalCallee(ts: TypeScript, node: ts.Node): string | undefined {
  const isCall = ts.isCallExpression(node) || ts.isNewExpression(node);
  if (!isCall || !ts.isIdentifier(node.expression)) {
    return undefined;
  }
  const { text } = node.expression;
  const isKnown = DYNAMIC_CODE.has(text) || DYNAMIC_CLASSES.has(text);
  return isKnown && !isDeclared(ts, node.getSourceFile(), text) ? text : undefined;
}

function checkCallee(ts: TypeScript, node: ts.Node): Finding | undefined {
  const name = globalCallee(ts, node);
  if (name === undefined) {
    return undefined;
  }
  if (DYNAMIC_CODE.has(name)) {
    const message = `\`${name}\` cannot run on the device`;
    return reject(PLUGIN_CODES.dynamicCode, "DYNAMIC_CODE", message)(node);
  }
  const message = `\`new ${name}\` allocates on the heap; all memory must be static`;
  return ts.isNewExpression(node)
    ? reject(PLUGIN_CODES.dynamicAlloc, "DYNAMIC_ALLOC", message)(node)
    : undefined;
}

function varList(ts: TypeScript, node: ts.Node): ts.Node | undefined {
  const isVar = ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0;
  return isVar ? node : undefined;
}

function defaultImportName(ts: TypeScript, node: ts.Node): ts.Node | undefined {
  return ts.isImportClause(node) ? node.name : undefined;
}

function exceptionRules({ SyntaxKind }: TypeScript): readonly [ts.SyntaxKind, SubsetRule][] {
  const { exception } = PLUGIN_CODES;
  return [
    [
      SyntaxKind.TryStatement,
      reject(exception, "EXCEPTION", "exceptions are not supported; return a `Result`"),
    ],
    [
      SyntaxKind.ThrowStatement,
      reject(exception, "EXCEPTION", "`throw` is not supported; return `err(...)`"),
    ],
  ];
}

function syntaxRules({ SyntaxKind }: TypeScript): readonly [ts.SyntaxKind, SubsetRule][] {
  return [
    [SyntaxKind.ClassDeclaration, unsupported(PLUGIN_CODES.class, "`class`")],
    [SyntaxKind.ClassExpression, unsupported(PLUGIN_CODES.class, "`class`")],
    [SyntaxKind.EnumDeclaration, unsupported(PLUGIN_CODES.enum, "`enum`")],
    [SyntaxKind.ForInStatement, unsupported(PLUGIN_CODES.forIn, "`for...in`")],
    [SyntaxKind.LabeledStatement, unsupported(PLUGIN_CODES.label, "a labeled statement")],
    [SyntaxKind.WithStatement, unsupported(PLUGIN_CODES.with, "`with`")],
    [SyntaxKind.YieldExpression, unsupported(PLUGIN_CODES.yield, "`yield`")],
    [SyntaxKind.ThisKeyword, unsupported(PLUGIN_CODES.this, "`this`")],
    [SyntaxKind.RegularExpressionLiteral, unsupported(PLUGIN_CODES.regex, "a regular expression")],
    [SyntaxKind.BigIntLiteral, unsupported(PLUGIN_CODES.bigint, "`bigint`")],
    [
      SyntaxKind.TaggedTemplateExpression,
      unsupported(PLUGIN_CODES.taggedTemplate, "a tagged template"),
    ],
    [SyntaxKind.NamespaceImport, unsupported(PLUGIN_CODES.namespaceImport, "`import * as`")],
    [SyntaxKind.ExportAssignment, unsupported(PLUGIN_CODES.defaultExport, "`export default`")],
  ];
}

/** Mirrors `packages/compiler/src/analysis/subset.ts`, as far as it needs no types. */
export function createSubsetRules(ts: TypeScript): SubsetRules {
  const { SyntaxKind } = ts;
  const rejectVar = reject(
    PLUGIN_CODES.var,
    "UNSUPPORTED",
    "`var` is not supported; use `const` or `let`",
  );
  const rejectDefaultImport = reject(
    PLUGIN_CODES.defaultImport,
    "UNSUPPORTED",
    "default imports are not supported; import by name",
  );
  const checkCall: SubsetRule = (node) => checkCallee(ts, node);
  return new Map([
    ...exceptionRules(ts),
    ...syntaxRules(ts),
    [
      SyntaxKind.AnyKeyword,
      reject(PLUGIN_CODES.any, "ANY_TYPE", "`any` hides the size of a value; use a sized type"),
    ],
    [
      SyntaxKind.DeleteExpression,
      reject(PLUGIN_CODES.delete, "DYNAMIC_DELETE", "objects have a fixed layout"),
    ],
    [SyntaxKind.VariableDeclarationList, onPart(rejectVar, (node) => varList(ts, node))],
    [SyntaxKind.ImportClause, onPart(rejectDefaultImport, (node) => defaultImportName(ts, node))],
    [SyntaxKind.CallExpression, checkCall],
    [SyntaxKind.NewExpression, checkCall],
  ]);
}

export function findUnsupported(
  ts: TypeScript,
  rules: SubsetRules,
  file: ts.SourceFile,
): readonly Finding[] {
  return descendants(ts, file).flatMap((node) => rules.get(node.kind)?.(node) ?? []);
}
