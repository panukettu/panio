import {
  type BinaryExpression,
  type BindingElement,
  type BreakStatement,
  type CallExpression,
  type ConditionalExpression,
  type ContinueStatement,
  type ElementAccessExpression,
  type ForOfStatement,
  type ForStatement,
  type Identifier,
  type IfStatement,
  type LabeledStatement,
  type NewExpression,
  type Node,
  type Statement,
  type SwitchStatement,
  SyntaxKind,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isBreakStatement,
  isCallExpression,
  isCaseClause,
  isComputedPropertyName,
  isConditionalExpression,
  isContinueStatement,
  isDoStatement,
  isElementAccessExpression,
  isForOfStatement,
  isForStatement,
  isIdentifier,
  isIfStatement,
  isLabeledStatement,
  isNewExpression,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isSpreadElement,
  isSwitchStatement,
  isVariableDeclaration,
  isWhileStatement,
} from "tsrs/ast";

import {
  type NodeHandlers,
  children,
  descendants,
  handle,
  isTypedArray,
  isFunctionNode,
  isLogicalAssignment,
  isMemberName,
  isMemberNode,
  outermost,
  peelLabels,
  unwrap,
  writtenTarget,
} from "../ast.ts";
import { keyOf } from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis, ArrayNode, FunctionNode, ProgramModel, TypeFact } from "../types.ts";
import { arraySource } from "./arrays.ts";
import {
  type Message,
  borrowedMessage,
  holdsBorrowed,
  isBorrowable,
  isUndefinedArg,
  messageReads,
  readText,
} from "./borrowed.ts";
import { arrayCallAt, bodyDescendants, isInlineCallback, ownerFunction } from "./callbacks.ts";
import { addAll } from "./length-steps.ts";
import {
  accessKey,
  arrayName,
  entryOf,
  memberRoot,
  recordProperty,
  replacedArray,
  resolveRef,
} from "./refs.ts";
import { projectNodes } from "./resizes.ts";
import { routeHandlers } from "./routes.ts";
import { isInvocation, isLiveCallback, liveBody } from "./streams.ts";
import { heldOperands } from "./texts.ts";
import { listDevice, textDevice, transferAt } from "./transfers.ts";
import { arraysFor, callsAt, registeredFunctions } from "./usage.ts";

/** The array of a state field, or what a task borrows until the next one is there. */
type Replaced = ArrayNode | Message;

/**
 * After `program.state.xs = ...`, JavaScript lets old names keep the old array, and C has only one
 * place for both. So nothing may hold the array of a field while the field is replaced. Without a
 * heap, a task also has only one place for the messages of each socket, and all tasks share the one
 * for the lists of a device.
 */
interface Replacements {
  readonly analysis: Analysis;
  readonly byRoot: Map<Node, ReadonlySet<Replaced>>;
  /** Everything that some code replaces. */
  readonly all: ReadonlySet<Replaced>;
  /** The arrays and lists that other handlers can replace during an `await`. */
  readonly byHandlers: ReadonlySet<Replaced>;
  readonly messagesIn: (node: Node) => readonly Message[];
}

const NONE: ReadonlySet<Replaced> = new Set();

function isMessage(item: Replaced): item is Message {
  return (
    typeof item === "string" ||
    entryOf(item) !== undefined ||
    (isNewExpression(item) && !isTypedArray(item))
  );
}

function withoutMessages(items: Iterable<Replaced>): ReadonlySet<ArrayNode> {
  return new Set([...items].flatMap((item) => (isMessage(item) ? [] : [item])));
}

function replacedBySelf(analysis: Analysis, node: Node): readonly Replaced[] {
  const message = analysis.heap === undefined ? borrowedMessage(analysis, node) : undefined;
  const replaced = message ?? replacedArray(analysis, node);
  return replaced === undefined ? [] : [replaced];
}

function replacedIn(analysis: Analysis, nodes: readonly Node[]): readonly Replaced[] {
  return nodes.flatMap((node) => replacedBySelf(analysis, node));
}

function omittedDefaults(analysis: Analysis, call: CallExpression): readonly Node[] {
  const callee = resolveRef(analysis, call.expression);
  if (callee?.kind !== "function") {
    return [];
  }
  return [...callee.node.parameters].flatMap(({ initializer }, index) => {
    const passed = call.arguments[index];
    const isOmitted = passed === undefined || isUndefinedArg(analysis, passed);
    return isOmitted && initializer !== undefined ? [initializer] : [];
  });
}

function bindingDefaults(node: Node): readonly Node[] {
  return descendants(node).flatMap((child) =>
    isBindingElement(child) && child.initializer !== undefined ? [child.initializer] : [],
  );
}

function calleeParts({ parameters, body }: FunctionNode): readonly Node[] {
  const defaults = [...parameters].flatMap(({ name }) => bindingDefaults(name));
  return body === undefined ? defaults : [...defaults, body];
}

/** Defaults run at the call site. Parameter destructuring and body run for every call. */
function callParts(analysis: Analysis, call: CallExpression | NewExpression): readonly Node[] {
  const bodies = callsAt(analysis, call).flatMap(({ callee }) => calleeParts(callee));
  return isCallExpression(call) ? [...omittedDefaults(analysis, call), ...bodies] : bodies;
}

/** Replacements in a body or default initializer, including calls through other functions. */
function reachableReplacements(analysis: Analysis, root: Node): ReadonlySet<Replaced> {
  const result = new Set<Replaced>();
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
): ReadonlySet<Replaced> {
  const known = byRoot.get(root);
  if (known !== undefined) {
    return known;
  }
  const result = reachableReplacements(analysis, root);
  byRoot.set(root, result);
  return result;
}

/** What `node` itself replaces, after everything in it was evaluated. */
function replacedAt(replacements: Replacements, node: Node): ReadonlySet<Replaced> {
  const { analysis, byHandlers } = replacements;
  if (isAwaitExpression(node) || transferAt(analysis, node)?.waits === true) {
    return new Set([...byHandlers, ...replacedBySelf(analysis, node)]);
  }
  if (isInvocation(node)) {
    const inner = callParts(analysis, node).flatMap((part) => [...replacedBy(replacements, part)]);
    return new Set([...replacedBySelf(analysis, node), ...inner]);
  }
  return new Set(replacedBySelf(analysis, node));
}

/** What an expression can stand for, or have a part of, that some code replaces. */
function heldBy({ analysis, all, messagesIn }: Replacements, node: Node): ReadonlySet<Replaced> {
  const source = arraySource(resolveRef(analysis, isSpreadElement(node) ? node.expression : node));
  const arrays = source === undefined ? [] : arraysFor(analysis.bindings, source);
  const held = arrays.filter((array) => all.has(array));
  return new Set([...held, ...messagesIn(node)]);
}

function reportMessage({ reporter }: Analysis, node: Node): void {
  const message =
    "the next message, line, list or text of a characteristic or radio can replace the one that this still uses; use it before that and before any `await` that lets another task read one, or set `memory.heap` in panio.config.ts";
  reporter.error(node, "BORROWED_TEXT", message);
}

/** With a heap, the field gets a pointer, so that the old array can live on without it. */
function reportArray(replacements: Replacements, node: Node, arrays: ReadonlySet<ArrayNode>): void {
  const { analysis } = replacements;
  if (analysis.heap !== undefined) {
    addAll(
      analysis.heap.fields,
      [...arrays].map((array) => outermost(array).parent),
    );
    return;
  }
  const [array] = arrays;
  const name = array ? arrayName(analysis, array) : "xs";
  const message = `\`program.state.${name}\` can be replaced while this still uses the old array; read \`program.state.${name}\` again afterwards, or set \`memory.heap\` in panio.config.ts`;
  analysis.reporter.error(node, "ARRAY_REPLACED", message);
}

function report(replacements: Replacements, node: Node, held: ReadonlySet<Replaced>): void {
  if ([...held].some(isMessage)) {
    reportMessage(replacements.analysis, node);
  } else {
    reportArray(replacements, node, withoutMessages(held));
  }
}

/* ---- Expressions and loops that are not done with an array ---- */

/** An array that is still needed after `during` has run. */
interface Hold {
  readonly array: Node;
  readonly during: readonly Node[];
}

/** A transfer needs its arrays until it is done, while other handlers run. */
function transferHolds(analysis: Analysis, node: CallExpression): readonly Hold[] {
  const { tx, rx, waits } = transferAt(analysis, node) ?? { waits: false };
  return waits ? [tx, rx].flatMap((array) => (array ? [{ array, during: [node] }] : [])) : [];
}

/** Each value is used after those that follow have run. */
function lateHolds(values: readonly Node[]): readonly Hold[] {
  return values.map((array, index) => ({ array, during: values.slice(index + 1) }));
}

/** A call needs its receiver after all arguments, and each argument after those that follow. */
function callHolds(analysis: Analysis, node: CallExpression): readonly Hold[] {
  const values = [...node.arguments, ...omittedDefaults(analysis, node)];
  const receiver = arrayCallAt(analysis.project, node)?.receiver;
  return [
    ...(receiver ? [{ array: receiver, during: values }] : []),
    ...lateHolds(values),
    ...lateHolds(heldOperands(analysis, node)),
    ...transferHolds(analysis, node),
  ];
}

function holdsAt(analysis: Analysis, node: Node): readonly Hold[] {
  if (isCallExpression(node)) {
    return callHolds(analysis, node);
  }
  if (isForOfStatement(node)) {
    return [{ array: node.expression, during: [node.initializer, node.statement] }];
  }
  if (isElementAccessExpression(node)) {
    return [{ array: node.expression, during: [node.argumentExpression] }];
  }
  const target = isBinaryExpression(node) ? writtenTarget(node) : undefined;
  return isBinaryExpression(node) && target && isElementAccessExpression(target)
    ? [{ array: target.expression, during: [node.right] }]
    : [];
}

/** Whether `node` only leads to what an assignment changes: `names` in `names[0] = "me"`. */
function isStored(node: Node): boolean {
  const outer = outermost(node);
  const { parent } = outer;
  if (isPropertyAccessExpression(parent) || isElementAccessExpression(parent)) {
    return parent.expression === outer && isStored(parent);
  }
  return (
    isBinaryExpression(parent) &&
    parent.operatorToken.kind === SyntaxKind.EqualsToken &&
    parent.left === outer
  );
}

/** Storing into an array of texts does not read those that are there. */
function heldDuring(replacements: Replacements, array: Node): ReadonlySet<Replaced> {
  const held = heldBy(replacements, array);
  return isStored(array) ? withoutMessages(held) : held;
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
    const held = heldDuring(replacements, array);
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

/** What gets new values on its own: a variable, or a field of the object in it. */
interface Part {
  readonly path: readonly string[];
}

/** What is behind a name that some code replaces. */
interface Held {
  readonly replaced: ReadonlySet<Replaced>;
  readonly parts: readonly Part[];
}

/** Parts whose value was replaced since they got it; `undefined` where no code can run. */
type Stale = ReadonlySet<Part> | undefined;

/** What `break`, `continue` or the `return` of a callback leaves. */
interface Target {
  readonly kind: "loop" | "switch" | "block" | "callback";
  readonly labels?: readonly string[] | undefined;
  /** What is stale at the start of the next round. */
  next?: Stale;
  /** What is stale behind it. */
  end?: Stale;
}

interface Walk {
  readonly replacements: Replacements;
  readonly names: ReadonlyMap<Node, Held>;
  readonly targets: Target[];
  readonly stale: ReadonlySet<Part>;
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
    return owner?.kind === "record"
      ? recordProperty(owner.node, node.text, analysis)?.parent
      : undefined;
  }
  const binding = resolveBinding(analysis.project, node);
  return binding?.kind === "declaration" ? binding.node : undefined;
}

/** The paths of all fields that can hold a part of a message; a union only changes as a whole. */
function fieldPaths(fact: TypeFact | undefined): readonly (readonly string[])[] {
  const fields = fact?.kind === "struct" && fact.role === "record" ? fact.fields : [];
  const paths = fields
    .filter(({ type }) => holdsBorrowed(type))
    .flatMap((field) => fieldPaths(field.type).map((path) => [keyOf(field), ...path]));
  return paths.length === 0 ? [[]] : paths;
}

function partsIn({ project }: Analysis, declaration: Node): readonly Part[] {
  const isVariable =
    isVariableDeclaration(declaration) ||
    isBindingElement(declaration) ||
    isParameterDeclaration(declaration);
  const name = isVariable ? declaration.name : undefined;
  return fieldPaths(name && project.facts.ofNode.get(name)).map((path) => ({ path }));
}

/** The `msg.value.data` in `msg.value.data.length` for the name `msg`, and the path to it. */
interface Access extends Part {
  readonly node: Node;
}

function accessOf(analysis: Analysis, node: Node, path: readonly string[] = []): Access {
  const outer = outermost(node);
  const { parent } = outer;
  const key =
    isMemberNode(parent) && parent.expression === outer ? accessKey(analysis, parent) : undefined;
  return key !== undefined && !isBorrowable(analysis, node)
    ? accessOf(analysis, parent, [...path, key])
    : { node, path };
}

function startsWith({ path }: Part, start: Part): boolean {
  return start.path.every((name, index) => path[index] === name);
}

/** The parts of a message that do not refer to it, such as its kind, stay as they are. */
function isOutdated({ replacements, stale }: Walk, name: Node, { replaced, parts }: Held): boolean {
  const { analysis, messagesIn } = replacements;
  const access = accessOf(analysis, name);
  const isStale = parts.some(
    (part) => stale.has(part) && (startsWith(part, access) || startsWith(access, part)),
  );
  const isRead =
    ![...replaced].some(isMessage) ||
    (messagesIn(access.node).length > 0 && !isStored(access.node));
  return isStale && isRead;
}

function walkName(walk: Walk, node: Identifier): Stale {
  const { replacements, names, stale } = walk;
  const declaration = declarationOf(replacements.analysis, node);
  const held = declaration && names.get(declaration);
  if (held !== undefined && isOutdated(walk, node, held)) {
    report(replacements, node, held.replaced);
  }
  return stale;
}

function elementDeclaration(analysis: Analysis, node: ElementAccessExpression): Node | undefined {
  const key = accessKey(analysis, node);
  const owner = key === undefined ? undefined : resolveRef(analysis, node.expression);
  return owner?.kind === "record" && key !== undefined
    ? recordProperty(owner.node, key, analysis)?.parent
    : undefined;
}

function walkElementAccess(walk: Walk, node: ElementAccessExpression): Stale {
  const stale = walkParts(walk, node);
  if (stale === undefined) {
    return undefined;
  }
  const declaration = elementDeclaration(walk.replacements.analysis, node);
  const held = declaration && walk.names.get(declaration);
  if (held !== undefined && isOutdated({ ...walk, stale }, node, held)) {
    report(walk.replacements, node, held.replaced);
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

function walkOptional(walk: Walk, node: Node | undefined, start: Stale): Stale {
  return start && node ? join(follow(walk, [node], start), start) : start;
}

function computedKeyExpression({ propertyName }: BindingElement): Node | undefined {
  return propertyName !== undefined && isComputedPropertyName(propertyName)
    ? propertyName.expression
    : undefined;
}

function walkBindingElement(walk: Walk, node: BindingElement): Stale {
  const afterKey = follow(walk, [computedKeyExpression(node)], walk.stale);
  const afterDefault = walkOptional(walk, node.initializer, afterKey);
  const nested = node.name && !isIdentifier(node.name) ? node.name : undefined;
  const afterNested = follow(walk, [nested], afterDefault);
  return afterNested?.difference(new Set(walk.names.get(node)?.parts));
}

/** The names get their arrays again when their declaration runs. */
function walkDeclaration(walk: Walk, node: Node): Stale {
  const fresh = walk.names.get(node)?.parts ?? [];
  if (!isVariableDeclaration(node)) {
    return follow(walk, children(node), walk.stale)?.difference(new Set(fresh));
  }
  const afterInit = follow(walk, [node.initializer], walk.stale);
  const afterName = isIdentifier(node.name) ? afterInit : follow(walk, [node.name], afterInit);
  return afterName?.difference(new Set(fresh));
}

/** Two rounds are enough: a name that the first one leaves alone stays as it is. */
function repeat(
  walk: Walk,
  kind: Target["kind"],
  parts: readonly (Node | undefined)[],
  afterContinue?: Node,
  labels?: readonly string[],
): Stale {
  let start: Stale = walk.stale;
  let end: Stale;
  for (let round = 0; round < 2; round += 1) {
    const target: Target = { kind, labels };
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

/** The parts that an assignment to `target` replaces: those of `box.last`, or all of `box`. */
function storedParts({ replacements, names }: Walk, target: Node): readonly Part[] {
  const { analysis } = replacements;
  const name = memberRoot(analysis, target);
  const declaration = isIdentifier(name) ? declarationOf(analysis, name) : undefined;
  const access = accessOf(analysis, name);
  const parts = declaration && access.node === target ? names.get(declaration)?.parts : undefined;
  return parts?.filter((part) => startsWith(part, access)) ?? [];
}

/** What is stored is not stale. */
function walkAssignment(walk: Walk, node: BinaryExpression): Stale {
  const target = unwrap(node.left);
  const stale = isIdentifier(target)
    ? follow(walk, [node.right], walk.stale)
    : walkParts(walk, node);
  return stale?.difference(new Set(storedParts(walk, target)));
}

const SHORT_CIRCUITS = new Set([
  SyntaxKind.AmpersandAmpersandToken,
  SyntaxKind.BarBarToken,
  SyntaxKind.QuestionQuestionToken,
]);

function walkBinary(walk: Walk, node: BinaryExpression): Stale {
  const { left, operatorToken, right } = node;
  if (operatorToken.kind === SyntaxKind.EqualsToken) {
    return walkAssignment(walk, node);
  }
  return SHORT_CIRCUITS.has(operatorToken.kind) || isLogicalAssignment(operatorToken.kind)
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

function walkSwitch(walk: Walk, node: SwitchStatement, labels?: readonly string[]): Stale {
  const { clauses } = node.caseBlock;
  const { matched, start } = caseEntries(walk, node);
  const target: Target = { kind: "switch", labels };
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

function leaveTarget(
  { targets, stale }: Walk,
  kinds: readonly Target["kind"][],
  part: "next" | "end",
  label?: string,
): Stale {
  const target = targets.findLast(
    ({ kind, labels }) =>
      kinds.includes(kind) && (label === undefined || labels?.includes(label) === true),
  );
  if (target !== undefined) {
    target[part] = join(target[part], stale);
  }
  return undefined;
}

function walkBreak(walk: Walk, { label }: BreakStatement): Stale {
  const kinds: readonly Target["kind"][] =
    label === undefined ? ["loop", "switch"] : ["loop", "switch", "block"];
  return leaveTarget(walk, kinds, "end", label?.text);
}

function walkContinue(walk: Walk, { label }: ContinueStatement): Stale {
  return leaveTarget(walk, ["loop"], "next", label?.text);
}

function walkReturn(walk: Walk, node: Node): Stale {
  const stale = follow(walk, children(node), walk.stale);
  return stale && leaveTarget({ ...walk, stale }, ["callback"], "next");
}

function walkFor(walk: Walk, node: ForStatement, labels?: readonly string[]): Stale {
  const { initializer, condition, statement, incrementor } = node;
  const stale = follow(walk, [initializer], walk.stale);
  return stale && repeat({ ...walk, stale }, "loop", [condition, statement], incrementor, labels);
}

function walkForOf(
  walk: Walk,
  { initializer, expression, statement }: ForOfStatement,
  labels?: readonly string[],
): Stale {
  const stale = follow(walk, [expression], walk.stale);
  return stale && repeat({ ...walk, stale }, "loop", [initializer, statement], undefined, labels);
}

function walkLabeledBlock(walk: Walk, statement: Statement, labels: readonly string[]): Stale {
  const target: Target = { kind: "block", labels };
  walk.targets.push(target);
  const stale = walkNode(walk, statement);
  walk.targets.pop();
  return join(stale, target.end);
}

function walkLabeled(walk: Walk, node: LabeledStatement): Stale {
  const { labels, statement } = peelLabels(node);
  if (isForStatement(statement)) {
    return walkFor(walk, statement, labels);
  }
  if (isForOfStatement(statement)) {
    return walkForOf(walk, statement, labels);
  }
  if (isWhileStatement(statement)) {
    return repeat(walk, "loop", [statement.expression, statement.statement], undefined, labels);
  }
  if (isDoStatement(statement)) {
    return repeat(walk, "loop", [statement.statement], statement.expression, labels);
  }
  if (isSwitchStatement(statement)) {
    return walkSwitch(walk, statement, labels);
  }
  return walkLabeledBlock(walk, statement, labels);
}

const HANDLERS: NodeHandlers<Walk, Stale> = {
  [SyntaxKind.ElementAccessExpression]: handle(isElementAccessExpression, walkElementAccess),
  [SyntaxKind.Identifier]: handle(isIdentifier, walkName),
  [SyntaxKind.BindingElement]: handle(isBindingElement, walkBindingElement),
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
  [SyntaxKind.LabeledStatement]: handle(isLabeledStatement, walkLabeled),
  [SyntaxKind.ForStatement]: handle(isForStatement, walkFor),
  [SyntaxKind.ForOfStatement]: handle(isForOfStatement, walkForOf),
  [SyntaxKind.WhileStatement]: handle(isWhileStatement, (walk, { expression, statement }) =>
    repeat(walk, "loop", [expression, statement]),
  ),
  [SyntaxKind.DoStatement]: handle(isDoStatement, (walk, { expression, statement }) =>
    repeat(walk, "loop", [statement], expression),
  ),
  [SyntaxKind.ReturnStatement]: walkReturn,
  [SyntaxKind.BreakStatement]: handle(isBreakStatement, walkBreak),
  [SyntaxKind.ContinueStatement]: handle(isContinueStatement, walkContinue),
};

/** The names of what was replaced become stale too. */
function outdate(
  { names }: Walk,
  stale: ReadonlySet<Part>,
  replaced: ReadonlySet<Replaced>,
): ReadonlySet<Part> {
  const changed = [...names.values()].filter((held) => !held.replaced.isDisjointFrom(replaced));
  return stale.union(new Set(changed.flatMap(({ parts }) => parts)));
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

/** Walks everything in `node`, and then makes the names of all that it replaces stale. */
function walkParts(walk: Walk, node: Node): Stale {
  const stale = follow(walk, partsOf(walk.replacements.analysis, node), walk.stale);
  return stale && outdate(walk, stale, replacedAt(walk.replacements, node));
}

function paramBindings({ parameters }: FunctionNode): readonly Node[] {
  return [...parameters].flatMap(({ name }) => (isIdentifier(name) ? [] : [name]));
}

/** The head of a response goes out before the function runs that writes the rest, and `until` checks
 * its condition after a pause. */
function walkCallback(walk: Walk, node: FunctionNode): Stale {
  const { analysis, byHandlers } = walk.replacements;
  if (!isInlineCallback(analysis.project, node)) {
    return walk.stale;
  }
  const isLater =
    isLiveCallback(analysis.project, node) || analysis.project.facts.conditions.has(node);
  const stale = isLater ? outdate(walk, walk.stale, byHandlers) : walk.stale;
  return repeat({ ...walk, stale }, "callback", [...paramBindings(node), node.body]);
}

function walkNode(walk: Walk, node: Node): Stale {
  if (isFunctionNode(node)) {
    return walkCallback(walk, node);
  }
  const handler = HANDLERS[node.kind];
  return handler === undefined ? walkParts(walk, node) : handler(walk, node);
}

function nameEntry(
  replacements: Replacements,
  node: Identifier | ElementAccessExpression,
): readonly [Node, Held] | undefined {
  const { analysis } = replacements;
  const declaration = isIdentifier(node)
    ? declarationOf(analysis, node)
    : elementDeclaration(analysis, node);
  const target = isIdentifier(node) && isMemberName(node) ? node.parent : node;
  const replaced = heldBy(replacements, target);
  return declaration === undefined || replaced.size === 0
    ? undefined
    : [declaration, { replaced, parts: partsIn(analysis, declaration) }];
}

function namesIn(replacements: Replacements, nodes: readonly Node[]): ReadonlyMap<Node, Held> {
  const entries = nodes.flatMap((node) => {
    if (!isIdentifier(node) && !isElementAccessExpression(node)) {
      return [];
    }
    const entry = nameEntry(replacements, node);
    return entry ? [entry] : [];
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
  const outer = [...names].filter(([name]) => ownerFunction(project, name) !== home);
  const stale = new Set(outer.flatMap(([, held]) => held.parts));
  follow({ replacements, names, targets: [], stale }, parts, stale);
}

/**
 * What each task that can run beside the others replaces. The runs of a handler never overlap, but
 * every connection can run any of the routes.
 */
function replacedByTasks(
  context: Pick<Replacements, "analysis" | "byRoot">,
  model: ProgramModel,
): readonly ReadonlySet<Replaced>[] {
  const { registrations, http } = model;
  const routes = routeHandlers(http).flatMap((handler) => [...replacedBy(context, handler)]);
  return [
    ...registrations.flatMap(registeredFunctions).map((node) => replacedBy(context, node)),
    ...Array.from({ length: http.server?.maxConnections ?? 1 }, () => new Set(routes)),
  ];
}

/** A task only holds a list or text that it has read, so it takes a second one to replace that. */
function sharedDevices(
  analysis: Analysis,
  tasks: readonly ReadonlySet<Replaced>[],
  nodes: readonly Node[],
): readonly Message[] {
  const read = nodes.flatMap(
    (node) =>
      listDevice(analysis, node) ?? textDevice(analysis, node) ?? readText(analysis, node) ?? [],
  );
  return [...new Set(read)].filter(
    (device) => tasks.filter((replaced) => replaced.has(device)).length > 1,
  );
}

function findReplacements(
  analysis: Analysis,
  model: ProgramModel,
  nodes: readonly Node[],
): Replacements {
  const byRoot = new Map<Node, ReadonlySet<Replaced>>();
  const tasks = replacedByTasks({ analysis, byRoot }, model);
  const arrays = withoutMessages(tasks.flatMap((replaced) => [...replaced]));
  const all = new Set(replacedIn(analysis, nodes));
  return {
    analysis,
    byRoot,
    all,
    byHandlers: new Set([...arrays, ...sharedDevices(analysis, tasks, nodes)]),
    messagesIn: [...all].some(isMessage) ? messageReads(analysis, nodes) : () => [],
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
      checkNames(replacements, node, [...paramBindings(node), body]);
    }
  }
  const modules = [...analysis.project.modules.values()].map(({ file }) => file);
  checkNames(replacements, undefined, modules);
}
