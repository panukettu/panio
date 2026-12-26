import {
  type Expression,
  type Node,
  SyntaxKind,
  isArrayLiteralExpression,
  isArrowFunction,
  isBinaryExpression,
  isCallExpression,
  isElementAccessExpression,
  isExpressionStatement,
  isForStatement,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isReturnStatement,
  isSpreadElement,
} from "typescript/ast";

import {
  arrayElements,
  enclosingFunction,
  isFunctionNode,
  isListed,
  outermost,
  unwrap,
  writtenTarget,
} from "../ast.ts";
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
import { type ArrayCall, IN_PLACE_METHODS, arrayCallAt, ownerFunction } from "./callbacks.ts";
import { evaluate } from "./constants.ts";
import { registrationMethod } from "./program.ts";
import { entryOf, isImmutable, replacedArray, resolveRef } from "./refs.ts";
import { isElided } from "./results.ts";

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
  return (
    isListed(node) && arrayElements(node).every((element) => isConstantValue(analysis, element))
  );
}

/** Whether a literal only lists more elements for the array around it: `[1, ...[2, 3]]`. */
export function isInlined({ project }: Analysis, node: Node): boolean {
  if (!isArrayLiteralExpression(node) || !isListed(node)) {
    return false;
  }
  const { parent } = outermost(node);
  return isSpreadElement(parent) || arrayCallAt(project, parent)?.method === "concat";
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
  let child: Node = node;
  while (child.kind !== SyntaxKind.SourceFile && !isFunctionNode(child)) {
    const { parent } = child;
    if (isParameterDeclaration(parent) && parent.initializer === child) {
      return true;
    }
    child = parent;
  }
  return false;
}

/** The function that an array is local to. */
export function arrayHome({ project }: Analysis, node: ArrayNode): FunctionNode | undefined {
  return isDefaultValue(node) ? undefined : ownerFunction(project, node);
}

/** Arrays that nothing can change need no SRAM; a local array lives as long as its function runs. */
export function arrayStorage(analysis: Analysis, node: ArrayNode): ArrayStorage {
  if (analysis.heap?.arrays.has(node) === true) {
    return "heap";
  }
  if (isImmutable(analysis, node) && isConstantArray(analysis, node) && !isElided(analysis, node)) {
    return "flash";
  }
  const home = arrayHome(analysis, node);
  return home !== undefined && canSuspend(analysis, home) ? "frame" : "static";
}

/** Whether an array has room of its own, instead of being a part or the result of something else. */
export function hasOwnSlot(analysis: Analysis, node: ArrayNode): boolean {
  return !isInlined(analysis, node) && !isElided(analysis, node);
}

/** Whether all runs of a function share the storage of this array. */
export function isSharedSlot(analysis: Analysis, node: ArrayNode): boolean {
  const isLocal = arrayHome(analysis, node) !== undefined || isDefaultValue(node);
  return isLocal && hasOwnSlot(analysis, node) && arrayStorage(analysis, node) === "static";
}

/** An expression that changes an array: some elements, its length, or all of it. */
export interface ArrayChange {
  readonly receiver: Expression;
  /** Whether the array can have another length afterwards. */
  readonly resizes: boolean;
}

/** Methods that only change the length if they get something to add. */
const ADDING_METHODS = new Set(["push", "unshift"]);
const RESIZING_METHODS = new Set(["pop", "shift", "splice"]);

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

function changeByMethod({ call, method, receiver }: ArrayCall): ArrayChange | undefined {
  const adds = ADDING_METHODS.has(method) && call.arguments.length > 0;
  const resizes = adds || RESIZING_METHODS.has(method);
  return resizes || IN_PLACE_METHODS.has(method) ? { receiver, resizes } : undefined;
}

export function changeAt(analysis: Analysis, node: Node): ArrayChange | undefined {
  const target = writtenTarget(node);
  if (target !== undefined && isElementAccessExpression(target)) {
    return { receiver: target.expression, resizes: false };
  }
  const receiver =
    assignedLength(analysis, node) ??
    (isBinaryExpression(node) && replacedArray(analysis, node) ? node.left : undefined);
  if (receiver !== undefined) {
    return { receiver, resizes: true };
  }
  const method = arrayCallAt(analysis.project, node);
  return method && changeByMethod(method);
}

function ignoresResult(analysis: Analysis, node: FunctionNode | undefined): boolean {
  if (node === undefined) {
    return false;
  }
  const call = outermost(node).parent;
  return (
    analysis.project.facts.ofFunction.get(node)?.returns.kind === "void" ||
    arrayCallAt(analysis.project, call)?.method === "forEach" ||
    (isCallExpression(call) && registrationMethod(analysis, call) !== undefined)
  );
}

const GUARDS = new Set([SyntaxKind.AmpersandAmpersandToken, SyntaxKind.BarBarToken]);

function isEffect(analysis: Analysis, node: Node): boolean {
  const expression = outermost(node);
  const { parent } = expression;
  if (isBinaryExpression(parent)) {
    return (
      parent.right === expression &&
      GUARDS.has(parent.operatorToken.kind) &&
      isEffect(analysis, parent)
    );
  }
  if (isForStatement(parent)) {
    return parent.initializer === expression || parent.incrementor === expression;
  }
  if (isReturnStatement(parent)) {
    return ignoresResult(analysis, enclosingFunction(parent));
  }
  return isArrowFunction(parent) ? ignoresResult(analysis, parent) : isExpressionStatement(parent);
}

/** Whether nothing gets the elements that `splice` removes, so that they need no room. */
function isDiscarded(analysis: Analysis, node: Node): boolean {
  return (
    arrayCallAt(analysis.project, unwrap(node))?.method === "splice" && isEffect(analysis, node)
  );
}

/** Records the array that an expression changes, and the one that it stands for. */
export function recordArray(
  analysis: Analysis,
  uses: Map<ArraySource, ArrayUse>,
  node: Node,
): void {
  const written = changeAt(analysis, node)?.receiver;
  const changed = written && arraySource(resolveRef(analysis, written));
  const source = isDiscarded(analysis, node) ? undefined : arraySource(resolveRef(analysis, node));
  if (source !== undefined) {
    uses.set(source, { node, isWritten: uses.get(source)?.isWritten === true });
  }
  if (changed !== undefined) {
    uses.set(changed, { node, isWritten: true });
  }
}

/** The array, the parameter or the pointer that an expression stands for. */
export function arraySource(ref: Ref | undefined): ArraySource | undefined {
  const isArray =
    ref?.kind === "array" || ref?.kind === "arrayParam" || ref?.kind === "arrayPointer";
  return isArray ? ref.node : undefined;
}
