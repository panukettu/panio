import {
  type AwaitExpression,
  type BinaryExpression,
  type BindingElement,
  type BreakStatement,
  type CallExpression,
  type ContinueStatement,
  type DoStatement,
  type Expression,
  type ForOfStatement,
  type ForStatement,
  type IfStatement,
  type LabeledStatement,
  type NewExpression,
  type Node,
  type ReturnStatement,
  type SwitchStatement,
  SyntaxKind,
  type WhileStatement,
  isArrayLiteralExpression,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isBlock,
  isBreakStatement,
  isCallExpression,
  isConditionalExpression,
  isContinueStatement,
  isDoStatement,
  isForOfStatement,
  isForStatement,
  isIfStatement,
  isLabeledStatement,
  isNewExpression,
  isPrefixUnaryExpression,
  isReturnStatement,
  isSwitchStatement,
  isVariableDeclaration,
  isVoidExpression,
  isWhileStatement,
} from "tsrs/ast";

import {
  type NodeHandlers,
  children,
  handle,
  isArrayNode,
  isComma,
  isCreatedArray,
  isFunctionNode,
  isMemberNode,
  peelLabels,
  unwrap,
} from "../ast.ts";
import { constantRounds } from "../lower/counters.ts";
import { type CaseGroup, branchesOf } from "../lower/switch.ts";
import type {
  Analysis,
  ArrayNode,
  ArrayTerm,
  BleChar,
  BlockStep,
  BoundChar,
  BranchStep,
  Constant,
  CountStep,
  EachStep,
  FunctionNode,
  LengthConflict,
  LengthHandler,
  LengthOperator,
  LengthProblem,
  LengthProgram,
  LengthResult,
  LengthSteps,
  LengthTest,
  ProgramModel,
  Registration,
  WhileStep,
} from "../types.ts";
import { arrayHome, arraySource, isDefaultValue, isFusedFilter } from "./arrays.ts";
import { isUndefinedArg } from "./borrowed.ts";
import { type ArrayCall, arrayCallAt, isInlineCallback } from "./callbacks.ts";
import { MAX_ELEMENTS, arrayLength, evaluate } from "./constants.ts";
import {
  assignmentSteps,
  creationSteps,
  indexOf,
  measuredIndex,
  methodLengths,
  resultTerms,
  returnSteps,
  termOf,
} from "./length-arrays.ts";
import { solveLengths } from "./length-solver.ts";
import { innerSteps, testedSteps } from "./length-steps.ts";
import { boundChar, readsBytes } from "./radios.ts";
import { accessKey, arrayName, resolveRef } from "./refs.ts";
import { returnedArray } from "./results.ts";
import { routeHandlers } from "./routes.ts";
import { liveBody } from "./streams.ts";
import { fieldSource, registeredTasks } from "./usage.ts";

/** An array of the source, or the bytes that a central writes to a characteristic. */
type Measured = ArrayNode | BleChar;

/** What is known so far about the lengths in a program. */
export interface Draft {
  readonly analysis: Analysis;
  /** Those without a limit share the key `undefined`. */
  readonly arrays: Map<Measured | undefined, number>;
  readonly devices: ProgramModel["devices"];
  readonly helpers: Map<FunctionNode, number>;
  /** What each helper does. */
  readonly bodies: LengthSteps[];
}

/** An expression that gives the length of an array, after doing `steps`. */
interface LengthTerm {
  readonly array: ArrayTerm;
  readonly steps: LengthSteps;
}

const UNKNOWN: LengthTest = { kind: "unknown" };

const OPERATORS: Partial<Record<SyntaxKind, LengthOperator>> = {
  [SyntaxKind.LessThanToken]: "<",
  [SyntaxKind.LessThanEqualsToken]: "<=",
  [SyntaxKind.GreaterThanToken]: ">",
  [SyntaxKind.GreaterThanEqualsToken]: ">=",
  [SyntaxKind.EqualsEqualsToken]: "===",
  [SyntaxKind.EqualsEqualsEqualsToken]: "===",
  [SyntaxKind.ExclamationEqualsToken]: "!==",
  [SyntaxKind.ExclamationEqualsEqualsToken]: "!==",
};

const MIRRORED: Readonly<Record<LengthOperator, LengthOperator>> = {
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
  "===": "===",
  "!==": "!==",
};

/** Methods that return the new length of their array. */
const COUNTING_METHODS = new Set(["push", "unshift"]);

function directLengthTerm(draft: Draft, target: Node): LengthTerm | undefined {
  const call = arrayCallAt(draft.analysis.project, target);
  if (call !== undefined) {
    const array = COUNTING_METHODS.has(call.method) ? termOf(draft, call.receiver) : undefined;
    return array === undefined ? undefined : { array, steps: stepsOf(draft, target) };
  }
  const isLength = isMemberNode(target) && accessKey(draft.analysis, target) === "length";
  const array = isLength ? measuredTerm(draft, target.expression) : undefined;
  return array === undefined ? undefined : { array, steps: childSteps(draft, target) };
}

function lengthTerm(draft: Draft, node: Node): LengthTerm | undefined {
  const target = unwrap(node);
  if (isComma(target)) {
    const right = lengthTerm(draft, target.right);
    return right && { array: right.array, steps: [...stepsOf(draft, target.left), ...right.steps] };
  }
  return directLengthTerm(draft, target);
}

/** The array that a `.length` is for, unless that is only a count. */
function measuredTerm(draft: Draft, node: Node): ArrayTerm | undefined {
  const source = arraySource(resolveRef(draft.analysis, node));
  const isCount = source !== undefined && isFusedFilter(draft.analysis, source);
  return isCount ? undefined : termOf(draft, node);
}

/* ---- Conditions ---- */

function after(steps: LengthSteps, test: LengthTest): LengthTest {
  return steps.length === 0 ? test : { kind: "after", steps, test };
}

function lengthTest(
  term: LengthTerm | undefined,
  operator: LengthOperator,
  limit: number,
): LengthTest | undefined {
  return term && after(term.steps, { kind: "length", array: term.array, operator, limit });
}

/** Compares with integers only: C compares others as `f32`, which rounds them. */
function comparisonTest(draft: Draft, node: BinaryExpression): LengthTest | undefined {
  const operator = OPERATORS[node.operatorToken.kind];
  const isMirrored = evaluate(draft.analysis, node.left) !== undefined;
  const limit = evaluate(draft.analysis, isMirrored ? node.left : node.right);
  if (operator === undefined || typeof limit !== "number" || !Number.isSafeInteger(limit)) {
    return undefined;
  }
  return isMirrored
    ? lengthTest(lengthTerm(draft, node.right), MIRRORED[operator], limit)
    : lengthTest(lengthTerm(draft, node.left), operator, limit);
}

function binaryTest(draft: Draft, node: BinaryExpression): LengthTest | undefined {
  const { kind } = node.operatorToken;
  const isAnd = kind === SyntaxKind.AmpersandAmpersandToken;
  if (isAnd || kind === SyntaxKind.BarBarToken) {
    const [left, right] = [testOf(draft, node.left), testOf(draft, node.right)];
    return { kind: isAnd ? "and" : "or", left, right };
  }
  return comparisonTest(draft, node);
}

/** C rounds a constant to `f32`, so the smallest ones become 0 there, which is false. */
function constantTest(value: Constant): LengthTest {
  const isRounded = typeof value === "number" && value !== 0 && Math.fround(value) === 0;
  return isRounded ? UNKNOWN : { kind: "known", value: Boolean(value) };
}

/** What a condition does, and what it says about lengths. */
function testOf(draft: Draft, node: Node): LengthTest {
  const target = unwrap(node);
  if (isComma(target)) {
    return after(stepsOf(draft, target.left), testOf(draft, target.right));
  }
  if (isVoidExpression(target)) {
    return after(stepsOf(draft, target.expression), { kind: "known", value: false });
  }
  const value = evaluate(draft.analysis, target);
  if (value !== undefined) {
    return constantTest(value);
  }
  if (isPrefixUnaryExpression(target) && target.operator === SyntaxKind.ExclamationToken) {
    return { kind: "not", test: testOf(draft, target.operand) };
  }
  const test = isBinaryExpression(target)
    ? binaryTest(draft, target)
    : lengthTest(lengthTerm(draft, target), "!==", 0);
  return test ?? after(stepsOf(draft, target), UNKNOWN);
}

/* ---- Branches and loops ---- */

/** Leaves out branches and loops in which nothing happens. */
function nest(step: BlockStep | BranchStep | CountStep | EachStep | WhileStep): LengthSteps {
  const parts = [...innerSteps(step), ...testedSteps(step)];
  return parts.some(({ length }) => length > 0) ? [step] : [];
}

function branchSteps(
  draft: Draft,
  test: LengthTest,
  yes: Node | undefined,
  no: Node | undefined,
): LengthSteps {
  return nest({
    kind: "branch",
    test,
    yes: yes ? stepsOf(draft, yes) : [],
    no: no ? stepsOf(draft, no) : [],
  });
}

function binarySteps(draft: Draft, node: BinaryExpression): LengthSteps {
  const { left, operatorToken, right } = node;
  switch (operatorToken.kind) {
    case SyntaxKind.AmpersandAmpersandToken:
    case SyntaxKind.AmpersandAmpersandEqualsToken: {
      return branchSteps(draft, testOf(draft, left), right, undefined);
    }
    case SyntaxKind.BarBarToken:
    case SyntaxKind.BarBarEqualsToken: {
      return branchSteps(draft, testOf(draft, left), undefined, right);
    }
    case SyntaxKind.QuestionQuestionToken:
    case SyntaxKind.QuestionQuestionEqualsToken: {
      return branchSteps(draft, after(stepsOf(draft, left), UNKNOWN), right, undefined);
    }
    default: {
      return [...childSteps(draft, node), ...assignmentSteps(draft, node)];
    }
  }
}

function forSteps(draft: Draft, node: ForStatement, labels?: readonly string[]): LengthSteps {
  const { initializer, condition, incrementor, statement } = node;
  const before = stepsOf(draft, initializer);
  const rounds = constantRounds(draft.analysis, node);
  const body = stepsOf(draft, statement);
  const next = stepsOf(draft, incrementor);
  const tag = labels ? { labels } : {};
  if (rounds !== undefined && next.length === 0) {
    const tested = stepsOf(draft, condition);
    return [
      ...before,
      ...nest({ kind: "count", rounds, body: [...tested, ...body], ...tag }),
      ...tested,
    ];
  }
  const test: LengthTest = condition ? testOf(draft, condition) : { kind: "known", value: true };
  return [...before, ...nest({ kind: "while", test, body, next, startsWithBody: false, ...tag })];
}

/** The length of an array that never changes. */
function fixedLength({ analysis }: Draft, node: Node): number | undefined {
  const source = arraySource(resolveRef(analysis, node));
  const isFixed = source !== undefined && isCreatedArray(source) && !analysis.resized.has(source);
  return isFixed ? arrayLength(analysis, source) : undefined;
}

function forOfSteps(draft: Draft, node: ForOfStatement, labels?: readonly string[]): LengthSteps {
  const { initializer, expression, statement } = node;
  const rounds = fixedLength(draft, expression);
  const body = [...stepsOf(draft, initializer), ...stepsOf(draft, statement)];
  const tag = labels ? { labels } : {};
  const loop =
    rounds === undefined
      ? ({
          kind: "each",
          over: termOf(draft, expression),
          body,
          isCallback: false,
          node,
          ...tag,
        } as const)
      : ({ kind: "count", rounds, body, ...tag } as const);
  return [...stepsOf(draft, expression), ...nest(loop)];
}

function whileSteps(
  draft: Draft,
  node: DoStatement | WhileStatement,
  labels?: readonly string[],
): LengthSteps {
  const body = stepsOf(draft, node.statement);
  const test = testOf(draft, node.expression);
  return nest({
    kind: "while",
    test,
    body,
    next: [],
    startsWithBody: isDoStatement(node),
    ...(labels && { labels }),
  });
}

/** Whether the value of `switch` equals one of the cases. */
function caseTest(
  draft: Draft,
  subject: LengthTerm | undefined,
  [node, ...others]: readonly Expression[],
): LengthTest {
  if (node === undefined) {
    return { kind: "known", value: false };
  }
  const limit = evaluate(draft.analysis, node);
  const isLength = subject !== undefined && typeof limit === "number";
  const left: LengthTest =
    isLength && Number.isSafeInteger(limit)
      ? { kind: "length", array: subject.array, operator: "===", limit }
      : after(stepsOf(draft, node), UNKNOWN);
  return others.length === 0 ? left : { kind: "or", left, right: caseTest(draft, subject, others) };
}

function groupSteps(draft: Draft, group: CaseGroup | undefined): LengthSteps {
  return (group?.body ?? []).flatMap((statement) => stepsOf(draft, statement));
}

function switchSteps(
  draft: Draft,
  { expression, caseBlock }: SwitchStatement,
  labels?: readonly string[],
): LengthSteps {
  const groups = branchesOf([...caseBlock.clauses]);
  const cases = groups.filter(({ tests }) => tests.length > 0);
  const isPlain = cases
    .flatMap(({ tests }) => tests)
    .every((test) => stepsOf(draft, test).length === 0);
  const subject = isPlain ? lengthTerm(draft, expression) : undefined;
  let body = groupSteps(
    draft,
    groups.find(({ isDefault }) => isDefault),
  );
  for (const group of cases.toReversed()) {
    const test = caseTest(draft, subject, group.tests);
    body = nest({ kind: "branch", test, yes: groupSteps(draft, group), no: body });
  }
  const block: BlockStep = { kind: "block", isSwitch: true, body, ...(labels && { labels }) };
  return [...stepsOf(draft, expression), ...nest(block)];
}

function labeledSteps(draft: Draft, node: LabeledStatement): LengthSteps {
  const { labels, statement } = peelLabels(node);
  if (isForStatement(statement)) {
    return forSteps(draft, statement, labels);
  }
  if (isForOfStatement(statement)) {
    return forOfSteps(draft, statement, labels);
  }
  if (isWhileStatement(statement) || isDoStatement(statement)) {
    return whileSteps(draft, statement, labels);
  }
  if (isSwitchStatement(statement)) {
    return switchSteps(draft, statement, labels);
  }
  return nest({ kind: "block", labels, body: stepsOf(draft, statement) });
}

/* ---- Calls ---- */

function usesDefault(analysis: Analysis, value: Expression | undefined): boolean {
  return value === undefined || isUndefinedArg(analysis, value);
}

/** The default values that a call evaluates for the arguments that it leaves out. */
function defaultSteps(
  draft: Draft,
  { arguments: values }: CallExpression,
  { parameters }: FunctionNode,
): LengthSteps {
  return [...parameters].flatMap(({ initializer }, index) =>
    usesDefault(draft.analysis, values[index]) ? stepsOf(draft, initializer) : [],
  );
}

function paramBindingSteps(draft: Draft, { parameters }: FunctionNode): LengthSteps {
  return [...parameters].flatMap(({ name }) => stepsOf(draft, name));
}

function inlineParamSteps(draft: Draft, { parameters }: FunctionNode): LengthSteps {
  return [...parameters].flatMap(({ initializer, name }) => [
    ...branchSteps(draft, UNKNOWN, initializer, undefined),
    ...stepsOf(draft, name),
  ]);
}

function helperOf(draft: Draft, node: FunctionNode): number {
  const { body } = node;
  const { helpers, bodies } = draft;
  const known = helpers.get(node);
  if (known !== undefined) {
    return known;
  }
  const index = bodies.push([]) - 1;
  helpers.set(node, index);
  const bindings = paramBindingSteps(draft, node);
  const end = body === undefined || isBlock(body) ? [] : returnSteps(draft, body);
  bodies[index] = [...bindings, ...stepsOf(draft, body), ...end];
  return index;
}

function argumentTerms(
  draft: Draft,
  { arguments: values }: CallExpression,
  { parameters }: FunctionNode,
): readonly (ArrayTerm | undefined)[] {
  return [...parameters].map(({ initializer }, index) => {
    const value = usesDefault(draft.analysis, values[index]) ? initializer : values[index];
    return value && termOf(draft, value);
  });
}

/** A callback gets elements; those that are arrays are on the heap. */
function callbackSteps(draft: Draft, node: Node): LengthSteps {
  const { analysis } = draft;
  const ref = resolveRef(analysis, node);
  if (ref?.kind !== "function") {
    return [];
  }
  const { body, parameters } = ref.node;
  if (isInlineCallback(analysis.project, ref.node)) {
    return [...inlineParamSteps(draft, ref.node), ...stepsOf(draft, body)];
  }
  const elements = analysis.heap === undefined ? [] : [...parameters];
  const args = elements.map((parameter) =>
    arraySource(resolveRef(analysis, parameter.name)) === parameter
      ? indexOf(draft, parameter)
      : undefined,
  );
  return [{ kind: "call", helper: helperOf(draft, ref.node), args, node }];
}

/**
 * A method first evaluates its arguments, and then calls the function among them: once for each
 * element, or as often as sorting takes.
 */
function methodSteps(draft: Draft, method: ArrayCall): LengthSteps {
  const { call, receiver } = method;
  const body = [...call.arguments].flatMap((argument) => callbackSteps(draft, argument));
  const over = method.method === "sort" ? undefined : termOf(draft, receiver);
  return [
    ...childSteps(draft, call),
    ...methodLengths(draft, method),
    ...nest({ kind: "each", over, body, isCallback: true, node: call }),
  ];
}

/** The head of the response goes out first, and other handlers can run until then. */
function liveSteps(draft: Draft, write: Node): LengthSteps {
  return [{ kind: "pause" }, ...callbackSteps(draft, write)];
}

function callSteps(draft: Draft, node: CallExpression | NewExpression): LengthSteps {
  const { analysis } = draft;
  if (isArrayNode(node)) {
    return creationSteps(draft, node);
  }
  const live = liveBody(analysis.project, node);
  if (live !== undefined || isNewExpression(node)) {
    return [...childSteps(draft, node), ...(live?.write ? liveSteps(draft, live.write) : [])];
  }
  const method = arrayCallAt(analysis.project, node);
  if (method !== undefined) {
    return methodSteps(draft, method);
  }
  return helperSteps(draft, node);
}

/** `<ble>.chars.<name>.get()` */
function readSteps(draft: Draft, node: CallExpression, bound: BoundChar | undefined): LengthSteps {
  const to = termOf(draft, node);
  return to === undefined || bound === undefined
    ? []
    : [{ kind: "resize", to, from: [], add: bound.char.maxLength, node }];
}

function helperSteps(draft: Draft, node: CallExpression): LengthSteps {
  const { analysis, devices } = draft;
  const callee = resolveRef(analysis, node.expression);
  const before = childSteps(draft, node);
  if (readsBytes(analysis, node, callee) && callee?.kind === "member") {
    return [...before, ...readSteps(draft, node, boundChar(devices, callee.owner))];
  }
  if (callee?.kind !== "function") {
    return before;
  }
  const args = [
    ...argumentTerms(draft, node, callee.node),
    ...resultTerms(draft, callee.node, node),
  ];
  return [
    ...before,
    ...defaultSteps(draft, node, callee.node),
    { kind: "call", helper: helperOf(draft, callee.node), args, node },
  ];
}

/** Other handlers can run at every `await`, even if what it waits for is already done. */
function awaitSteps(draft: Draft, node: AwaitExpression): LengthSteps {
  return [...childSteps(draft, node), { kind: "pause" }];
}

function bindingSteps(
  draft: Draft,
  { propertyName, initializer, name }: BindingElement,
): LengthSteps {
  return [
    ...stepsOf(draft, propertyName),
    ...branchSteps(draft, UNKNOWN, initializer, undefined),
    ...stepsOf(draft, name),
  ];
}

/* ---- Walking the source ---- */

const HANDLERS: NodeHandlers<Draft, LengthSteps> = {
  [SyntaxKind.ArrayLiteralExpression]: handle(isArrayLiteralExpression, creationSteps),
  [SyntaxKind.AwaitExpression]: handle(isAwaitExpression, awaitSteps),
  [SyntaxKind.BinaryExpression]: handle(isBinaryExpression, binarySteps),
  [SyntaxKind.BindingElement]: handle(isBindingElement, bindingSteps),
  [SyntaxKind.VariableDeclaration]: handle(
    isVariableDeclaration,
    (draft, { name, initializer }) => [...stepsOf(draft, initializer), ...stepsOf(draft, name)],
  ),
  [SyntaxKind.CallExpression]: handle(isCallExpression, callSteps),
  [SyntaxKind.NewExpression]: handle(isNewExpression, callSteps),
  [SyntaxKind.ConditionalExpression]: handle(
    isConditionalExpression,
    (draft, { condition, whenTrue, whenFalse }) =>
      branchSteps(draft, testOf(draft, condition), whenTrue, whenFalse),
  ),
  [SyntaxKind.IfStatement]: handle(
    isIfStatement,
    (draft, { expression, thenStatement, elseStatement }: IfStatement) =>
      branchSteps(draft, testOf(draft, expression), thenStatement, elseStatement),
  ),
  [SyntaxKind.ForStatement]: handle(isForStatement, forSteps),
  [SyntaxKind.ForOfStatement]: handle(isForOfStatement, forOfSteps),
  [SyntaxKind.WhileStatement]: handle(isWhileStatement, whileSteps),
  [SyntaxKind.DoStatement]: handle(isDoStatement, whileSteps),
  [SyntaxKind.SwitchStatement]: handle(isSwitchStatement, switchSteps),
  [SyntaxKind.LabeledStatement]: handle(isLabeledStatement, labeledSteps),
  [SyntaxKind.ReturnStatement]: handle(isReturnStatement, (draft, node: ReturnStatement) => [
    ...childSteps(draft, node),
    ...(node.expression ? returnSteps(draft, node.expression) : []),
    { kind: "return" },
  ]),
  [SyntaxKind.BreakStatement]: handle(isBreakStatement, (_draft, { label }: BreakStatement) => [
    { kind: "break", ...(label && { label: label.text }) },
  ]),
  [SyntaxKind.ContinueStatement]: handle(
    isContinueStatement,
    (_draft, { label }: ContinueStatement) => [
      { kind: "continue", ...(label && { label: label.text }) },
    ],
  ),
};

function childSteps(draft: Draft, node: Node): LengthSteps {
  return children(node).flatMap((child) => stepsOf(draft, child));
}

/** What `node` does to lengths, in the order in which it runs. */
export function stepsOf(draft: Draft, node: Node | undefined): LengthSteps {
  if (node === undefined) {
    return [];
  }
  if (isFunctionNode(node)) {
    const isCondition = draft.analysis.project.facts.conditions.has(node);
    return isCondition ? [{ kind: "pause" }, ...childSteps(draft, node)] : [];
  }
  return HANDLERS[node.kind]?.(draft, node) ?? childSteps(draft, node);
}

function isPayload(measured: Measured): measured is BleChar {
  return "maxLength" in measured;
}

/** The array that the program gives a handler. */
function givenArray(draft: Draft, registration: Registration): number | undefined {
  if (registration.kind === "watch" && registration.field.kind === "array") {
    return indexOf(draft, fieldSource(draft.analysis, registration.field.array));
  }
  const origin = registration.kind === "on" ? registration.origin : undefined;
  return origin?.kind === "write" ? measuredIndex(draft, origin.char) : undefined;
}

/** Tasks run once; all other handlers can run again. */
function handlersOf(draft: Draft, registration: Registration): readonly LengthHandler[] {
  const { kind, handler, node } = registration;
  const given = givenArray(draft, registration);
  const isNew = returnedArray(draft.analysis, handler)?.kind === "new";
  const args = [
    ...[...handler.parameters].map((_, index) => (index === 0 ? given : undefined)),
    ...(isNew ? [indexOf(draft, node)] : []),
  ];
  return registeredTasks(registration).map((functions) => ({
    isRepeated: kind !== "spawn" && kind !== "spawn1",
    body: functions.map((called) => ({
      kind: "call",
      helper: helperOf(draft, called),
      args: called === handler ? args : [],
    })),
  }));
}

function isLocal(analysis: Analysis, node: ArrayNode): boolean {
  const isCreatedOften = arrayHome(analysis, node) !== undefined || isDefaultValue(node);
  return isCreatedOften && analysis.resized.has(node);
}

function initialLength(analysis: Analysis, node: Measured | undefined): number {
  if (node === undefined) {
    return Infinity;
  }
  if (isPayload(node)) {
    return node.maxLength;
  }
  return isLocal(analysis, node) ? 0 : (arrayLength(analysis, node) ?? 0);
}

function httpHandlers(draft: Draft, { http }: ProgramModel): LengthHandler[] {
  const handlers = routeHandlers(http).map((handler): LengthHandler => ({
    isRepeated: true,
    body: [{ kind: "call", helper: helperOf(draft, handler), args: [] }],
  }));
  // Two slots expose interleaving with another invocation of the very same handler.
  return (http.server?.maxConnections ?? 1) > 1 ? [...handlers, ...handlers] : handlers;
}

function programOf(draft: Draft, model: ProgramModel): LengthProgram {
  const { analysis, arrays, bodies: helpers } = draft;
  const boot = model.boot.flatMap((node) => stepsOf(draft, node));
  const handlers = [
    ...model.registrations.flatMap((registration) => handlersOf(draft, registration)),
    ...httpHandlers(draft, model),
  ];
  const initial = [...arrays.keys()].map((node) => initialLength(analysis, node));
  const locals = [...arrays].filter(
    ([node]) => node && !isPayload(node) && isLocal(analysis, node),
  );
  return {
    initial,
    locals: new Set(locals.map(([, index]) => index)),
    helpers,
    boot,
    handlers,
  };
}

/* ---- Reports ---- */

const ADDING_METHODS = new Set(["push", "unshift", "splice"]);

function boundMessage(analysis: Analysis, node: Node): string {
  const { method = "", receiver } = arrayCallAt(analysis.project, node) ?? {};
  if (receiver !== undefined && ADDING_METHODS.has(method)) {
    const name = receiver.getText();
    return `cannot limit the length of \`${name}\` here: no check of \`${name}.length\` before this \`${method}\`. Add one, or set \`memory.heap\` in panio.config.ts`;
  }
  return "cannot limit the length of this array: it can hold all elements of one that gets longer every time. Copy a part such as `xs.slice(-32)`, check the length first, or set `memory.heap` in panio.config.ts";
}

/** Without a heap, only the bytes of a message have a length that nobody knows. */
function isMessage({ analysis, arrays }: Draft, { from }: LengthProblem): boolean {
  const open = arrays.get(undefined);
  return analysis.heap === undefined && open !== undefined && from.includes(open);
}

function reportProblem(draft: Draft, problem: LengthProblem): void {
  const { analysis } = draft;
  const { node } = problem.step;
  if (node !== undefined && problem.isTooLong) {
    const message = `this array can get more than ${MAX_ELEMENTS} elements here, the most that an array can have`;
    analysis.reporter.error(node, "LIMIT_EXCEEDED", message);
  } else if (node !== undefined && isMessage(draft, problem)) {
    const message =
      "a message can have any length, so only a heap has room for all of it. Copy a part such as `data.slice(0, 32)`, or set `memory.heap` in panio.config.ts";
    analysis.reporter.error(node, "DYNAMIC_ALLOC", message);
  } else if (node !== undefined) {
    analysis.reporter.error(node, "ARRAY_UNBOUNDED", boundMessage(analysis, node));
  }
}

/** Leaves out arrays that only have no limit because they are made of others without one. */
function causesOf(problems: ReadonlyMap<number, LengthProblem>): readonly LengthProblem[] {
  const entries = [...problems];
  return entries
    .filter(([array, { from }], index) => {
      const earlier = new Set(entries.slice(0, index).map(([other]) => other));
      return !from.some(
        (source) => source !== undefined && source !== array && earlier.has(source),
      );
    })
    .map(([, problem]) => problem);
}

function reportConflict(
  { analysis, arrays }: Draft,
  { node, over, isOther }: LengthConflict,
): void {
  const array = [...arrays.keys()][over];
  if (node === undefined || array === undefined || isPayload(array)) {
    return;
  }
  const name = arrayName(analysis, array);
  const message = isOther
    ? `another handler can change the length of \`${name}\` while this loop waits; loop over its indices instead`
    : `this changes the length of \`${name}\` while a loop runs over it; do it after the loop, or loop over its indices`;
  analysis.reporter.error(node, "ARRAY_ITERATION", message);
}

/** Puts arrays without a limit on the heap, which leaves only those that are too long for any array. */
function planUnlimited(
  { heap }: Analysis,
  arrays: readonly (Measured | undefined)[],
  { problems, conflicts }: LengthResult,
): void {
  const open = [...problems].filter(([, { isTooLong }]) => !isTooLong).map(([index]) => index);
  for (const index of [...open, ...conflicts.map(({ over }) => over)]) {
    const array = arrays[index];
    if (array !== undefined && !isPayload(array)) {
      heap?.arrays.add(array);
    }
  }
}

/** Reserves room for the most elements that each array can ever have. */
export function analyzeLengths(
  analysis: Analysis,
  model: ProgramModel,
): ReadonlyMap<ArrayNode, number> {
  const { devices } = model;
  const draft: Draft = { analysis, devices, arrays: new Map(), helpers: new Map(), bodies: [] };
  const result = solveLengths(programOf(draft, model));
  const { limits, problems, conflicts } = result;
  if (analysis.heap !== undefined) {
    planUnlimited(analysis, [...draft.arrays.keys()], result);
  }
  for (const conflict of conflicts) {
    reportConflict(draft, conflict);
  }
  for (const problem of causesOf(problems)) {
    reportProblem(draft, problem);
  }
  return new Map(
    [...draft.arrays].flatMap(([node, index]) =>
      node && !isPayload(node) ? [[node, limits[index] ?? 0]] : [],
    ),
  );
}
