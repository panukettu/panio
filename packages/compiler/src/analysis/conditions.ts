import {
  type CallExpression,
  type Node,
  isAwaitExpression,
  isCallExpression,
  isElementAccessExpression,
  isIdentifier,
} from "typescript/ast";

import { unwrap, writtenTarget } from "../ast.ts";
import { resolveBinding } from "../scope.ts";
import type {
  Analysis,
  ConditionReads,
  FunctionNode,
  MemberRef,
  OwnershipModel,
  ProgramDevice,
  ProgramModel,
} from "../types.ts";
import { arraySource, changeAt } from "./arrays.ts";
import { COPYING_METHODS, arrayCallAt, bodyDescendants } from "./callbacks.ts";
import { resolveRef, rootOf } from "./refs.ts";
import { socketMethod } from "./sockets.ts";
import { writerMethod } from "./streams.ts";
import { calledFunctions, referenceAt } from "./usage.ts";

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

/** Functions of the library whose result only depends on their arguments. */
const PURE_BUILTINS = /^(?:as[FIU]\d+|clamp|err|isErr|isOk|mapRange|ok|rgb565)$/u;

const READS_ONLY = "a condition only reads state and devices";
const NO_WAKE = "nothing checks a condition again when only that changes";
const NO_CLOCK = `${NO_WAKE}; wait with \`sleep\` or the \`timeout\` of \`until\`, or use \`program.every\``;
const NO_CHANNEL =
  "a condition cannot wait for a channel; use `await` with its `recv()` or `send()`";

/** All code that runs with a condition, by the function that it is in. */
export function codeOf(analysis: Analysis, condition: FunctionNode): readonly Node[] {
  return [...calledFunctions(analysis, condition)].flatMap((node) =>
    bodyDescendants(analysis.project, node),
  );
}

export function conditionsOf(
  { project }: Analysis,
  { registrations }: ProgramModel,
): readonly FunctionNode[] {
  const registered = registrations.flatMap((entry) =>
    entry.kind === "when" ? [entry.condition] : [],
  );
  return [...registered, ...project.facts.conditions];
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

function deviceProblem({ kind }: ProgramDevice, { owner, name }: MemberRef): string | undefined {
  const reads = DEVICE_READS[kind];
  const isRead =
    owner.kind === "member" ? kind === "Ble" && name === "get" : reads?.includes(name) === true;
  const problem = reads === undefined ? NO_WAKE : READS_ONLY;
  return isRead ? undefined : problem;
}

function memberProblem(model: ProgramModel, ref: MemberRef): string | undefined {
  const { owner, name } = ref;
  if (owner.kind === "global") {
    return name === "random" ? NO_WAKE : undefined;
  }
  const device = readDevice(model, ref);
  return device && deviceProblem(device, ref);
}

function builtinProblem(name: string): string | undefined {
  if (name === "now" || name === "nowUs") {
    return NO_CLOCK;
  }
  return PURE_BUILTINS.test(name) ? undefined : READS_ONLY;
}

function callProblem(
  analysis: Analysis,
  model: ProgramModel,
  node: CallExpression,
): string | undefined {
  const { project } = analysis;
  const callee = resolveRef(analysis, node.expression);
  if (callee?.kind === "member") {
    return memberProblem(model, callee);
  }
  if (callee?.kind === "builtin") {
    return builtinProblem(callee.name);
  }
  // Nothing wakes the board when the other side closes a connection.
  const connection = socketMethod(project, node) ?? writerMethod(project, node);
  return connection === undefined ? undefined : NO_WAKE;
}

/** Whether an array only exists while the condition runs. */
function isOwnArray(analysis: Analysis, code: readonly Node[], node: Node): boolean {
  const target = unwrap(node);
  const isCopy = COPYING_METHODS.has(arrayCallAt(analysis.project, target)?.method ?? "");
  const source = arraySource(resolveRef(analysis, target));
  return isCopy || (source !== undefined && code.includes(source));
}

/** Whether `node` reads anything of a channel, such as its `length`. */
function readsChannel(analysis: Analysis, node: Node): boolean {
  const ref = referenceAt(analysis, node);
  return (
    ref?.kind === "member" && ref.owner.kind === "instance" && ref.owner.className === "Channel"
  );
}

function isOwnVariable({ project }: Analysis, code: readonly Node[], node: Node): boolean {
  const binding = isIdentifier(node) ? resolveBinding(project, node) : undefined;
  return binding?.kind === "declaration" && code.includes(binding.node);
}

/** What `node` changes that lives longer than one check of the condition. */
function changedPlace(analysis: Analysis, code: readonly Node[], node: Node): Node | undefined {
  const target = writtenTarget(node);
  if (target === undefined || isElementAccessExpression(target)) {
    const array = target ? target.expression : changeAt(analysis, node)?.receiver;
    return array && !isOwnArray(analysis, code, array) ? array : undefined;
  }
  return isOwnVariable(analysis, code, target) ? undefined : target;
}

function checkNode(
  analysis: Analysis,
  model: ProgramModel,
  code: readonly Node[],
  node: Node,
): void {
  const changed = changedPlace(analysis, code, node);
  if (changed !== undefined) {
    const message = `this changes \`${changed.getText()}\`, but ${READS_ONLY}`;
    analysis.reporter.error(node, "CONDITION", message);
  } else if (isAwaitExpression(node)) {
    analysis.reporter.error(node, "CONDITION", `${READS_ONLY}, and cannot wait`);
  } else if (readsChannel(analysis, node)) {
    analysis.reporter.error(node, "CONDITION", `\`${node.getText()}\`: ${NO_CHANNEL}`);
  } else if (isCallExpression(node)) {
    const problem = callProblem(analysis, model, node);
    if (problem !== undefined) {
      analysis.reporter.error(node, "CONDITION", `\`${node.getText()}\`: ${problem}`);
    }
  }
}

/** Conditions run at any time and any number of times, so they must not do anything. */
export function checkConditions(analysis: Analysis, model: ProgramModel): void {
  for (const condition of conditionsOf(analysis, model)) {
    const code = codeOf(analysis, condition);
    for (const node of code) {
      checkNode(analysis, model, code, node);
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
