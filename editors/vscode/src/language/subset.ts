import path from "node:path";

import {
  type EnumDeclaration,
  type NewExpression,
  type Node,
  NodeFlags,
  type SourceFile,
  SyntaxKind,
  isBindingElement,
  isBlock,
  isCallExpression,
  isCaseOrDefaultClause,
  isClassDeclaration,
  isEnumDeclaration,
  isFunctionDeclaration,
  isIdentifier,
  isImportClause,
  isImportSpecifier,
  isNewExpression,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isSourceFile as isAstSourceFile,
  isVariableDeclaration,
  isVariableDeclarationList,
} from "tsrs/ast";

import { PLUGIN_CODES, pluginMessage } from "../shared/plugin-codes.ts";
import { descendants } from "./ast.ts";
import type {
  Binding,
  Finding,
  SourceParser,
  SubsetRule,
  SubsetRules,
  SyntaxFinding,
} from "./types.ts";

const DYNAMIC_CLASSES = new Set(["Array", "Map", "Set", "WeakMap", "WeakSet"]);
const WRAPPER_CLASSES = new Set(["String", "Number", "Boolean"]);
const DYNAMIC_CODE = new Set(["eval", "Function"]);

function reject(code: number, name: string, message: string): SubsetRule {
  return (node) => ({ node, code, message: pluginMessage(name, message) });
}

function unsupported(code: number, syntax: string): SubsetRule {
  return reject(code, "UNSUPPORTED", `${syntax} cannot be compiled for a microcontroller`);
}

function onPart(rule: SubsetRule, select: (node: Node) => Node | undefined): SubsetRule {
  return (node) => {
    const part = select(node);
    return part && rule(part);
  };
}

function isBinding(node: Node): node is Binding {
  return (
    isImportSpecifier(node) ||
    isImportClause(node) ||
    isVariableDeclaration(node) ||
    isBindingElement(node) ||
    isParameterDeclaration(node) ||
    isFunctionDeclaration(node) ||
    isClassDeclaration(node) ||
    isEnumDeclaration(node)
  );
}

/** Without types, a name that is declared anywhere in the file counts as the file's own. */
function isDeclared(file: SourceFile, name: string): boolean {
  return descendants(file).some((node) => {
    const declared = isBinding(node) ? node.name : undefined;
    return declared !== undefined && isIdentifier(declared) && declared.text === name;
  });
}

/** Whether `node` is the `new Array<T>(length)` in `new Array<T>(length).fill(value)`. */
function isFilledArray({ parent }: NewExpression): boolean {
  const grandParent: Node | undefined = parent.parent;
  return (
    isPropertyAccessExpression(parent) &&
    parent.name.text === "fill" &&
    grandParent !== undefined &&
    isCallExpression(grandParent) &&
    grandParent.expression === parent
  );
}

function globalCallee(node: Node): string | undefined {
  const isCall = isCallExpression(node) || isNewExpression(node);
  if (!isCall || !isIdentifier(node.expression)) {
    return undefined;
  }
  const { text } = node.expression;
  const isKnown = DYNAMIC_CODE.has(text) || DYNAMIC_CLASSES.has(text) || WRAPPER_CLASSES.has(text);
  return isKnown && !isDeclared(node.getSourceFile(), text) ? text : undefined;
}

function rejectNew(node: Node, name: string): Finding | undefined {
  if (WRAPPER_CLASSES.has(name)) {
    const message = `\`new ${name}\` creates a boxed object; call \`${name}(...)\` without \`new\``;
    return reject(PLUGIN_CODES.dynamicAlloc, "UNSUPPORTED", message)(node);
  }
  const message = `\`new ${name}\` allocates on the heap; all memory must be static`;
  return reject(PLUGIN_CODES.dynamicAlloc, "DYNAMIC_ALLOC", message)(node);
}

function checkCallee(node: Node): Finding | undefined {
  const name = globalCallee(node);
  if (name === undefined) {
    return undefined;
  }
  if (DYNAMIC_CODE.has(name)) {
    const message = `\`${name}\` cannot run on the device`;
    return reject(PLUGIN_CODES.dynamicCode, "DYNAMIC_CODE", message)(node);
  }
  if (!isNewExpression(node) || (name === "Array" && isFilledArray(node))) {
    return undefined;
  }
  return rejectNew(node, name);
}

function isMergedEnum(node: EnumDeclaration): boolean {
  const { parent } = node;
  const statements =
    isAstSourceFile(parent) || isBlock(parent) || isCaseOrDefaultClause(parent)
      ? [...parent.statements]
      : [];
  const prior = statements.slice(0, Math.max(0, statements.indexOf(node)));
  return prior.some((stmt) => isEnumDeclaration(stmt) && stmt.name.text === node.name.text);
}

function checkEnum(node: Node): Finding | undefined {
  if (!isEnumDeclaration(node)) {
    return undefined;
  }
  const isDeclare = node.getModifiers()?.some(({ kind }) => kind === SyntaxKind.DeclareKeyword);
  if (isDeclare === true) {
    return reject(PLUGIN_CODES.class, "UNSUPPORTED", "`declare enum` is not supported")(node);
  }
  if (isMergedEnum(node)) {
    const message = "merged `enum` declarations are not supported";
    return reject(PLUGIN_CODES.class, "UNSUPPORTED", message)(node);
  }
  return undefined;
}

function varList(node: Node): Node | undefined {
  const isVar = isVariableDeclarationList(node) && (node.flags & NodeFlags.BlockScoped) === 0;
  return isVar ? node : undefined;
}

function defaultImportName(node: Node): Node | undefined {
  return isImportClause(node) ? node.name : undefined;
}

function exceptionRules(): readonly [SyntaxKind, SubsetRule][] {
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

function syntaxRules(): readonly [SyntaxKind, SubsetRule][] {
  return [
    [SyntaxKind.ClassDeclaration, unsupported(PLUGIN_CODES.class, "`class`")],
    [SyntaxKind.ClassExpression, unsupported(PLUGIN_CODES.class, "`class`")],
    [SyntaxKind.ForInStatement, unsupported(PLUGIN_CODES.forIn, "`for...in`")],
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
    SyntaxKind.AnyKeyword,
    reject(PLUGIN_CODES.any, "ANY_TYPE", "`any` hides the size of a value; use a sized type"),
  ],
  [
    SyntaxKind.DeleteExpression,
    reject(PLUGIN_CODES.delete, "DYNAMIC_DELETE", "objects have a fixed layout"),
  ],
  [
    SyntaxKind.VariableDeclarationList,
    onPart(
      reject(PLUGIN_CODES.var, "UNSUPPORTED", "`var` is not supported; use `const` or `let`"),
      varList,
    ),
  ],
  [
    SyntaxKind.ImportClause,
    onPart(
      reject(
        PLUGIN_CODES.defaultImport,
        "UNSUPPORTED",
        "default imports are not supported; import by name",
      ),
      defaultImportName,
    ),
  ],
  [SyntaxKind.CallExpression, checkCallee],
  [SyntaxKind.NewExpression, checkCallee],
  [SyntaxKind.EnumDeclaration, checkEnum],
]);

export function isSourceFile(root: string, fileName: string): boolean {
  const [folder] = path.relative(root, fileName).split(/[/\\]/u);
  return folder === "src" && !fileName.endsWith(".d.ts");
}

function toSyntaxFinding(file: SourceFile, { node, code, message }: Finding): SyntaxFinding {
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

export function diagnoseFile(file: SourceFile): readonly SyntaxFinding[] {
  return descendants(file).flatMap((node) => {
    const finding = SUBSET_RULES.get(node.kind)?.(node);
    return finding === undefined ? [] : [toSyntaxFinding(file, finding)];
  });
}

export async function diagnoseSource(
  root: string,
  fileName: string,
  text: string,
  parser: SourceParser,
): Promise<readonly SyntaxFinding[]> {
  if (!isSourceFile(root, fileName)) {
    return [];
  }
  const findings = await parser.withSourceFile(fileName, text, diagnoseFile);
  return findings ?? [];
}
