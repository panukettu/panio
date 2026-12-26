import {
  type Expression,
  type Node,
  SyntaxKind,
  isElementAccessExpression,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isPropertyAccessExpression,
} from "typescript/ast";

import { arrayElements, unwrap, writtenTarget } from "../ast.ts";
import { canSuspend } from "../lower/promises.ts";
import type {
  Analysis,
  ArrayNode,
  ArraySource,
  ArrayStorage,
  ArrayUse,
  FunctionNode,
  Ref,
} from "../types.ts";
import { type ArrayCall, arrayCallAt, ownerFunction } from "./callbacks.ts";
import { evaluate } from "./constants.ts";
import { arrayOwner, entryOf, isImmutable, resolveRef } from "./refs.ts";

const REPEATED_SCOPES = new Set([
  SyntaxKind.ArrowFunction,
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.FunctionExpression,
  SyntaxKind.Block,
  SyntaxKind.ForStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
  SyntaxKind.SwitchStatement,
]);

/** Whether C can store the value before the program starts. */
function isConstantValue(analysis: Analysis, node: Node): boolean {
  const target = unwrap(node);
  if (evaluate(analysis, target) !== undefined) {
    return true;
  }
  const ref = resolveRef(analysis, target);
  const record = ref?.kind === "record" ? ref.node : target;
  return (
    isObjectLiteralExpression(record) &&
    record.properties.every((property) => {
      const entry = entryOf(property);
      return entry !== undefined && isConstantValue(analysis, entry.value);
    })
  );
}

export function isConstantArray(analysis: Analysis, node: ArrayNode): boolean {
  return arrayElements(node).every((element) => isConstantValue(analysis, element));
}

/** Whether `node` is evaluated exactly once: at module level, outside blocks and loops. */
export function runsOnce(node: Node): boolean {
  let { parent } = node;
  while (!REPEATED_SCOPES.has(parent.kind) && parent.kind !== SyntaxKind.SourceFile) {
    ({ parent } = parent);
  }
  return parent.kind === SyntaxKind.SourceFile;
}

/** Whether the array is the default value of a parameter, which every caller creates for itself. */
export function isDefaultValue(node: ArrayNode): boolean {
  const owner = arrayOwner(node);
  return owner !== undefined && isParameterDeclaration(owner);
}

/** The function that an array is local to. */
export function arrayHome({ project }: Analysis, node: ArrayNode): FunctionNode | undefined {
  return isDefaultValue(node) ? undefined : ownerFunction(project, node);
}

/** Arrays that nothing can change need no SRAM; a local array lives as long as its function runs. */
export function arrayStorage(analysis: Analysis, node: ArrayNode): ArrayStorage {
  if (isImmutable(analysis, node) && isConstantArray(analysis, node)) {
    return "flash";
  }
  const home = arrayHome(analysis, node);
  return home !== undefined && canSuspend(analysis, home) ? "frame" : "static";
}

/** Whether all runs of a function share the storage of this array. */
export function isSharedSlot(analysis: Analysis, node: ArrayNode): boolean {
  const isLocal = arrayHome(analysis, node) !== undefined || isDefaultValue(node);
  return isLocal && arrayStorage(analysis, node) === "static";
}

/** An expression that changes how many elements an array has. */
export interface Resize {
  readonly receiver: Expression;
  /** Whether the elements before it stay, unlike for `length = 0`. */
  readonly keeps: boolean;
  /** Negative for elements that it removes. */
  readonly added: number;
}

const REMOVERS = new Set(["pop", "shift"]);

/** The array whose length an assignment changes. */
export function assignedLength(analysis: Analysis, node: Node): Expression | undefined {
  const target = writtenTarget(node);
  const isLength =
    target !== undefined &&
    isPropertyAccessExpression(target) &&
    target.name.text === "length" &&
    arraySource(resolveRef(analysis, target.expression)) !== undefined;
  return isLength ? target.expression : undefined;
}

function addedBy({ call, method }: ArrayCall): number {
  if (REMOVERS.has(method)) {
    return -1;
  }
  return method === "push" ? call.arguments.length : 0;
}

export function resizeAt(analysis: Analysis, node: Node): Resize | undefined {
  const cleared = assignedLength(analysis, node);
  if (cleared !== undefined) {
    return { receiver: cleared, keeps: false, added: 0 };
  }
  const method = arrayCallAt(analysis.project, node);
  const added = method === undefined ? 0 : addedBy(method);
  return method === undefined || added === 0
    ? undefined
    : { receiver: method.receiver, keeps: true, added };
}

/** Records the array that an expression names or changes. */
export function recordArray(
  analysis: Analysis,
  uses: Map<ArraySource, ArrayUse>,
  node: Node,
): void {
  const target = writtenTarget(node);
  const written =
    target && isElementAccessExpression(target)
      ? target.expression
      : resizeAt(analysis, node)?.receiver;
  const source = arraySource(resolveRef(analysis, written ?? node));
  if (source !== undefined) {
    const isWritten = written !== undefined || uses.get(source)?.isWritten === true;
    uses.set(source, { node, isWritten });
  }
}

/** The array or the parameter that an expression stands for. */
export function arraySource(ref: Ref | undefined): ArraySource | undefined {
  return ref?.kind === "array" || ref?.kind === "arrayParam" ? ref.node : undefined;
}
