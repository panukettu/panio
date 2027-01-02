import {
  type BindingElement,
  type CallExpression,
  type ComputedPropertyName,
  type ElementAccessExpression,
  type EnumDeclaration,
  type EnumMember,
  type Identifier,
  type ImportClause,
  type NewExpression,
  type Node,
  NodeFlags,
  SyntaxKind,
  type VariableDeclaration,
  isBindingElement,
  isBlock,
  isCallExpression,
  isCaseOrDefaultClause,
  isComputedPropertyName,
  isElementAccessExpression,
  isEnumDeclaration,
  isExportSpecifier,
  isIdentifier,
  isImportClause,
  isImportSpecifier,
  isNewExpression,
  isPartOfTypeNode,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isQualifiedName,
  isShorthandPropertyAssignment,
  isSourceFile,
  isTypeNode,
  isVariableDeclaration,
  isVariableDeclarationList,
} from "tsrs/ast";

import {
  type NodeHandlers,
  TYPED_ARRAYS,
  descendants,
  enclosingFunction,
  handle,
  isArrayNode,
  isConst,
  isMemberName,
  outermost,
  unwrap,
} from "../ast.ts";
import { isOptional, optionalPlace } from "../ctypes.ts";
import { httpType } from "../facts.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis, DiagnosticCode, ValueDeclaration } from "../types.ts";
import { arraySource } from "./arrays.ts";
import { ownerFunction } from "./callbacks.ts";
import { enumMemberKey, evaluate, evaluateEnumMember, findEnumMember } from "./constants.ts";
import {
  accessKey,
  bindingElementRef,
  isArrayOwner,
  isResponse,
  propertyKey,
  resolveRef,
} from "./refs.ts";

const DYNAMIC_CLASSES = new Set(["Array", "Map", "Set", "WeakMap", "WeakSet"]);
const WRAPPER_CLASSES = new Set(["String", "Number", "Boolean"]);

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

function isValueConstruction(
  analysis: Analysis,
  node: NewExpression,
  name: string | undefined,
): boolean {
  if (httpType(analysis.project, node) !== "Response") {
    return TYPED_ARRAYS.has(name) || (name === "Array" && isArrayNode(node.parent.parent));
  }
  return isResponse(resolveRef(analysis, node.expression));
}

function checkGlobalNew(analysis: Analysis, node: NewExpression, name: string): boolean {
  if (WRAPPER_CLASSES.has(name)) {
    const message = `\`new ${name}\` creates a boxed object; call \`${name}(...)\` without \`new\``;
    analysis.reporter.error(node, "UNSUPPORTED", message);
    return true;
  }
  if (DYNAMIC_CLASSES.has(name)) {
    const message = `\`new ${name}\` allocates on the heap; all memory must be static`;
    analysis.reporter.error(node, "DYNAMIC_ALLOC", message);
    return true;
  }
  return false;
}

function checkNew(analysis: Analysis, node: NewExpression): void {
  checkDynamicCode(analysis, node);
  const name = globalName(analysis, node.expression);
  if (isValueConstruction(analysis, node, name)) {
    return;
  }
  if (name !== undefined && checkGlobalNew(analysis, node, name)) {
    return;
  }
  if ((name === undefined || name === "Response") && enclosingFunction(node) !== undefined) {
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
  const user = isMemberName(node) ? undefined : ownerFunction(analysis.project, node);
  const binding = user && resolveBinding(analysis.project, node);
  if (binding?.kind !== "declaration" || !isMutable(binding.node)) {
    return;
  }
  if (ownerFunction(analysis.project, binding.node) !== user) {
    const message = `\`${node.text}\` is a mutable variable captured from an outer scope; keep it in \`program.state\``;
    analysis.reporter.error(node, "MUTABLE_CAPTURE", message);
  }
}

/** Without a heap, a name for an array always stands for the same one. */
function checkArrayName(
  { heap, project, reporter }: Analysis,
  node: BindingElement | VariableDeclaration,
): void {
  const { name } = node;
  const fact = name && isIdentifier(name) ? project.facts.ofNode.get(name) : undefined;
  if (heap === undefined && fact?.kind === "sequence" && isMutable(node)) {
    const message =
      "declare arrays with `const`; their elements can still change. A `let` needs `memory.heap` in panio.config.ts";
    reporter.error(node, "UNSUPPORTED", message);
  }
}

/** A pattern can go through groups of state fields and devices, but not into a value. */
function checkElement(analysis: Analysis, node: BindingElement): void {
  checkArrayName(analysis, node);
  const { name, propertyName } = node;
  if (name === undefined || propertyName === undefined || isIdentifier(name)) {
    return;
  }
  const ref = bindingElementRef(analysis, node);
  if (ref?.kind === "stateField" || arraySource(ref) !== undefined) {
    const message = `\`${node.getText()}\` takes a value apart; destructure only \`${propertyName.getText()}\` here, and read from that`;
    analysis.reporter.error(node, "UNSUPPORTED", message);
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

const ENUM_VALUE_ERROR =
  "enums are compile-time constants; reverse mapping and enum objects are not supported";

function isTypeContext(node: Node): boolean {
  if (isPartOfTypeNode(node)) {
    return true;
  }
  let current: Node | undefined = node.parent;
  while (current !== undefined && isQualifiedName(current)) {
    current = current.parent;
  }
  return current !== undefined && isTypeNode(current);
}

function isDeclarationName(node: Identifier): boolean {
  const { parent } = node;
  return !isShorthandPropertyAssignment(parent) && "name" in parent && parent.name === node;
}

function isIgnoredEnumId(id: Identifier): boolean {
  const { parent } = id;
  return (
    isMemberName(id) ||
    isTypeContext(id) ||
    isDeclarationName(id) ||
    isImportSpecifier(parent) ||
    isExportSpecifier(parent)
  );
}

function isValidEnumAccess(analysis: Analysis, decl: EnumDeclaration, expr: Node): boolean {
  const { parent } = expr;
  if (isPropertyAccessExpression(parent) && parent.expression === expr) {
    return parent.questionDotToken === undefined;
  }
  if (!isElementAccessExpression(parent) || parent.expression !== expr) {
    return false;
  }
  const key =
    parent.questionDotToken === undefined && evaluate(analysis, parent.argumentExpression);
  return typeof key === "string" && findEnumMember(decl, key) !== undefined;
}

function checkEnumReference(analysis: Analysis, id: Identifier): void {
  if (isIgnoredEnumId(id)) {
    return;
  }
  const binding = resolveBinding(analysis.project, id);
  if (binding?.kind !== "declaration" || !isEnumDeclaration(binding.node)) {
    return;
  }
  const expr = outermost(id);
  if (isValidEnumAccess(analysis, binding.node, expr)) {
    return;
  }
  const isAccess = isElementAccessExpression(expr.parent) && expr.parent.expression === expr;
  analysis.reporter.error(isAccess ? expr.parent : expr, "UNSUPPORTED", ENUM_VALUE_ERROR);
}

function checkIdentifier(analysis: Analysis, node: Identifier): void {
  checkCapture(analysis, node);
  checkEnumReference(analysis, node);
}

function isMergedEnum(node: EnumDeclaration): boolean {
  const { parent } = node;
  const statements =
    isSourceFile(parent) || isBlock(parent) || isCaseOrDefaultClause(parent)
      ? [...parent.statements]
      : [];
  const prior = statements.slice(0, Math.max(0, statements.indexOf(node)));
  return prior.some((stmt) => isEnumDeclaration(stmt) && stmt.name.text === node.name.text);
}

function checkEnumMember(analysis: Analysis, member: EnumMember): void {
  if (enumMemberKey(member.name) === undefined) {
    const message = "enum member names must be compile-time constants";
    analysis.reporter.error(member.name, "NOT_CONSTANT", message);
    return;
  }
  if (member.initializer !== undefined && evaluateEnumMember(analysis, member) === undefined) {
    const message = `\`enum\` member \`${member.name.getText()}\` must have a compile-time constant number or string value`;
    analysis.reporter.error(member.initializer, "NOT_CONSTANT", message);
  }
}

function checkEnumDeclaration(analysis: Analysis, node: EnumDeclaration): void {
  const isDeclare = node.getModifiers()?.some(({ kind }) => kind === SyntaxKind.DeclareKeyword);
  if (isDeclare === true) {
    analysis.reporter.error(node, "UNSUPPORTED", "`declare enum` is not supported");
    return;
  }
  if (isMergedEnum(node)) {
    analysis.reporter.error(node, "UNSUPPORTED", "merged `enum` declarations are not supported");
  }
  for (const member of node.members) {
    checkEnumMember(analysis, member);
  }
}

const BRACKET_OWNERS = new Set([
  "board",
  "devices",
  "instance",
  "pins",
  "record",
  "state",
  "stateGroup",
]);

function isBracketObject(analysis: Analysis, expression: Node): boolean {
  const ref = resolveRef(analysis, expression);
  if (ref !== undefined) {
    return BRACKET_OWNERS.has(ref.kind);
  }
  const fact = analysis.project.facts.ofNode.get(unwrap(expression));
  const owner = isOptional(fact) ? optionalPlace(fact) : fact;
  return owner?.kind === "struct";
}

function checkComputedKey(analysis: Analysis, node: ComputedPropertyName): void {
  if (isPartOfTypeNode(node)) {
    return;
  }
  const { parent } = node;
  const isKey = isPropertyAssignment(parent) || isBindingElement(parent);
  if (isKey && propertyKey(node, analysis) === undefined) {
    analysis.reporter.error(
      node,
      "UNSUPPORTED",
      "computed property keys must be compile-time constant strings or integers",
    );
  }
}

function checkElementAccess(analysis: Analysis, node: ElementAccessExpression): void {
  if (isArrayOwner(analysis, node.expression) || accessKey(analysis, node) !== undefined) {
    return;
  }
  if (isBracketObject(analysis, node.expression)) {
    analysis.reporter.error(
      node,
      "UNSUPPORTED",
      "bracket property keys must be compile-time constant strings or integers",
    );
  }
}

const RULES: NodeHandlers<Analysis, void> = {
  [SyntaxKind.AnyKeyword]: reject("ANY_TYPE", "`any` hides the size of a value; use a sized type"),
  [SyntaxKind.TryStatement]: reject("EXCEPTION", "exceptions are not supported; return a `Result`"),
  [SyntaxKind.ThrowStatement]: reject("EXCEPTION", "`throw` is not supported; return `err(...)`"),
  [SyntaxKind.DeleteExpression]: reject("DYNAMIC_DELETE", "objects have a fixed layout"),
  [SyntaxKind.CallExpression]: handle(isCallExpression, checkDynamicCode),
  [SyntaxKind.ComputedPropertyName]: handle(isComputedPropertyName, checkComputedKey),
  [SyntaxKind.ElementAccessExpression]: handle(isElementAccessExpression, checkElementAccess),
  [SyntaxKind.NewExpression]: handle(isNewExpression, checkNew),
  [SyntaxKind.Identifier]: handle(isIdentifier, checkIdentifier),
  [SyntaxKind.VariableDeclaration]: handle(isVariableDeclaration, checkArrayName),
  [SyntaxKind.BindingElement]: handle(isBindingElement, checkElement),
  [SyntaxKind.VariableDeclarationList]: checkVar,
  [SyntaxKind.ClassDeclaration]: unsupported("`class`"),
  [SyntaxKind.ClassExpression]: unsupported("`class`"),
  [SyntaxKind.EnumDeclaration]: handle(isEnumDeclaration, checkEnumDeclaration),
  [SyntaxKind.ForInStatement]: unsupported("`for...in`"),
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
