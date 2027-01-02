import {
  type Node,
  SyntaxKind,
  isAwaitExpression,
  isBinaryExpression,
  isCallExpression,
  isForOfStatement,
} from "tsrs/ast";

import { changeAt } from "../analysis/arrays.ts";
import { arrayCallAt, bodyDescendants, isInlineCallback } from "../analysis/callbacks.ts";
import { resolveRef } from "../analysis/refs.ts";
import { contains, isFunctionNode, writtenTarget } from "../ast.ts";
import {
  arrayPointer,
  bare,
  countsUsers,
  declare,
  describeType,
  headerElement,
  isManaged,
  spell,
} from "../ctypes.ts";
import type { Analysis, CType, Codegen, Expr, FunctionScope, Project, Region } from "../types.ts";
import { heapPlace } from "./items.ts";
import { callsNamed } from "./order.ts";
import { canPause, isPromiseCall } from "./promises.ts";
import { localName, temporary, use } from "./values.ts";

/* ---- Helpers ---- */

/** What a value of the type can hold by itself. */
function partsOf(type: CType): readonly CType[] {
  const element = headerElement(type);
  if (element !== undefined) {
    return [element];
  }
  return type.kind === "struct" || type.kind === "union"
    ? type.fields.map((field) => field.type)
    : [];
}

/** Adds the helpers for a type, after those for everything that its values hold. */
function addHelpers(codegen: Codegen, type: CType): void {
  for (const part of partsOf(type).filter(isManaged)) {
    addHelpers(codegen, part);
  }
  const element = headerElement(type);
  if (element !== undefined) {
    codegen.counted.set(`arr_${describeType(element)}`, { kind: "array", element: bare(element) });
  } else if (type.kind === "struct") {
    codegen.counted.set(`val_${describeType(type)}`, { kind: "value", type });
  }
}

/** Calls a helper of `heap.c` for arrays whose elements have the given type. */
export function heapCall(
  codegen: Codegen,
  helper: string,
  element: CType,
  args: readonly string[],
): string {
  addHelpers(codegen, arrayPointer(element));
  return `panio_arr_${helper}_${describeType(element)}(${args.join(", ")})`;
}

type CountHelper = "drop" | "move" | "put" | "release" | "retain";

/** Calls a helper that counts the users of everything that a value holds. */
function countCall(
  codegen: Codegen,
  helper: CountHelper,
  type: CType,
  args: readonly string[],
): string {
  const element = headerElement(type);
  if (element !== undefined) {
    return heapCall(codegen, helper, element, args);
  }
  if (type.kind === "scalar") {
    return `${use(codegen, `panio_string_${helper}`)}(${args.join(", ")})`;
  }
  addHelpers(codegen, type);
  return `panio_val_${helper}_${describeType(type)}(${args.join(", ")})`;
}

/* ---- Places ---- */

/** A value, and the place that gets it. */
export interface Storing {
  readonly node: Node;
  readonly type: CType;
  readonly value: string;
}

/** The value for a place that has none yet, which becomes one more user of what it holds. */
export function sharedValue(codegen: Codegen, { node, type, value }: Storing): string {
  return countsUsers(codegen.analysis, type)
    ? countCall(codegen, "retain", type, [value, heapPlace(codegen, node)])
    : value;
}

/** Stores a value in a place, which gives back what it held before. */
export function putValue(codegen: Codegen, place: string, storing: Storing): string {
  const { node, type, value } = storing;
  return countsUsers(codegen.analysis, type)
    ? countCall(codegen, "put", type, [`&${place}`, value, heapPlace(codegen, node)])
    : `${place} = ${value}`;
}

/** Stores a value that the place takes over from whoever has it now. */
export function moveValue(codegen: Codegen, place: string, type: CType, value: string): string {
  return countsUsers(codegen.analysis, type)
    ? countCall(codegen, "move", type, [`&${place}`, value])
    : `${place} = ${value}`;
}

export function dropValue(codegen: Codegen, place: string, type: CType): string {
  return countCall(codegen, "drop", type, [`&${place}`]);
}

export function releaseValue(codegen: Codegen, type: CType, value: string): string {
  return countCall(codegen, "release", type, [value]);
}

/* ---- Variables ---- */

function emptyValue(type: CType): string {
  return type.kind === "pointer" ? "NULL" : `(${spell(type)}){0}`;
}

export interface OwnedVariable {
  readonly name: string;
  readonly type: CType;
  /** Whether it can hold something on the heap. */
  readonly isCounted: boolean;
}

/** Frames are used again without being cleared, and share their memory with others. */
function frameVariable(scope: FunctionScope, name: string, { type, isCounted }: OwnedVariable) {
  scope.frameFields.push({ name, type });
  if (isCounted) {
    scope.resets.push(`f->${name} = ${emptyValue(type)};`);
  }
  return `f->${name}`;
}

function localVariable(scope: FunctionScope, name: string, { type, isCounted }: OwnedVariable) {
  const empty = type.kind === "pointer" ? "NULL" : "{0}";
  scope.temporaries.push(
    `${declare(type, name)} = ${empty};`,
    ...(isCounted ? [] : [`(void)${name};`]),
  );
  return name;
}

export function regionFor({ regions }: FunctionScope, kind: Region["kind"]): Region | undefined {
  return regions.findLast((region) => kind === "statement" || region.kind === "block");
}

/** Declares a variable that gives back what it holds when the block or the statement ends. */
export function defineOwned(
  scope: FunctionScope,
  kind: Region["kind"],
  variable: OwnedVariable,
): string {
  const { codegen, unit } = scope;
  const region = regionFor(scope, kind);
  const canWait = region !== undefined && canPause(codegen.analysis, region.node);
  const define = unit?.suspends === true && canWait ? frameVariable : localVariable;
  const code = define(scope, localName(scope, variable.name), variable);
  if (variable.isCounted) {
    region?.drops.push(`${dropValue(codegen, code, variable.type)};`);
  }
  return code;
}

/** A variable for a part of a statement, which owns what it holds until the statement ends. */
export function statementVariable(scope: FunctionScope, name: string, type: CType): string {
  return countsUsers(scope.codegen.analysis, type)
    ? defineOwned(scope, "statement", { name, type, isCounted: true })
    : temporary(scope, name, type);
}

export function storeValue(scope: FunctionScope, name: string, storing: Storing): string {
  const code = statementVariable(scope, name, storing.type);
  scope.lines.push(`${putValue(scope.codegen, code, storing)};`);
  return code;
}

/* ---- Values ---- */

/** Keeps the value of a call, which nothing else gives back, until the statement ends. */
export function ownValue(scope: FunctionScope, expr: Expr): Expr {
  const { code, type } = expr;
  if (!countsUsers(scope.codegen.analysis, type)) {
    return expr;
  }
  const kept = defineOwned(scope, "statement", { name: "made", type, isCounted: true });
  return { ...expr, code: `(${moveValue(scope.codegen, kept, type, code)}, ${kept})` };
}

const STATEMENTS = new Set([
  SyntaxKind.Block,
  SyntaxKind.CaseClause,
  SyntaxKind.DefaultClause,
  SyntaxKind.DoStatement,
  SyntaxKind.ExpressionStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.ForStatement,
  SyntaxKind.IfStatement,
  SyntaxKind.LabeledStatement,
  SyntaxKind.ReturnStatement,
  SyntaxKind.SourceFile,
  SyntaxKind.SwitchStatement,
  SyntaxKind.VariableDeclarationList,
  SyntaxKind.WhileStatement,
]);

function isCalledLater(project: Project, node: Node): boolean {
  return isFunctionNode(node) && !isInlineCallback(project, node);
}

/** Everything that runs before nothing needs the value of `node` any more. */
export function useOf({ project }: Analysis, node: Node): Node {
  let current = node;
  while (!STATEMENTS.has(current.parent.kind) && !isCalledLater(project, current.parent)) {
    current = current.parent;
  }
  const { parent } = current;
  return isForOfStatement(parent) && parent.expression === current ? parent : current;
}

export function runsUserCode(analysis: Analysis, node: Node): boolean {
  const callee = isCallExpression(node) ? resolveRef(analysis, node.expression) : undefined;
  return (
    isAwaitExpression(node) ||
    isPromiseCall(analysis, node) ||
    callee?.kind === "function" ||
    callsNamed(analysis, node)
  );
}

const KEEPING_METHODS = new Set(["push", "unshift", "sort", "reverse"]);

/** Whether `node` can give back something that another value holds. */
function givesBack(analysis: Analysis, node: Node): boolean {
  const method = arrayCallAt(analysis.project, node)?.method;
  const isRemoving = method !== undefined && !KEEPING_METHODS.has(method);
  return isRemoving
    ? changeAt(analysis, node) !== undefined
    : isBinaryExpression(node) && writtenTarget(node) !== undefined;
}

/** Whether the rest of the statement can change the place that `node` reads. */
export function isThreatened({ codegen: { analysis } }: FunctionScope, node: Node): boolean {
  const use = useOf(analysis, node);
  return [use, ...bodyDescendants(analysis.project, use)].some((other) => {
    const isStoredLast =
      other === use &&
      contains(other, node) &&
      arrayCallAt(analysis.project, other)?.method !== "splice";
    return runsUserCode(analysis, other) || (!isStoredLast && givesBack(analysis, other));
  });
}

interface KeptArray {
  readonly code: string;
  /** The expression that puts the array in the variable. */
  readonly store: string;
}

/** A variable for the array that a place holds, for as long as the statement needs it. */
export function keepArray(scope: FunctionScope, storing: Storing): KeptArray {
  const { codegen } = scope;
  const { node, type, value } = storing;
  if (!isThreatened(scope, node)) {
    const code = temporary(scope, "array", type);
    return { code, store: `${code} = ${value}` };
  }
  const isCounted = countsUsers(codegen.analysis, type);
  const code = defineOwned(scope, "statement", { name: "array", type, isCounted });
  return { code, store: putValue(codegen, code, storing) };
}

/** Makes sure that what a place held is still there when the statement uses it. */
export function holdValue(scope: FunctionScope, node: Node, expr: Expr): Expr {
  const { type, code } = expr;
  if (!countsUsers(scope.codegen.analysis, type) || !isThreatened(scope, node)) {
    return expr;
  }
  const { codegen } = scope;
  const held = defineOwned(scope, "statement", { name: "held", type, isCounted: true });
  return { ...expr, code: `(${putValue(codegen, held, { node, type, value: code })}, ${held})` };
}
