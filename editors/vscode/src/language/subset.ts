import path from "node:path";

import ts from "ts5";

import { PLUGIN_CODES, pluginMessage } from "../shared/plugin-codes.ts";
import { descendants, parseFile } from "./ast.ts";
import type { Binding, Finding, SubsetRule, SubsetRules, SyntaxFinding } from "./types.ts";

const DYNAMIC_CLASSES = new Set(["Array", "Map", "Set", "WeakMap", "WeakSet"]);
const DYNAMIC_CODE = new Set(["eval", "Function"]);

function reject(code: number, name: string, message: string): SubsetRule {
  return (node) => ({ node, code, message: pluginMessage(name, message) });
}

function unsupported(code: number, syntax: string): SubsetRule {
  return reject(code, "UNSUPPORTED", `${syntax} cannot be compiled for a microcontroller`);
}

function onPart(rule: SubsetRule, select: (node: ts.Node) => ts.Node | undefined): SubsetRule {
  return (node) => {
    const part = select(node);
    return part && rule(part);
  };
}

function isBinding(node: ts.Node): node is Binding {
  return (
    ts.isImportSpecifier(node) ||
    ts.isImportClause(node) ||
    ts.isVariableDeclaration(node) ||
    ts.isBindingElement(node) ||
    ts.isParameter(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node)
  );
}

/** Without types, a name that is declared anywhere in the file counts as the file's own. */
function isDeclared(file: ts.SourceFile, name: string): boolean {
  return descendants(file).some((node) => {
    const declared = isBinding(node) ? node.name : undefined;
    return declared !== undefined && ts.isIdentifier(declared) && declared.text === name;
  });
}

/** Whether `node` is the `new Array<T>(length)` in `new Array<T>(length).fill(value)`. */
function isFilledArray({ parent }: ts.NewExpression): boolean {
  return (
    ts.isPropertyAccessExpression(parent) &&
    parent.name.text === "fill" &&
    ts.isCallExpression(parent.parent) &&
    parent.parent.expression === parent
  );
}

function globalCallee(node: ts.Node): string | undefined {
  const isCall = ts.isCallExpression(node) || ts.isNewExpression(node);
  if (!isCall || !ts.isIdentifier(node.expression)) {
    return undefined;
  }
  const { text } = node.expression;
  const isKnown = DYNAMIC_CODE.has(text) || DYNAMIC_CLASSES.has(text);
  return isKnown && !isDeclared(node.getSourceFile(), text) ? text : undefined;
}

function checkCallee(node: ts.Node): Finding | undefined {
  const name = globalCallee(node);
  if (name === undefined) {
    return undefined;
  }
  if (DYNAMIC_CODE.has(name)) {
    const message = `\`${name}\` cannot run on the device`;
    return reject(PLUGIN_CODES.dynamicCode, "DYNAMIC_CODE", message)(node);
  }
  if (!ts.isNewExpression(node) || (name === "Array" && isFilledArray(node))) {
    return undefined;
  }
  const message = `\`new ${name}\` allocates on the heap; all memory must be static`;
  return reject(PLUGIN_CODES.dynamicAlloc, "DYNAMIC_ALLOC", message)(node);
}

function varList(node: ts.Node): ts.Node | undefined {
  const isVar = ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0;
  return isVar ? node : undefined;
}

function defaultImportName(node: ts.Node): ts.Node | undefined {
  return ts.isImportClause(node) ? node.name : undefined;
}

function exceptionRules(): readonly [ts.SyntaxKind, SubsetRule][] {
  const { SyntaxKind } = ts;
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

function syntaxRules(): readonly [ts.SyntaxKind, SubsetRule][] {
  const { SyntaxKind } = ts;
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

const SUBSET_RULES: SubsetRules = new Map([
  ...exceptionRules(),
  ...syntaxRules(),
  [
    ts.SyntaxKind.AnyKeyword,
    reject(PLUGIN_CODES.any, "ANY_TYPE", "`any` hides the size of a value; use a sized type"),
  ],
  [
    ts.SyntaxKind.DeleteExpression,
    reject(PLUGIN_CODES.delete, "DYNAMIC_DELETE", "objects have a fixed layout"),
  ],
  [
    ts.SyntaxKind.VariableDeclarationList,
    onPart(
      reject(PLUGIN_CODES.var, "UNSUPPORTED", "`var` is not supported; use `const` or `let`"),
      varList,
    ),
  ],
  [
    ts.SyntaxKind.ImportClause,
    onPart(
      reject(
        PLUGIN_CODES.defaultImport,
        "UNSUPPORTED",
        "default imports are not supported; import by name",
      ),
      defaultImportName,
    ),
  ],
  [ts.SyntaxKind.CallExpression, checkCallee],
  [ts.SyntaxKind.NewExpression, checkCallee],
]);

export function isSourceFile(root: string, fileName: string): boolean {
  const [folder] = path.relative(root, fileName).split(/[/\\]/u);
  return folder === "src" && !fileName.endsWith(".d.ts");
}

function toSyntaxFinding(file: ts.SourceFile, { node, code, message }: Finding): SyntaxFinding {
  const startPos = node.getStart(file);
  const start = file.getLineAndCharacterOfPosition(startPos);
  const end = file.getLineAndCharacterOfPosition(node.end);
  return {
    line: start.line,
    start: start.character,
    endLine: end.line,
    end: end.character,
    code,
    message,
  };
}

export function diagnoseSource(
  root: string,
  fileName: string,
  text: string,
): readonly SyntaxFinding[] {
  if (!isSourceFile(root, fileName)) {
    return [];
  }
  const file = parseFile(fileName, text);
  return descendants(file).flatMap((node) => {
    const finding = SUBSET_RULES.get(node.kind)?.(node);
    return finding === undefined ? [] : [toSyntaxFinding(file, finding)];
  });
}
