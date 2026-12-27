import {
  type BinaryExpression,
  type CallExpression,
  type ConditionalExpression,
  type ForOfStatement,
  type ForStatement,
  type Identifier,
  type IfStatement,
  type NewExpression,
  type Node,
  type SwitchStatement,
  SyntaxKind,
  isAwaitExpression,
  isBinaryExpression,
  isCallExpression,
  isCaseClause,
  isConditionalExpression,
  isDoStatement,
  isElementAccessExpression,
  isForOfStatement,
  isForStatement,
  isIdentifier,
  isIfStatement,
  isPropertyAccessExpression,
  isSpreadElement,
  isSwitchStatement,
  isVariableDeclaration,
  isWhileStatement,
} from "typescript/ast";

import {
  type NodeHandlers,
  children,
  descendants,
  handle,
  isFunctionNode,
  isMemberName,
  outermost,
  writtenTarget,
} from "../ast.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis, ArrayNode, FunctionNode, ProgramModel } from "../types.ts";
import { arraySource } from "./arrays.ts";
import { arrayCallAt, bodyDescendants, isInlineCallback, ownerFunction } from "./callbacks.ts";
import { addAll } from "./length-steps.ts";
import { arrayName, recordProperty, replacedArray, resolveRef } from "./refs.ts";
import { projectNodes } from "./resizes.ts";
import { routeHandlers } from "./routes.ts";
import { isInvocation, isLiveCallback, liveBody } from "./streams.ts";
import { arraysFor, callsAt } from "./usage.ts";

/**
 * After `program.state.xs = ...`, JavaScript lets old names keep the old array, and C has only one
 * place for both. So nothing may hold the array of a field while the field is replaced.
 */
interface Replacements {
  readonly analysis: Analysis;
  readonly byRoot: Map<Node, ReadonlySet<ArrayNode>>;
  /** The arrays of all fields that some code replaces. */
  readonly all: ReadonlySet<ArrayNode>;
  /** Those that some handler replaces, and so any `await` can. */
  readonly byHandlers: ReadonlySet<ArrayNode>;
}

const NONE: ReadonlySet<ArrayNode> = new Set();

function replacedIn(analysis: Analysis, nodes: readonly Node[]): readonly ArrayNode[] {
  return nodes.flatMap((node) => replacedArray(analysis, node) ?? []);
}

function omittedDefaults(analysis: Analysis, call: CallExpression): readonly Node[] {
  const callee = resolveRef(analysis, call.expression);
  if (callee?.kind !== "function") {
    return [];
  }
  const omitted = callee.node.parameters.slice(call.arguments.length);
  return omitted.flatMap(({ initializer }) => initializer ?? []);
}

/** Defaults run at the call site. Only the body runs for every call. */
function callParts(analysis: Analysis, call: CallExpression | NewExpression): readonly Node[] {
  const bodies = callsAt(analysis, call).flatMap(({ callee }) => callee.body ?? []);
  return isCallExpression(call) ? [...omittedDefaults(analysis, call), ...bodies] : bodies;
}

/** Replacements in a body or default initializer, including calls through other functions. */
function reachableReplacements(analysis: Analysis, root: Node): ReadonlySet<ArrayNode> {
  const result = new Set<ArrayNode>();
  const roots = new Set([root]);
  for (const part of roots) {
    const nodes = [part, ...bodyDescendants(analysis.project, part)];
    for (const array of replacedIn(analysis, nodes)) {
      result.add(array);
    }
    const calls = nodes.filter(isInvocation);
    for (const called of calls.flatMap((call) => callParts(analysis, call))) {
      roots.add(called);
    }
  }
  return result;
}

function replacedBy(
  { analysis, byRoot }: Pick<Replacements, "analysis" | "byRoot">,
  root: Node,
): ReadonlySet<ArrayNode> {
  const known = byRoot.get(root);
  if (known !== undefined) {
    return known;
  }
  const result = reachableReplacements(analysis, root);
  byRoot.set(root, result);
  return result;
}

/** The arrays that `node` itself replaces, after everything in it was evaluated. */
function replacedAt(replacements: Replacements, node: Node): ReadonlySet<ArrayNode> {
  const { analysis, byHandlers } = replacements;
  if (isAwaitExpression(node)) {
    return byHandlers;
  }
  if (isInvocation(node)) {
    const parts = callParts(analysis, node);
    return new Set(parts.flatMap((part) => [...replacedBy(replacements, part)]));
  }
  const replaced = replacedArray(analysis, node);
  return replaced === undefined ? NONE : new Set([replaced]);
}

/** The replaceable arrays that an expression can stand for. */
function heldBy({ analysis, all }: Replacements, node: Node): ReadonlySet<ArrayNode> {
  const source = arraySource(resolveRef(analysis, isSpreadElement(node) ? node.expression : node));
  const arrays = source === undefined ? [] : arraysFor(analysis.bindings, source);
  return new Set(arrays.filter((array) => all.has(array)));
}

/** With a heap, the field gets a pointer, so that the old array can live on without it. */
function report({ analysis }: Replacements, node: Node, arrays: ReadonlySet<ArrayNode>): void {
  if (analysis.heap !== undefined) {
    addAll(
      analysis.heap.fields,
      [...arrays].map((array) => outermost(array).parent),
    );
    return;
  }
  const [array] = arrays;
  const name = array === undefined ? "xs" : arrayName(analysis, array);
  const message = `\`program.state.${name}\` can be replaced while this still uses the old array; read \`program.state.${name}\` again afterwards, or set \`memory.heap\` in panio.config.ts`;
  analysis.reporter.error(node, "ARRAY_REPLACED", message);
}

/* ---- Expressions and loops that are not done with an array ---- */

/** An array that is still needed after `during` has run. */
interface Hold {
  readonly array: Node;
  readonly during: readonly Node[];
}

/** A call needs its receiver after all arguments, and each argument after those that follow. */
function callHolds(analysis: Analysis, node: CallExpression): readonly Hold[] {
  const values = [...node.arguments, ...omittedDefaults(analysis, node)];
  const receiver = arrayCallAt(analysis.project, node)?.receiver;
  return [
    ...(receiver ? [{ array: receiver, during: values }] : []),
    ...values.map((array, index) => ({ array, during: values.slice(index + 1) })),
  ];
}

function holdsAt(analysis: Analysis, node: Node): readonly Hold[] {
  if (isCallExpression(node)) {
    return callHolds(analysis, node);
  }
  if (isForOfStatement(node)) {
    return [{ array: node.expression, during: [node.statement] }];
  }
  if (isElementAccessExpression(node)) {
    return [{ array: node.expression, during: [node.argumentExpression] }];
  }
  const target = isBinaryExpression(node) ? writtenTarget(node) : undefined;
  return isBinaryExpression(node) && target && isElementAccessExpression(target)
    ? [{ array: target.expression, during: [node.right] }]
    : [];
}

/** A named callback runs as a part of the call itself, unlike the arguments before it. */
function checkCallback(replacements: Replacements, node: Node): void {
  const receiver = arrayCallAt(replacements.analysis.project, node)?.receiver;
  const held = receiver === undefined ? NONE : heldBy(replacements, receiver);
  if (!held.isDisjointFrom(replacedAt(replacements, node))) {
    report(replacements, node, held);
  }
}

function checkHolds(replacements: Replacements, node: Node): void {
  const { analysis } = replacements;
  checkCallback(replacements, node);
  for (const { array, during } of holdsAt(analysis, node)) {
    const held = heldBy(replacements, array);
    const nodes = held.size === 0 ? [] : during;
    const replacement = nodes
      .flatMap((part) => [part, ...bodyDescendants(analysis.project, part)])
      .find((part) => !held.isDisjointFrom(replacedAt(replacements, part)));
    if (replacement !== undefined) {
      report(replacements, replacement, held);
    }
  }
}

/* ---- Names ---- */

/** Names whose array was replaced since they got it; `undefined` where no code can run. */
type Stale = ReadonlySet<Node> | undefined;

/** What `break`, `continue` or the `return` of a callback leaves. */
interface Target {
  readonly kind: "loop" | "switch" | "callback";
  /** The stale names at the start of the next round. */
  next?: Stale;
  /** The stale names behind it. */
  end?: Stale;
}

interface Walk {
  readonly replacements: Replacements;
  /** The replaceable arrays behind each name. */
  readonly names: ReadonlyMap<Node, ReadonlySet<ArrayNode>>;
  readonly targets: Target[];
  readonly stale: ReadonlySet<Node>;
}

function join(a: Stale, b: Stale): Stale {
  return a && b ? a.union(b) : (a ?? b);
}

function declarationOf(analysis: Analysis, node: Identifier): Node | undefined {
  const { parent } = node;
  if (isMemberName(node)) {
    const owner = isPropertyAccessExpression(parent)
      ? resolveRef(analysis, parent.expression)
      : undefined;
    return owner?.kind === "record" ? recordProperty(owner.node, node.text)?.parent : undefined;
  }
  const binding = resolveBinding(analysis.project, node);
  return binding?.kind === "declaration" ? binding.node : undefined;
}

function walkName(walk: Walk, node: Identifier): Stale {
  const { replacements, names, stale } = walk;
  const declaration = declarationOf(replacements.analysis, node);
  const arrays = declaration && names.get(declaration);
  if (declaration !== undefined && arrays !== undefined && stale.has(declaration)) {
    report(replacements, node, arrays);
  }
  return stale;
}

/** Walks the nodes one after the other. */
function follow(walk: Walk, nodes: readonly (Node | undefined)[], start: Stale): Stale {
  let now = start;
  for (const node of nodes) {
    now = now && node ? walkNode({ ...walk, stale: now }, node) : now;
  }
  return now;
}

/** The names get their arrays again when their declaration runs. */
function walkDeclaration(walk: Walk, node: Node): Stale {
  const isVariable = isVariableDeclaration(node);
  const declared = new Set(isVariable ? [node, ...descendants(node.name)] : [node]);
  const parts = isVariable ? [node.initializer] : children(node);
  return follow(walk, parts, walk.stale)?.difference(declared);
}

/** Two rounds are enough: a name that the first one leaves alone stays as it is. */
function repeat(
  walk: Walk,
  kind: Target["kind"],
  parts: readonly (Node | undefined)[],
  afterContinue?: Node,
): Stale {
  let start: Stale = walk.stale;
  let end: Stale;
  for (let round = 0; round < 2; round += 1) {
    const target: Target = { kind };
    walk.targets.push(target);
    const next = join(follow(walk, parts, start), target.next);
    start = join(start, follow(walk, [afterContinue], next));
    walk.targets.pop();
    end = join(end, target.end);
  }
  return join(start, end);
}

function walkBranches(walk: Walk, test: Node, yes: Node | undefined, no: Node | undefined): Stale {
  const stale = follow(walk, [test], walk.stale);
  return stale && join(follow(walk, [yes], stale), follow(walk, [no], stale));
}

const SHORT_CIRCUITS = new Set([
  SyntaxKind.AmpersandAmpersandToken,
  SyntaxKind.BarBarToken,
  SyntaxKind.QuestionQuestionToken,
]);

function walkBinary(walk: Walk, node: BinaryExpression): Stale {
  const { left, operatorToken, right } = node;
  return SHORT_CIRCUITS.has(operatorToken.kind)
    ? walkBranches(walk, left, right, undefined)
    : walkParts(walk, node);
}

/** A match skips the remaining tests. The default runs after every test has failed. */
function caseEntries(walk: Walk, { expression, caseBlock }: SwitchStatement) {
  let start = follow(walk, [expression], walk.stale);
  const matched = new Map<Node, Stale>();
  for (const clause of caseBlock.clauses) {
    if (isCaseClause(clause)) {
      start = follow(walk, [clause.expression], start);
      matched.set(clause, start);
    }
  }
  return { matched, start };
}

function walkSwitch(walk: Walk, node: SwitchStatement): Stale {
  const { clauses } = node.caseBlock;
  const { matched, start } = caseEntries(walk, node);
  const target: Target = { kind: "switch" };
  let stale: Stale;
  walk.targets.push(target);
  for (const clause of clauses) {
    const entry = isCaseClause(clause) ? matched.get(clause) : start;
    stale = follow(walk, clause.statements, join(entry, stale));
  }
  walk.targets.pop();
  const unmatched = matched.size === clauses.length ? start : undefined;
  return join(join(unmatched, stale), target.end);
}

function leave(kinds: readonly Target["kind"][], part: "next" | "end") {
  return ({ targets, stale }: Walk): Stale => {
    const target = targets.findLast(({ kind }) => kinds.includes(kind));
    if (target !== undefined) {
      target[part] = join(target[part], stale);
    }
    return undefined;
  };
}

const returnFrom = leave(["callback"], "next");

function walkReturn(walk: Walk, node: Node): Stale {
  const stale = follow(walk, children(node), walk.stale);
  return stale && returnFrom({ ...walk, stale });
}

function walkFor(walk: Walk, node: ForStatement): Stale {
  const { initializer, condition, statement, incrementor } = node;
  const stale = follow(walk, [initializer], walk.stale);
  return stale && repeat({ ...walk, stale }, "loop", [condition, statement], incrementor);
}

function walkForOf(walk: Walk, { expression, statement }: ForOfStatement): Stale {
  const stale = follow(walk, [expression], walk.stale);
  return stale && repeat({ ...walk, stale }, "loop", [statement]);
}

const HANDLERS: NodeHandlers<Walk, Stale> = {
  [SyntaxKind.Identifier]: handle(isIdentifier, walkName),
  [SyntaxKind.VariableDeclaration]: walkDeclaration,
  [SyntaxKind.PropertyAssignment]: walkDeclaration,
  [SyntaxKind.ShorthandPropertyAssignment]: walkDeclaration,
  [SyntaxKind.BinaryExpression]: handle(isBinaryExpression, walkBinary),
  [SyntaxKind.ConditionalExpression]: handle(
    isConditionalExpression,
    (walk, { condition, whenTrue, whenFalse }: ConditionalExpression) =>
      walkBranches(walk, condition, whenTrue, whenFalse),
  ),
  [SyntaxKind.IfStatement]: handle(
    isIfStatement,
    (walk, { expression, thenStatement, elseStatement }: IfStatement) =>
      walkBranches(walk, expression, thenStatement, elseStatement),
  ),
  [SyntaxKind.SwitchStatement]: handle(isSwitchStatement, walkSwitch),
  [SyntaxKind.ForStatement]: handle(isForStatement, walkFor),
  [SyntaxKind.ForOfStatement]: handle(isForOfStatement, walkForOf),
  [SyntaxKind.WhileStatement]: handle(isWhileStatement, (walk, { expression, statement }) =>
    repeat(walk, "loop", [expression, statement]),
  ),
  [SyntaxKind.DoStatement]: handle(isDoStatement, (walk, { expression, statement }) =>
    repeat(walk, "loop", [statement], expression),
  ),
  [SyntaxKind.ReturnStatement]: walkReturn,
  [SyntaxKind.BreakStatement]: leave(["loop", "switch"], "end"),
  [SyntaxKind.ContinueStatement]: leave(["loop"], "next"),
};

/** The names of the replaced arrays become stale too. */
function outdate(
  { names }: Walk,
  stale: ReadonlySet<Node>,
  replaced: ReadonlySet<ArrayNode>,
): ReadonlySet<Node> {
  const changed = [...names].filter(([, arrays]) => !arrays.isDisjointFrom(replaced));
  return stale.union(new Set(changed.map(([name]) => name)));
}

/** The function of a response runs after everything else in the call that creates it. */
function partsOf({ project }: Analysis, node: Node): readonly Node[] {
  const parts = children(node);
  if (!isInvocation(node) || liveBody(project, node) === undefined) {
    return parts;
  }
  const [body] = node.arguments ?? [];
  return [...parts.filter((part) => part !== body), ...(body ? [body] : [])];
}

/** Walks everything in `node`, and then makes the names of all arrays stale that it replaces. */
function walkParts(walk: Walk, node: Node): Stale {
  const stale = follow(walk, partsOf(walk.replacements.analysis, node), walk.stale);
  return stale && outdate(walk, stale, replacedAt(walk.replacements, node));
}

/** The head of a response goes out before the function runs that writes the rest. */
function walkCallback(walk: Walk, node: FunctionNode): Stale {
  const { analysis, byHandlers } = walk.replacements;
  if (!isInlineCallback(analysis.project, node)) {
    return walk.stale;
  }
  const isLive = isLiveCallback(analysis.project, node);
  const stale = isLive ? outdate(walk, walk.stale, byHandlers) : walk.stale;
  return repeat({ ...walk, stale }, "callback", [node.body]);
}

function walkNode(walk: Walk, node: Node): Stale {
  if (isFunctionNode(node)) {
    return walkCallback(walk, node);
  }
  const handler = HANDLERS[node.kind];
  return handler === undefined ? walkParts(walk, node) : handler(walk, node);
}

function namesIn(
  replacements: Replacements,
  nodes: readonly Node[],
): ReadonlyMap<Node, ReadonlySet<ArrayNode>> {
  const entries = nodes.filter(isIdentifier).flatMap((node) => {
    const declaration = declarationOf(replacements.analysis, node);
    const arrays = heldBy(replacements, isMemberName(node) ? node.parent : node);
    return declaration === undefined || arrays.size === 0 ? [] : [[declaration, arrays] as const];
  });
  return new Map(entries);
}

/** Names from outside a function are stale from the start: nobody knows when it runs. */
function checkNames(
  replacements: Replacements,
  home: FunctionNode | undefined,
  parts: readonly Node[],
): void {
  const { project } = replacements.analysis;
  const nodes = parts.flatMap((part) => [part, ...bodyDescendants(project, part)]);
  const names = namesIn(replacements, nodes);
  const outer = [...names.keys()].filter((name) => ownerFunction(project, name) !== home);
  const stale = new Set(outer);
  follow({ replacements, names, targets: [], stale }, parts, stale);
}

function findReplacements(
  analysis: Analysis,
  { registrations, http }: ProgramModel,
  nodes: readonly Node[],
): Replacements {
  const byRoot = new Map<Node, ReadonlySet<ArrayNode>>();
  const handlers = [...registrations.map(({ handler }) => handler), ...routeHandlers(http)];
  const byHandlers = handlers.flatMap((handler) => [...replacedBy({ analysis, byRoot }, handler)]);
  return {
    analysis,
    byRoot,
    all: new Set(replacedIn(analysis, nodes)),
    byHandlers: new Set(byHandlers),
  };
}

/** An inline callback is checked as a part of the function around it. */
function ownsNames({ project }: Analysis, node: FunctionNode): boolean {
  return !isInlineCallback(project, node);
}

export function checkReplacements(analysis: Analysis, model: ProgramModel): void {
  const nodes = projectNodes(analysis);
  const replacements = findReplacements(analysis, model, nodes);
  if (replacements.all.size === 0) {
    return;
  }
  for (const node of nodes) {
    checkHolds(replacements, node);
  }
  for (const node of nodes.filter(isFunctionNode)) {
    const { body } = node;
    if (body !== undefined && ownsNames(analysis, node)) {
      checkNames(replacements, node, [body]);
    }
  }
  const modules = [...analysis.project.modules.values()].map(({ file }) => file);
  checkNames(replacements, undefined, modules);
}
