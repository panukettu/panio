import {
  type CallExpression,
  type Node,
  isAwaitExpression,
  isCallExpression,
  isIdentifier,
  isObjectLiteralExpression,
  isPropertyAccessExpression,
  isVariableDeclaration,
} from "typescript/ast";

import { unwrap, writtenTarget } from "../ast.ts";
import { resolveBinding } from "../scope.ts";
import type {
  Analysis,
  ArrayBindings,
  ConditionReads,
  FunctionNode,
  MemberRef,
  OwnershipModel,
  ProgramDevice,
  ProgramModel,
} from "../types.ts";
import { arraySource, changeAt } from "./arrays.ts";
import { bodyDescendants } from "./callbacks.ts";
import { pointerBindings } from "./pointers.ts";
import { resolveRef, rootOf } from "./refs.ts";
import { socketMethod } from "./sockets.ts";
import { isInvocation, writerMethod } from "./streams.ts";
import { arraysFor, bindArrays, calledFunctions, callsAt, referenceAt } from "./usage.ts";

/** Methods whose result only changes when the executor runs too, so that no change goes unseen. */
const DEVICE_READS: Partial<Record<ProgramDevice["kind"], readonly string[]>> = {
  Ble: ["isConnected"],
  Button: ["isPressed"],
  DigitalIn: ["read"],
  DigitalOut: ["value"],
  HttpServer: ["isRunning", "port"],
  Led: ["isOn"],
  RotaryEncoder: ["position"],
  SdCard: ["isMounted"],
  UdpSocket: ["isOpen", "port"],
  Wifi: ["isConnected", "isApActive"],
};

/** Methods whose result can change while the executor sleeps. */
const UNSEEN_READS: Partial<Record<ProgramDevice["kind"], string>> = {
  BleCentral: "isConnected",
  Stepper: "position",
  Wifi: "rssi",
};

/** Functions of the library whose result only depends on their arguments. */
const PURE_BUILTINS = /^(?:as[FIU]\d+|clamp|err|isErr|isOk|mapRange|ok|rgb565)$/u;

/** What messages say about a function that is called again and again. */
interface Wording {
  readonly readsOnly: string;
  readonly noWake: string;
  readonly noClock: string;
  readonly noChannel: string;
}

function wordingFor(subject: string, otherClock: string): Wording {
  const noWake = `nothing checks ${subject} again when only that changes`;
  return {
    readsOnly: `${subject} only reads state and devices`,
    noWake,
    noClock: `${noWake}; ${otherClock}`,
    noChannel: `${subject} cannot wait for a channel; use \`await\` with its \`recv()\` or \`send()\``,
  };
}

const CONDITION = wordingFor(
  "a condition",
  "wait with `sleep` or the `timeout` of `until`, or use `program.every`",
);
const WATCHED = wordingFor("a watched function", "use `program.every`");

/** A condition or a watched function, with all code that runs with it. */
interface Checked {
  readonly analysis: Analysis;
  readonly model: ProgramModel;
  readonly code: readonly Node[];
  /** The arrays that names stand for in it, whatever others pass to the same functions. */
  readonly arrays: ArrayBindings;
  readonly words: Wording;
}

/** All code that runs with a condition, by the function that it is in. */
export function codeOf(analysis: Analysis, condition: FunctionNode): readonly Node[] {
  return [...calledFunctions(analysis, condition)].flatMap((node) =>
    bodyDescendants(analysis.project, node),
  );
}

function checkedCode(
  analysis: Analysis,
  model: ProgramModel,
  condition: FunctionNode,
  words: Wording,
): Checked {
  const code = codeOf(analysis, condition);
  const calls = code.filter(isInvocation).flatMap((node) => callsAt(analysis, node));
  const passed = calls.flatMap(({ arrays }) => [...arrays]);
  return { analysis, model, code, arrays: bindArrays(passed, pointerBindings(analysis)), words };
}

function watchedFunctions({ registrations }: ProgramModel): readonly FunctionNode[] {
  return registrations.flatMap((entry) => (entry.kind === "value" ? [entry.read] : []));
}

/** The conditions that run outside of all tasks, unlike those of `until`. */
export function registeredConditions(model: ProgramModel): readonly FunctionNode[] {
  const conditions = model.registrations.flatMap((entry) =>
    entry.kind === "when" ? [entry.condition] : [],
  );
  return [...conditions, ...watchedFunctions(model)];
}

/** The conditions of `when` and `until`, and the functions of `watch`. */
export function conditionsOf({ project }: Analysis, model: ProgramModel): readonly FunctionNode[] {
  return [...registeredConditions(model), ...project.facts.conditions];
}

function readDevice(
  { devices, http }: ProgramModel,
  { owner }: MemberRef,
): ProgramDevice | undefined {
  const root = rootOf(owner);
  if (root.kind !== "instance") {
    return undefined;
  }
  return http.server?.node === root.node ? http.server : devices.get(root.node);
}

function deviceProblem(
  { readsOnly, noWake }: Wording,
  { kind }: ProgramDevice,
  { owner, name }: MemberRef,
): string | undefined {
  const isRead =
    owner.kind === "member"
      ? kind === "Ble" && name === "get"
      : DEVICE_READS[kind]?.includes(name) === true;
  const problem = UNSEEN_READS[kind] === name ? noWake : readsOnly;
  return isRead ? undefined : problem;
}

function memberProblem({ model, words }: Checked, ref: MemberRef): string | undefined {
  const { owner, name } = ref;
  if (owner.kind === "global") {
    return name === "random" ? words.noWake : undefined;
  }
  const device = readDevice(model, ref);
  return device && deviceProblem(words, device, ref);
}

function builtinProblem({ readsOnly, noClock }: Wording, name: string): string | undefined {
  if (name === "now" || name === "nowUs") {
    return noClock;
  }
  return PURE_BUILTINS.test(name) ? undefined : readsOnly;
}

function callProblem(checked: Checked, node: CallExpression): string | undefined {
  const { analysis, words } = checked;
  const { project } = analysis;
  const callee = resolveRef(analysis, node.expression);
  if (callee?.kind === "member") {
    return memberProblem(checked, callee);
  }
  if (callee?.kind === "builtin") {
    return builtinProblem(words, callee.name);
  }
  // Nothing wakes the board when the other side closes a connection.
  const connection = socketMethod(project, node) ?? writerMethod(project, node);
  return connection === undefined ? undefined : words.noWake;
}

/** Whether an array only exists while the condition runs. */
function isOwnArray({ analysis, code, arrays }: Checked, node: Node): boolean {
  const source = arraySource(resolveRef(analysis, node));
  const found = source === undefined ? [] : arraysFor(arrays, source);
  return found.length > 0 && found.every((array) => code.includes(array));
}

/** Whether `node` reads anything of a channel, such as its `length`. */
function readsChannel(analysis: Analysis, node: Node): boolean {
  const ref = referenceAt(analysis, node);
  return (
    ref?.kind === "member" && ref.owner.kind === "instance" && ref.owner.className === "Channel"
  );
}

function createsObject(node: Node): boolean {
  const value = isVariableDeclaration(node) ? node.initializer : undefined;
  return value !== undefined && isObjectLiteralExpression(unwrap(value));
}

/** Whether `target` is a variable of the condition, or a field of an object that it created. */
function isOwnVariable({ project }: Analysis, code: readonly Node[], target: Node): boolean {
  let root = target;
  while (isPropertyAccessExpression(root)) {
    root = unwrap(root.expression);
  }
  const binding = isIdentifier(root) ? resolveBinding(project, root) : undefined;
  const node = binding?.kind === "declaration" ? binding.node : undefined;
  return node !== undefined && code.includes(node) && (root === target || createsObject(node));
}

/** What `node` changes that lives longer than one check of the condition. */
function changedPlace(checked: Checked, node: Node): Node | undefined {
  const { analysis, code } = checked;
  const array = changeAt(analysis, node)?.receiver;
  if (array !== undefined) {
    return isOwnArray(checked, array) ? undefined : array;
  }
  const target = writtenTarget(node);
  return target && !isOwnVariable(analysis, code, target) ? target : undefined;
}

function checkNode(checked: Checked, node: Node): void {
  const { analysis, words } = checked;
  const changed = changedPlace(checked, node);
  if (changed !== undefined) {
    const message = `this changes \`${changed.getText()}\`, but ${words.readsOnly}`;
    analysis.reporter.error(node, "CONDITION", message);
  } else if (isAwaitExpression(node)) {
    analysis.reporter.error(node, "CONDITION", `${words.readsOnly}, and cannot wait`);
  } else if (readsChannel(analysis, node)) {
    analysis.reporter.error(node, "CONDITION", `\`${node.getText()}\`: ${words.noChannel}`);
  } else if (isCallExpression(node)) {
    const problem = callProblem(checked, node);
    if (problem !== undefined) {
      analysis.reporter.error(node, "CONDITION", `\`${node.getText()}\`: ${problem}`);
    }
  }
}

/** Conditions run at any time and any number of times, so they must not do anything. */
export function checkConditions(analysis: Analysis, model: ProgramModel): void {
  const watched = new Set(watchedFunctions(model));
  for (const condition of conditionsOf(analysis, model)) {
    const words = watched.has(condition) ? WATCHED : CONDITION;
    const checked = checkedCode(analysis, model, condition, words);
    for (const node of checked.code) {
      checkNode(checked, node);
    }
  }
}

/** What has to wake the executor of a condition, apart from its own tasks and handlers. */
export function conditionReads(
  analysis: Analysis,
  model: ProgramModel,
  { sharedState }: OwnershipModel,
): ConditionReads {
  const code = conditionsOf(analysis, model).flatMap((node) => codeOf(analysis, node));
  const refs = code.flatMap((node) => referenceAt(analysis, node) ?? []);
  const fields = refs.flatMap((ref) => (ref.kind === "stateField" ? [ref.name] : []));
  const devices = refs.flatMap((ref) =>
    ref.kind === "member" ? (readDevice(model, ref) ?? []) : [],
  );
  return {
    sharedFields: new Set(fields.filter((name) => sharedState.has(name))),
    inputs: new Set(devices.filter(({ kind }) => kind === "DigitalIn")),
  };
}
