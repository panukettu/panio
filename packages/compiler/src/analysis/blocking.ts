import {
  type BinaryExpression,
  type BindingElement,
  type BreakStatement,
  type CallExpression,
  type ContinueStatement,
  type DoStatement,
  type Expression,
  type ForStatement,
  type LabeledStatement,
  type Node,
  SyntaxKind,
  type WhileStatement,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isBlock,
  isBreakStatement,
  isCallExpression,
  isContinueStatement,
  isDoStatement,
  isExpression,
  isForOfStatement,
  isForStatement,
  isIdentifier,
  isIfStatement,
  isLabeledStatement,
  isParameterDeclaration,
  isPartOfTypeNode,
  isReturnStatement,
  isSourceFile,
  isSwitchStatement,
  isVariableDeclaration,
  isWhileStatement,
} from "tsrs/ast";

import {
  contains,
  enclosingFunction,
  isAsync,
  isMemberName,
  isMemberNode,
  ownDescendants,
  unwrap,
  writtenTarget,
} from "../ast.ts";
import { unalias } from "../scope.ts";
import type { Analysis, CoreId, MemberRef, ProgramDevice, ProgramModel, Ref } from "../types.ts";
import { arraySource, changeAt } from "./arrays.ts";
import { arrayCallAt, bodyDescendants, ownerFunction } from "./callbacks.ts";
import { type ClockName, type Place, clockAt, isOrderTest, placeAt } from "./clocks.ts";
import { codeOf, conditionsOf } from "./conditions.ts";
import { evaluate } from "./constants.ts";
import { addAll } from "./length-steps.ts";
import { accessKey, bindingElementRef, resolveRef, rootOf } from "./refs.ts";
import { routeHandlers } from "./routes.ts";
import { calledFunctions, registeredFunctions } from "./usage.ts";

type Loop = WhileStatement | DoStatement | ForStatement;

/** What a condition can depend on, and what a call can do. */
type Kind =
  /** The loop, the other core or something unknown can change it. */
  | "changing"
  /** Only another task or handler can change it. */
  | "shared"
  /** Nothing changes it. */
  | "fixed"
  /** The radio changes it. */
  | "link"
  /** The level of a pin, which can change within microseconds. */
  | "pin"
  | "channelRead"
  | "channelUse"
  | "deviceUse"
  /** Nobody knows what it does. */
  | "open"
  | ClockName;

/** Methods that only read something. */
const DEVICE_READS: Partial<Record<ProgramDevice["kind"], Readonly<Record<string, Kind>>>> = {
  Ble: { isConnected: "link" },
  BleCentral: { isConnected: "link" },
  Button: { isPressed: "shared" },
  In: { read: "pin", active: "pin" },
  Wifi: { isConnected: "link" },
};

const CHANNEL_READS = new Set(["isEmpty", "isFull", "length"]);

/** Functions of the library that change nothing, and always result in the same. */
const PURE_BUILTINS =
  /^(?:as[FIU]\d+|clamp|err|isErr|isOk|log|mapRange|ms|ok|rgb565|sec|sleep|us)$/u;

/** `sleep` cannot wait for less. */
const SHORTEST_SLEEP_US = 1000;

/* ---- Calls ---- */

/** `undefined` for a function whose result only depends on its arguments. */
function builtinKind(name: string): Kind | undefined {
  if (name === "now" || name === "nowUs") {
    return name;
  }
  return PURE_BUILTINS.test(name) ? undefined : "open";
}

function deviceKind(device: ProgramDevice | undefined, name: string): Kind {
  if (device === undefined) {
    return "open";
  }
  const reads = DEVICE_READS[device.kind];
  return reads !== undefined && Object.hasOwn(reads, name)
    ? (reads[name] ?? "deviceUse")
    : "deviceUse";
}

function memberKind({ devices }: ProgramModel, { owner, name }: MemberRef): Kind | undefined {
  const root = rootOf(owner);
  if (root.kind !== "instance") {
    return root.kind === "global" && name !== "random" ? undefined : "open";
  }
  if (root.className === "Channel") {
    return CHANNEL_READS.has(name) ? "channelRead" : "channelUse";
  }
  return deviceKind(devices.get(root.node), name);
}

/** Whether `node` calls a method of a string or an array, which can only change the array. */
function isValueCall({ project }: Analysis, node: CallExpression): boolean {
  const callee = unwrap(node.expression);
  const receiver = isMemberNode(callee) ? unwrap(callee.expression) : callee;
  return (
    project.facts.ofNode.get(receiver)?.kind === "scalar" ||
    arrayCallAt(project, node) !== undefined
  );
}

function isPureCallee(callee: Ref | undefined): boolean {
  return callee?.kind === "function" || callee?.kind === "global";
}

function callKind(analysis: Analysis, model: ProgramModel, node: CallExpression): Kind | undefined {
  const callee = resolveRef(analysis, node.expression);
  if (callee?.kind === "builtin") {
    return builtinKind(callee.name);
  }
  if (callee?.kind === "member") {
    return memberKind(model, callee);
  }
  return isPureCallee(callee) || isValueCall(analysis, node) ? undefined : "open";
}

/* ---- What code changes ---- */

interface Effects {
  /** Variables, and names of state fields. */
  readonly places: ReadonlySet<Place>;
  readonly calls: ReadonlySet<Kind | undefined>;
  readonly changesArrays: boolean;
}

/** All nodes that run when `node` does, also in the functions that it calls. */
function runNodes(analysis: Analysis, node: Node): readonly Node[] {
  const called = [...calledFunctions(analysis, node)].filter((callee) => callee !== node);
  return [node, ...[node, ...called].flatMap((root) => bodyDescendants(analysis.project, root))];
}

/** What an assignment changes; for a field of an object, the variable that holds it. */
function writtenPlace(analysis: Analysis, target: Node): Place | undefined {
  const place = placeAt(analysis, target);
  return place === undefined && isMemberNode(target) && accessKey(analysis, target) !== undefined
    ? writtenPlace(analysis, unwrap(target.expression))
    : place;
}

function effectsOf(analysis: Analysis, model: ProgramModel, nodes: readonly Node[]): Effects {
  const calls = nodes.filter(isCallExpression);
  const targets = nodes.flatMap((node) => writtenTarget(node) ?? []);
  return {
    places: new Set(targets.flatMap((target) => writtenPlace(analysis, target) ?? [])),
    calls: new Set(calls.map((node) => callKind(analysis, model, node))),
    changesArrays:
      nodes.some((node) => changeAt(analysis, node) !== undefined) ||
      targets.some((target) => arraySource(resolveRef(analysis, target)) !== undefined),
  };
}

/* ---- How a loop ends ---- */

function isLoop(node: Node): node is Loop {
  return isWhileStatement(node) || isDoStatement(node) || isForStatement(node);
}

function lastExpression(node: Expression): Expression {
  const inner = unwrap(node);
  if (isBinaryExpression(inner) && inner.operatorToken.kind === SyntaxKind.CommaToken) {
    return lastExpression(inner.right);
  }
  return isExpression(inner) ? inner : node;
}

/** What decides which way a statement goes on. */
function conditionOf(node: Node): Expression | undefined {
  if (isForStatement(node)) {
    return node.condition && lastExpression(node.condition);
  }
  const hasCondition = isWhileStatement(node) || isDoStatement(node) || isIfStatement(node);
  return hasCondition ? lastExpression(node.expression) : undefined;
}

function labeledAncestor(node: Node, label: string): LabeledStatement | undefined {
  let current = node.parent;
  while (!isSourceFile(current)) {
    if (isLabeledStatement(current) && current.label.text === label) {
      return current;
    }
    current = current.parent;
  }
  return undefined;
}

function sameLoop(labeled: LabeledStatement, loop: Loop): boolean {
  let inner: Node = labeled.statement;
  while (isLabeledStatement(inner)) {
    inner = inner.statement;
  }
  return inner === loop;
}

function isBreakExit(loop: Loop, node: BreakStatement): boolean {
  if (node.label !== undefined) {
    const labeled = labeledAncestor(node, node.label.text);
    return labeled !== undefined && contains(labeled, loop);
  }
  let target = node.parent;
  while (!isLoop(target) && !isForOfStatement(target) && !isSwitchStatement(target)) {
    target = target.parent;
  }
  return target === loop;
}

/** Whether `node` is a `return`, or a `break`/`continue` that leaves `loop`. */
function isExit(loop: Loop, node: Node): boolean {
  if (isContinueStatement(node)) {
    const labeled = node.label && labeledAncestor(node, node.label.text);
    return labeled !== undefined && contains(labeled, loop) && !sameLoop(labeled, loop);
  }
  return isBreakStatement(node) ? isBreakExit(loop, node) : isReturnStatement(node);
}

function breaksLabel(node: LabeledStatement): boolean {
  const { text } = node.label;
  return ownDescendants(node).some(
    (child) => isBreakStatement(child) && child.label?.text === text,
  );
}

/** Whether the loop is over on every way through `node`. */
function alwaysEnds(loop: Loop, node: Node): boolean {
  if (isBlock(node)) {
    const goesOn = ownDescendants(node).some(
      (child) => isContinueStatement(child) && !isExit(loop, child),
    );
    return !goesOn && node.statements.some((statement) => alwaysEnds(loop, statement));
  }
  if (isLabeledStatement(node)) {
    return !breaksLabel(node) && alwaysEnds(loop, node.statement);
  }
  if (!isIfStatement(node)) {
    return isExit(loop, node);
  }
  const ways = [node.thenStatement, node.elseStatement];
  return ways.every((way) => way !== undefined && alwaysEnds(loop, way));
}

/** Whether a loop can go on to a second round without a pause. */
function repeats(loop: Loop): boolean {
  const isOnWayOut = (node: Node): boolean =>
    node !== loop && (alwaysEnds(loop, node) || isOnWayOut(node.parent));
  const nodes = ownDescendants(loop);
  const pauses = nodes.filter(isAwaitExpression);
  // A `switch` can leave in ways that are not worth telling apart.
  const isUnclear = nodes
    .filter(isSwitchStatement)
    .some((node) => ownDescendants(node).some((child) => isExit(loop, child)));
  return !isUnclear && pauses.every(isOnWayOut) && !alwaysEnds(loop, loop.statement);
}

function isLoopContinue(loop: Loop, node: ContinueStatement): boolean {
  if (node.label !== undefined) {
    const labeled = labeledAncestor(node, node.label.text);
    return labeled !== undefined && sameLoop(labeled, loop);
  }
  let target = node.parent;
  while (!isLoop(target) && !isForOfStatement(target)) {
    target = target.parent;
  }
  return target === loop;
}

function isBypass(loop: Loop, exits: readonly Node[], node: Node): boolean {
  if (isContinueStatement(node)) {
    return isLoopContinue(loop, node);
  }
  if (!isBreakStatement(node) || node.label === undefined) {
    return false;
  }
  const labeled = labeledAncestor(node, node.label.text);
  return (
    labeled !== undefined &&
    contains(loop, labeled) &&
    exits.some((exit) => contains(labeled, exit))
  );
}

/** What decides whether a loop ends; `undefined` if nothing can end it. */
function endConditions(analysis: Analysis, loop: Loop): readonly Expression[] | undefined {
  const nodes = ownDescendants(loop);
  const exits = nodes.filter((node) => isExit(loop, node));
  const jumps =
    exits.length === 0 ? [] : [...exits, ...nodes.filter((node) => isBypass(loop, exits, node))];
  const around = nodes.filter((node) => jumps.some((jump) => contains(node, jump)));
  const inside = around.flatMap((node) => conditionOf(node) ?? []);
  const condition = conditionOf(loop);
  if (condition === undefined || Boolean(evaluate(analysis, condition))) {
    return exits.length === 0 ? undefined : inside;
  }
  return [condition, ...inside];
}

/* ---- What a loop waits for ---- */

interface LoopScope {
  readonly analysis: Analysis;
  readonly model: ProgramModel;
  readonly loop: Loop;
  /** What the loop changes. */
  readonly own: Effects;
  /** What changes at the same time, on the other core. */
  readonly parallel: Effects | undefined;
  /** Whether it runs with a condition, which cannot wait for anything. */
  readonly isInCondition: boolean;
}

/** Whether `variable` is one of a callback in the loop, or of a function that the loop calls. */
function isHidden({ loop }: LoopScope, node: Node, variable: Node): boolean {
  return contains(loop, node)
    ? isParameterDeclaration(variable) && contains(loop, variable)
    : enclosingFunction(variable) !== undefined;
}

interface Reading {
  readonly kind?: Kind;
  readonly nodes?: readonly Node[];
}

function bindingSourceNode(node: BindingElement): Node | undefined {
  let current: Node = node;
  while (isBindingElement(current)) {
    current = current.parent.parent;
  }
  return isVariableDeclaration(current) ? current.initializer : undefined;
}

function readRef(scope: LoopScope, ref: Ref): Kind | undefined {
  const { model, own, parallel } = scope;
  if (ref.kind === "member") {
    return memberKind(model, ref);
  }
  if (ref.kind === "stateField") {
    const isWritten = [own, parallel].some((effects) => effects?.places.has(ref.name));
    return isWritten ? "changing" : "shared";
  }
  const array = arraySource(ref);
  return array && readArray(scope, array);
}

function readBinding(scope: LoopScope, node: BindingElement): Reading {
  const ref = bindingElementRef(scope.analysis, node);
  const kind = ref && readRef(scope, ref);
  const source = kind === undefined ? bindingSourceNode(node) : undefined;
  if (kind === undefined && source === undefined) {
    return { kind: "changing" };
  }
  const nodes = [source, node.initializer].filter((part) => part !== undefined);
  return { ...(kind !== undefined && { kind }), ...(nodes.length > 0 && { nodes }) };
}

/** For a variable of the loop itself, the value that it gets in each round. */
function readVariable(scope: LoopScope, node: Node): Reading | undefined {
  const { analysis, loop, own } = scope;
  const variable = placeAt(analysis, node);
  if (typeof variable !== "object" || isHidden(scope, node, variable)) {
    return undefined;
  }
  if (own.places.has(variable)) {
    return { kind: "changing" };
  }
  if (!contains(loop.statement, variable)) {
    return { kind: "fixed" };
  }
  if (isBindingElement(variable)) {
    return readBinding(scope, variable);
  }
  const value = isVariableDeclaration(variable) ? variable.initializer : undefined;
  return value === undefined ? { kind: "changing" } : { nodes: [value] };
}

function readArray({ analysis, own }: LoopScope, array: Node): Kind {
  if (own.changesArrays) {
    return "changing";
  }
  return ownerFunction(analysis.project, array) === undefined ? "shared" : "fixed";
}

function readName(scope: LoopScope, node: Node): Reading | undefined {
  const ref = resolveRef(scope.analysis, node);
  if (ref === undefined) {
    return readVariable(scope, node);
  }
  const kind = readRef(scope, ref);
  return kind === undefined ? undefined : { kind };
}

/** What the value of `node` depends on, apart from its parts, or expressions that give it. */
function readingOf(scope: LoopScope, node: Node): Reading | undefined {
  const { analysis, model } = scope;
  if (isCallExpression(node)) {
    const kind = callKind(analysis, model, node);
    return kind === undefined ? undefined : { kind };
  }
  const isName = isIdentifier(node) && !isMemberName(node) && !isPartOfTypeNode(node);
  const isRead = isName || isMemberNode(node);
  return isRead && evaluate(analysis, node) === undefined ? readName(scope, node) : undefined;
}

interface Readings {
  /** The first node of each kind. */
  readonly kinds: ReadonlyMap<Kind, Node>;
  readonly tests: readonly BinaryExpression[];
}

/** Everything that decides whether the loop ends, also in helpers and in variables of the loop. */
function readingsOf(scope: LoopScope, conditions: readonly Node[]): Readings {
  const nodes = new Set(conditions.flatMap((node) => runNodes(scope.analysis, node)));
  const kinds = new Map<Kind, Node>();
  for (const node of nodes) {
    const reading = readingOf(scope, node);
    if (reading?.nodes !== undefined) {
      addAll(
        nodes,
        reading.nodes.flatMap((part) => runNodes(scope.analysis, part)),
      );
    }
    if (reading?.kind !== undefined && !kinds.has(reading.kind)) {
      kinds.set(reading.kind, node);
    }
  }
  return { kinds, tests: [...nodes].filter(isOrderTest) };
}

/** Whether the loop, the other core or something unknown can end the loop. */
function canChange({ own, parallel }: LoopScope, { kinds }: Readings): boolean {
  const usesChannels = [own, parallel].some((effects) => effects?.calls.has("channelUse"));
  return (
    own.calls.has("open") ||
    (["changing", "open", "deviceUse", "channelUse"] as const).some((kind) => kinds.has(kind)) ||
    (kinds.has("channelRead") && usesChannels)
  );
}

/* ---- Messages ---- */

/** Whether `sleep` could wait for as long as a test of the clock; `undefined` for other tests. */
function isLongTest(analysis: Analysis, { left, right }: BinaryExpression): boolean | undefined {
  const clocks = [left, right]
    .flatMap((side) => runNodes(analysis, unalias(analysis.project, side)))
    .flatMap((node) => clockAt(analysis, node) ?? []);
  if (clocks.length === 0) {
    return undefined;
  }
  const limit = evaluate(analysis, left) ?? evaluate(analysis, right);
  const isMicros = clocks.includes("nowUs");
  if (typeof limit !== "number") {
    // In microseconds, a limit that only the device knows can be too short.
    return !isMicros;
  }
  return limit >= (isMicros ? SHORTEST_SLEEP_US : 1);
}

function isLongWait(analysis: Analysis, { kinds, tests }: Readings): boolean {
  const waits = tests.flatMap((test) => isLongTest(analysis, test) ?? []);
  const isTimed = kinds.has("now") || kinds.has("nowUs");
  return !isTimed || (waits.length > 0 && waits.every(Boolean));
}

/** How a loop can let others run, depending on what is around it. */
function adviceFor(
  { analysis, loop, isInCondition }: LoopScope,
  runner: Runner,
  pause = "await",
): string {
  if (isInCondition) {
    return "a condition or watched function that is not `async` has to end at once, so return what this loop waits for";
  }
  const home = ownerFunction(analysis.project, loop);
  const inside = `\`${pause}\` inside it`;
  if (runner === "boot" || home === undefined) {
    return `move it into a task started with \`program.spawn\`, and ${inside}`;
  }
  return isAsync(home) ? inside : `make its function \`async\`, and ${inside}`;
}

/** `until` can wait for state and devices, but not for a channel. */
function pauseFor({ kinds }: Readings): string {
  return kinds.has("shared") && !kinds.has("channelRead") ? "await program.until(...)" : "await";
}

function keptMessage({ kinds }: Readings, advice: string): string | undefined {
  const shared = kinds.get("shared") ?? kinds.get("channelRead");
  const fixed = kinds.get("fixed");
  if (shared !== undefined) {
    return `nothing in this loop changes \`${shared.getText()}\`, and no other task or handler can run to change it; ${advice}`;
  }
  return (
    fixed && `nothing in this loop changes \`${fixed.getText()}\`, so it never ends once it runs`
  );
}

/** For a loop that waits for the clock or an input, and keeps others waiting until then. */
function waitMessage(scope: LoopScope, readings: Readings, runner: Runner): string | undefined {
  const pin = readings.kinds.get("pin");
  if (pin === undefined || readings.kinds.has("now")) {
    const advice = adviceFor(scope, runner, "await sleep(...)");
    const message = `this loop blocks every other task and handler while it waits; ${advice}`;
    return isLongWait(scope.analysis, readings) ? message : undefined;
  }
  const message = `this loop blocks every other task and handler until \`${pin.getText()}\` changes; also leave it once \`(nowUs() - start) >>> 0\` is over a limit`;
  return readings.kinds.has("nowUs") ? undefined : message;
}

function blockingMessage(scope: LoopScope, { runner, isAlone }: Root): string | undefined {
  const conditions = endConditions(scope.analysis, scope.loop);
  if (conditions === undefined) {
    const message = `this loop never pauses, so no other task or handler can run; ${adviceFor(scope, runner)}`;
    return isAlone ? undefined : message;
  }
  const readings = readingsOf(scope, conditions);
  if (canChange(scope, readings)) {
    return undefined;
  }
  if (!(["now", "nowUs", "link", "pin"] as const).some((kind) => readings.kinds.has(kind))) {
    return keptMessage(readings, adviceFor(scope, runner, pauseFor(readings)));
  }
  return isAlone || runner === "boot" ? undefined : waitMessage(scope, readings, runner);
}

/* ---- Where loops run ---- */

/** A core, or the module body, which is done before the tasks of either core start. */
type Runner = CoreId | "boot";

/** A task, a handler or a statement of the module body. */
interface Root {
  readonly runner: Runner;
  /** Everything that it runs. */
  readonly nodes: readonly Node[];
  /** Whether it is the only task on its core. */
  readonly isAlone: boolean;
}

function rootsOf(analysis: Analysis, { registrations, http, boot }: ProgramModel): readonly Root[] {
  const tasks = registrations.filter(({ kind }) => kind === "spawn1");
  const started: readonly (readonly [Runner, Node])[] = [
    ...registrations.flatMap((entry) =>
      registeredFunctions(entry).map((node) => [entry.kind === "spawn1" ? 1 : 0, node] as const),
    ),
    ...routeHandlers(http).map((handler) => [0, handler] as const),
    ...boot.map((node) => ["boot", node] as const),
  ];
  return started.map(([runner, node]) => ({
    runner,
    nodes: runNodes(analysis, node),
    isAlone: runner === 1 && tasks.length === 1,
  }));
}

/** Tasks share the thread of their core, so a loop has to pause for the others. */
export function checkBlocking(analysis: Analysis, model: ProgramModel): void {
  const roots = rootsOf(analysis, model);
  const [core0, core1] = ([0, 1] as const).map((core) => {
    const nodes = roots.filter(({ runner }) => runner === core).flatMap((root) => root.nodes);
    return effectsOf(analysis, model, [...new Set(nodes)]);
  });
  const conditions = new Set(
    conditionsOf(analysis, model).flatMap((node) => codeOf(analysis, node)),
  );
  const parallels = { 0: core1, 1: core0, boot: undefined };
  const runs = roots.flatMap((root) =>
    root.nodes
      .filter((node): node is Loop => isLoop(node) && repeats(node))
      .map((loop) => ({ root, loop })),
  );
  for (const { root, loop } of runs) {
    const own = effectsOf(analysis, model, runNodes(analysis, loop));
    const parallel = parallels[root.runner];
    const scope = { analysis, model, loop, own, parallel, isInCondition: conditions.has(loop) };
    const message = blockingMessage(scope, root);
    if (message !== undefined) {
      analysis.reporter.warn(loop, "BLOCKING_LOOP", message);
    }
  }
}
