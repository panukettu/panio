import {
  type CallExpression,
  type Identifier,
  type ImportClause,
  type NewExpression,
  type Node,
  NodeFlags,
  SyntaxKind,
  isBindingElement,
  isCallExpression,
  isIdentifier,
  isImportClause,
  isNewExpression,
  isPropertyAccessExpression,
  isVariableDeclaration,
  isVariableDeclarationList,
} from "typescript/ast";

import {
  type NodeHandlers,
  descendants,
  enclosingFunction,
  handle,
  isArrayNode,
  isConst,
} from "../ast.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis, DiagnosticCode, ValueDeclaration } from "../types.ts";
import { ownerFunction } from "./callbacks.ts";
import { resolveRef } from "./refs.ts";

const DYNAMIC_CLASSES = new Set(["Array", "Map", "Set", "WeakMap", "WeakSet"]);
const GROWING_METHODS = new Set(["push", "unshift", "splice"]);

function reject(code: DiagnosticCode, message: string) {
  return ({ reporter }: Analysis, node: Node): void => {
    reporter.error(node, code, message);
  };
}

function unsupported(syntax: string) {
  return reject("UNSUPPORTED", `${syntax} cannot be compiled for a microcontroller`);
}

function globalName(analysis: Analysis, node: Node): string | undefined {
  const ref = resolveRef(analysis, node);
  return ref?.kind === "global" ? ref.name : undefined;
}

function checkDynamicCode(analysis: Analysis, node: CallExpression | NewExpression): void {
  const name = globalName(analysis, node.expression);
  if (name === "eval" || name === "Function") {
    analysis.reporter.error(node, "DYNAMIC_CODE", `\`${name}\` cannot run on the device`);
  }
}

function checkCall(analysis: Analysis, node: CallExpression): void {
  checkDynamicCode(analysis, node);
  const { expression } = node;
  if (!isPropertyAccessExpression(expression)) {
    return;
  }
  const { arrays } = analysis.project.facts;
  if (GROWING_METHODS.has(expression.name.text) && arrays.has(expression.expression)) {
    const method = `Array.${expression.name.text}`;
    const message = `\`${method}\` changes the length of an array, which is not supported yet; use a \`Channel<T, N>\` or a fixed length`;
    analysis.reporter.error(node, "DYNAMIC_ALLOC", message);
  }
}

function checkNew(analysis: Analysis, node: NewExpression): void {
  checkDynamicCode(analysis, node);
  const name = globalName(analysis, node.expression);
  if (name === "Array" && isArrayNode(node.parent.parent)) {
    return;
  }
  if (name !== undefined && DYNAMIC_CLASSES.has(name)) {
    const message = `\`new ${name}\` allocates on the heap; all memory must be static`;
    analysis.reporter.error(node, "DYNAMIC_ALLOC", message);
  } else if (name === undefined && enclosingFunction(node) !== undefined) {
    const message = "objects are allocated once; create this one at module level";
    analysis.reporter.error(node, "DYNAMIC_ALLOC", message);
  }
}

function isMutable(declaration: ValueDeclaration): boolean {
  let current: Node = declaration;
  while (isBindingElement(current)) {
    current = current.parent.parent;
  }
  return isVariableDeclaration(current) && !isConst(current);
}

/** Tasks and handlers outlive the scope they were created in, so they cannot share its `let`s. */
function checkCapture(analysis: Analysis, node: Identifier): void {
  const user = ownerFunction(analysis.project, node);
  const binding = user && resolveBinding(analysis.project, node);
  if (binding?.kind !== "declaration" || !isMutable(binding.node)) {
    return;
  }
  if (ownerFunction(analysis.project, binding.node) !== user) {
    const message = `\`${node.text}\` is a mutable variable captured from an outer scope; keep it in \`program.state\``;
    analysis.reporter.error(node, "MUTABLE_CAPTURE", message);
  }
}

function checkVar({ reporter }: Analysis, node: Node): void {
  if (isVariableDeclarationList(node) && (node.flags & NodeFlags.BlockScoped) === 0) {
    reporter.error(node, "UNSUPPORTED", "`var` is not supported; use `const` or `let`");
  }
}

function checkDefaultImport({ reporter }: Analysis, { name }: ImportClause): void {
  if (name !== undefined) {
    reporter.error(name, "UNSUPPORTED", "default imports are not supported; import by name");
  }
}

const RULES: NodeHandlers<Analysis, void> = {
  [SyntaxKind.AnyKeyword]: reject("ANY_TYPE", "`any` hides the size of a value; use a sized type"),
  [SyntaxKind.TryStatement]: reject("EXCEPTION", "exceptions are not supported; return a `Result`"),
  [SyntaxKind.ThrowStatement]: reject("EXCEPTION", "`throw` is not supported; return `err(...)`"),
  [SyntaxKind.DeleteExpression]: reject("DYNAMIC_DELETE", "objects have a fixed layout"),
  [SyntaxKind.CallExpression]: handle(isCallExpression, checkCall),
  [SyntaxKind.NewExpression]: handle(isNewExpression, checkNew),
  [SyntaxKind.Identifier]: handle(isIdentifier, checkCapture),
  [SyntaxKind.VariableDeclarationList]: checkVar,
  [SyntaxKind.ClassDeclaration]: unsupported("`class`"),
  [SyntaxKind.ClassExpression]: unsupported("`class`"),
  [SyntaxKind.EnumDeclaration]: unsupported("`enum`"),
  [SyntaxKind.ForInStatement]: unsupported("`for...in`"),
  [SyntaxKind.LabeledStatement]: unsupported("a labeled statement"),
  [SyntaxKind.WithStatement]: unsupported("`with`"),
  [SyntaxKind.YieldExpression]: unsupported("`yield`"),
  [SyntaxKind.ThisKeyword]: unsupported("`this`"),
  [SyntaxKind.RegularExpressionLiteral]: unsupported("a regular expression"),
  [SyntaxKind.BigIntLiteral]: unsupported("`bigint`"),
  [SyntaxKind.TaggedTemplateExpression]: unsupported("a tagged template"),
  [SyntaxKind.ImportClause]: handle(isImportClause, checkDefaultImport),
  [SyntaxKind.NamespaceImport]: unsupported("`import * as`"),
  [SyntaxKind.ExportAssignment]: unsupported("`export default`"),
};

/** Reports syntax outside Static Panio TS, reachable or not. */
export function checkSubset(analysis: Analysis): void {
  for (const { file } of analysis.project.modules.values()) {
    for (const node of descendants(file)) {
      RULES[node.kind]?.(analysis, node);
    }
  }
}
