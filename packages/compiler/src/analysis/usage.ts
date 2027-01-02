import {
  type CallExpression,
  type NewExpression,
  type Node,
  type ParameterDeclaration,
  isBindingElement,
  isCallExpression,
  isElementAccessExpression,
  isIdentifier,
  isNewExpression,
  isParameterDeclaration,
  isPartOfTypeNode,
  isPropertyAccessExpression,
  isPropertyAssignment,
} from "tsrs/ast";

import { descendants, isAsync, isCreatedArray, isFunctionNode, isMemberName } from "../ast.ts";
import { isManaged } from "../ctypes.ts";
import { canSuspend } from "../lower/promises.ts";
import { unalias } from "../scope.ts";
import type {
  Analysis,
  ArrayBindings,
  ArrayNode,
  ArraySource,
  ArrayStorage,
  ArrayUse,
  BusRef,
  CallEdge,
  ChannelUse,
  CoreId,
  FunctionNode,
  FunctionUsage,
  InstanceRef,
  LiveBody,
  OwnershipModel,
  ProgramDevice,
  ProgramModel,
  Ref,
  Registration,
} from "../types.ts";
import {
  arrayHome,
  arraySource,
  arrayStorage,
  hasOwnSlot,
  isDefaultValue,
  isSharedSlot,
  recordArray,
} from "./arrays.ts";
import { arrayCallAt, bodyDescendants, isInlineCallback } from "./callbacks.ts";
import { heldArrays } from "./held.ts";
import { addAll } from "./length-steps.ts";
import { pointerBindings } from "./pointers.ts";
import { checkStartAp, isRadioDevice } from "./radios.ts";
import { arrayName, bindingElementRef, dynamicField, resolveRef, rootOf } from "./refs.ts";
import { returnedArray } from "./results.ts";
import { routeHandlers } from "./routes.ts";
import { isInvocation, liveBody, memberAccess } from "./streams.ts";
import { takesText } from "./texts.ts";

/** A registration, server connection or the boot statements. */
interface Root {
  readonly core: CoreId;
  readonly usages: readonly Usage[];
  readonly isBoot?: true;
}

type ChannelSource = NewExpression | ParameterDeclaration;

interface ChannelOperation extends Omit<ChannelUse, "channel"> {
  readonly channel: ChannelSource;
}

interface Usage extends Omit<FunctionUsage, "channels"> {
  readonly channels: readonly ChannelOperation[];
}

interface UsageDraft {
  readonly calls: CallEdge[];
  readonly state: Map<string, Node>;
  readonly devices: Map<ProgramDevice, Node>;
  readonly channels: ChannelOperation[];
  readonly arrays: Map<ArraySource, ArrayUse>;
  readonly texts: Node[];
}

/** An array, and the parameter or the pointer that gets it. */
export type PassedArray = readonly [to: ArraySource, from: ArraySource];

const CHANNEL_METHODS: Readonly<Record<string, Pick<ChannelUse, "side" | "waits">>> = {
  send: { side: "sender", waits: true },
  trySend: { side: "sender", waits: false },
  recv: { side: "receiver", waits: true },
  tryRecv: { side: "receiver", waits: false },
};

export function returnsPromise({ project }: Analysis, node: FunctionNode): boolean {
  return isAsync(node) || project.facts.ofFunction.get(node)?.isPromise === true;
}

function recordRef(model: ProgramModel, draft: UsageDraft, ref: Ref, node: Node): void {
  if (ref.kind === "stateField") {
    draft.state.set(ref.name, node);
  }
  const root = rootOf(ref);
  if (root.kind !== "instance") {
    return;
  }
  const { server } = model.http;
  const device = server?.node === root.node ? server : model.devices.get(root.node);
  if (device !== undefined) {
    draft.devices.set(device, node);
  }
}

/** Which arrays a call passes; a missing argument stands for the default value. */
function passedArrays(
  analysis: Analysis,
  { arguments: values }: CallExpression,
  { parameters }: FunctionNode,
): CallEdge["arrays"] {
  const entries = [...parameters].flatMap((parameter, index) => {
    const value = values[index] ?? parameter.initializer;
    const source = arraySource(value && resolveRef(analysis, value));
    return source === undefined ? [] : [[parameter, source] as const];
  });
  return new Map(entries);
}

/** Elements that are arrays themselves, for a function that is called for each of them. */
function heldArguments({ project }: Analysis, { parameters }: FunctionNode): CallEdge["arrays"] {
  const root = heldArrays(project);
  const isArray = (parameter: ParameterDeclaration): boolean =>
    project.facts.ofNode.get(parameter.name)?.kind === "sequence";
  return new Map(
    [...parameters].flatMap((parameter) =>
      root && isArray(parameter) ? [[parameter, root] as const] : [],
    ),
  );
}

/** Callbacks invoked outside the caller's own body. */
function namedCallbacks(analysis: Analysis, node: CallExpression): readonly CallEdge[] {
  const { project } = analysis;
  return [...node.arguments].flatMap((argument) => {
    const ref = resolveRef(analysis, argument);
    const isNamed = ref?.kind === "function" && !isInlineCallback(project, ref.node);
    return isNamed ? [{ callee: ref.node, node, arrays: heldArguments(analysis, ref.node) }] : [];
  });
}

/** An inline function for a response is a part of the function around it. */
function namedWriter(
  analysis: Analysis,
  node: CallExpression | NewExpression,
  { write }: LiveBody,
): readonly CallEdge[] {
  const ref = write && resolveRef(analysis, write);
  return ref?.kind === "function" && !isInlineCallback(analysis.project, ref.node)
    ? [{ callee: ref.node, node, arrays: new Map() }]
    : [];
}

export function callsAt(
  analysis: Analysis,
  node: CallExpression | NewExpression,
): readonly CallEdge[] {
  const live = liveBody(analysis.project, node);
  if (live !== undefined) {
    return namedWriter(analysis, node, live);
  }
  if (isNewExpression(node)) {
    return [];
  }
  if (arrayCallAt(analysis.project, node) !== undefined) {
    return namedCallbacks(analysis, node);
  }
  const ref = resolveRef(analysis, node.expression);
  return ref?.kind === "function"
    ? [{ callee: ref.node, node, arrays: passedArrays(analysis, node, ref.node) }]
    : [];
}

function directCalls(analysis: Analysis, node: Node): readonly FunctionNode[] {
  const calls = [node, ...bodyDescendants(analysis.project, node)].filter(isInvocation);
  return calls.flatMap((call) => callsAt(analysis, call)).map(({ callee }) => callee);
}

/** A function or boot statement's calls, including the function itself and indirect calls. */
export function calledFunctions(analysis: Analysis, node: Node): ReadonlySet<FunctionNode> {
  const found = new Set(isFunctionNode(node) ? [node] : directCalls(analysis, node));
  for (const called of found) {
    addAll(found, directCalls(analysis, called));
  }
  return found;
}

function channelSource(analysis: Analysis, value: Node): ChannelSource | undefined {
  const ref = resolveRef(analysis, value);
  if (ref?.kind === "instance" && ref.className === "Channel") {
    return ref.node;
  }
  const target = unalias(analysis.project, value);
  return isParameterDeclaration(target) &&
    analysis.project.facts.ofNode.get(target.name)?.kind === "channel"
    ? target
    : undefined;
}

function recordInvocation(
  analysis: Analysis,
  draft: UsageDraft,
  node: CallExpression | NewExpression,
): void {
  draft.calls.push(...callsAt(analysis, node));
  if (isNewExpression(node)) {
    return;
  }
  const callee = resolveRef(analysis, node.expression);
  if (callee?.kind === "member" && callee.owner.kind === "instance") {
    recordMethod(analysis, draft, node, callee.owner, callee.name);
    return;
  }
  recordParameterUse(analysis, draft, node);
}

function recordParameterUse(analysis: Analysis, draft: UsageDraft, node: CallExpression): void {
  const member = memberAccess(analysis.project, node.expression);
  const use = member && CHANNEL_METHODS[member.name];
  const channel = use && channelSource(analysis, member.owner);
  if (channel && use) {
    draft.channels.push({ ...use, channel, node });
  }
}

function recordMethod(
  analysis: Analysis,
  draft: UsageDraft,
  node: CallExpression,
  owner: InstanceRef,
  name: string,
): void {
  const use = CHANNEL_METHODS[name];
  if (owner.className === "Wifi" && name === "startAp") {
    checkStartAp(analysis, node);
  } else if (owner.className === "Channel" && use) {
    draft.channels.push({ ...use, channel: owner.node, node });
  }
}

function isValueUse(node: Node): boolean {
  return !isIdentifier(node) || (!isMemberName(node) && !isPartOfTypeNode(node));
}

/** What a name in the source stands for. */
export function referenceAt(analysis: Analysis, node: Node): Ref | undefined {
  if (isBindingElement(node)) {
    return bindingElementRef(analysis, node);
  }
  const isName =
    isIdentifier(node) || isPropertyAccessExpression(node) || isElementAccessExpression(node);
  return isName && isValueUse(node) ? resolveRef(analysis, node) : undefined;
}

/** The functions that `node` names or contains, whatever it does with them. */
function mentionedFunctions(analysis: Analysis, node: Node): readonly FunctionNode[] {
  return bodyDescendants(analysis.project, node).flatMap((child: Node) => {
    const ref = isFunctionNode(child) ? undefined : referenceAt(analysis, child);
    const mentioned = ref?.kind === "function" ? ref.node : child;
    return isFunctionNode(mentioned) ? [mentioned] : [];
  });
}

/** All functions that can run while `node` does, also through others. */
export function functionsWithin(analysis: Analysis, node: Node): ReadonlySet<FunctionNode> {
  const found = new Set(mentionedFunctions(analysis, node));
  for (const mentioned of found) {
    for (const next of mentionedFunctions(analysis, mentioned)) {
      found.add(next);
    }
  }
  return found;
}

function emptyUsage(): UsageDraft {
  return {
    calls: [],
    state: new Map(),
    devices: new Map(),
    channels: [],
    arrays: new Map(),
    texts: [],
  };
}

function usageOf(analysis: Analysis, model: ProgramModel, nodes: readonly Node[]): Usage {
  const draft = emptyUsage();
  for (const node of nodes.filter(isValueUse)) {
    const ref = referenceAt(analysis, node);
    if (ref !== undefined) {
      recordRef(model, draft, ref, node);
    }
    if (isInvocation(node)) {
      recordInvocation(analysis, draft, node);
    }
    recordArray(analysis, draft.arrays, node);
    if (takesText(analysis, node)) {
      draft.texts.push(node);
    }
  }
  return draft;
}

function functionUsages(analysis: Analysis, model: ProgramModel): ReadonlyMap<FunctionNode, Usage> {
  const { project } = analysis;
  const functions = [...project.modules.values()]
    .flatMap(({ file }) => descendants(file))
    .filter(isFunctionNode)
    .filter((node) => !isInlineCallback(project, node));
  return new Map(
    functions.map((node) => [node, usageOf(analysis, model, bodyDescendants(project, node))]),
  );
}

function reachable(
  usages: ReadonlyMap<FunctionNode, Usage>,
  start: readonly FunctionNode[],
): ReadonlySet<FunctionNode> {
  const found = new Set(start);
  for (const node of found) {
    for (const { callee } of usages.get(node)?.calls ?? []) {
      found.add(callee);
    }
  }
  return found;
}

/** Where functions that `isWanted` accepts call themselves, directly or through others. */
function recursiveCalls(
  usages: ReadonlyMap<FunctionNode, Usage>,
  isWanted: (node: FunctionNode) => boolean,
): readonly CallEdge[] {
  return [...usages].flatMap(([node, { calls }]) => {
    const recursive = isWanted(node)
      ? calls.find(({ callee }) => reachable(usages, [callee]).has(node))
      : undefined;
    return recursive ?? [];
  });
}

/** A frame that contained itself would have no static size. */
function checkRecursion(analysis: Analysis, usages: ReadonlyMap<FunctionNode, Usage>): void {
  const awaited = recursiveCalls(usages, (node) => returnsPromise(analysis, node));
  const live = recursiveCalls(usages, (node) => canSuspend(analysis, node));
  for (const { node } of awaited.length > 0 ? awaited : live) {
    const message = "an async function cannot await itself, directly or through other functions";
    analysis.reporter.error(node, "ASYNC_RECURSION", message);
  }
}

/** A registration owns the result slot of its handler and passes watched arrays to it. */
function triggerUsage(
  analysis: Analysis,
  registration: Registration,
  { state, channels }: Usage,
): Usage {
  const { kind, node, handler } = registration;
  const usage = emptyUsage();
  if (returnedArray(analysis, handler)?.kind === "new") {
    usage.arrays.set(node, { node, isWritten: false });
  }
  if (kind === "on") {
    return { ...usage, state, channels, devices: new Map([[registration.origin.device, node]]) };
  }
  if (kind === "watch" && registration.field.kind === "array") {
    const array = fieldSource(analysis, registration.field.array);
    const [parameter] = handler.parameters;
    usage.arrays.set(array, { node, isWritten: false });
    usage.calls.push({
      callee: handler,
      node,
      arrays: new Map(parameter ? [[parameter, array]] : []),
    });
  }
  return usage;
}

/** What a watcher gets from its state field. */
export function fieldSource(analysis: Analysis, array: ArrayNode): ArraySource {
  return dynamicField(analysis, array) ?? array;
}

function follow(usages: ReadonlyMap<FunctionNode, Usage>, start: readonly FunctionNode[]): Usage[] {
  return [...reachable(usages, start)].flatMap((node) => usages.get(node) ?? []);
}

function routeRoots(
  { reporter }: Analysis,
  { http }: ProgramModel,
  usages: ReadonlyMap<FunctionNode, Usage>,
): Root[] {
  const handlers = routeHandlers(http);
  if (handlers.length === 0) {
    return [];
  }
  // A single connection runs one handler at a time. Other slots can run any of the same code.
  const used = follow(usages, handlers);
  if (http.server && http.server.maxConnections > 1) {
    const waiting = used.flatMap(({ channels }) => channels).filter(({ waits }) => waits);
    for (const { node, side } of waiting) {
      const message = `multiple HTTP connections can act as the ${side} of this channel. Set maxConnections to 1`;
      reporter.error(node, "CHANNEL_SPSC", message);
    }
  }
  return [{ core: 0, usages: used }];
}

/** Whether the function of a `watch` or `when` is a task of its own, which can wait. */
export function isPolled(registration: Registration): boolean {
  const isChecked = registration.kind === "value" || registration.kind === "when";
  return isChecked && registration.pauseMs !== undefined;
}

/** The functions that the executor calls for a registration. */
export function registeredFunctions(registration: Registration): readonly FunctionNode[] {
  const { kind, handler } = registration;
  if (kind === "value") {
    return [registration.read, handler];
  }
  return kind === "when" ? [registration.condition, handler] : [handler];
}

/** The same functions, in groups of those that cannot run while another one of the group waits. */
export function registeredTasks(registration: Registration): readonly (readonly FunctionNode[])[] {
  const functions = registeredFunctions(registration);
  return isPolled(registration) ? functions.map((node) => [node]) : [functions];
}

function buildRoots(
  analysis: Analysis,
  model: ProgramModel,
  usages: ReadonlyMap<FunctionNode, Usage>,
  boot: Usage,
): readonly Root[] {
  const registered = model.registrations.flatMap((registration) =>
    registeredTasks(registration).map((functions): Root => ({
      core: registration.kind === "spawn1" ? 1 : 0,
      usages: [
        ...follow(usages, functions),
        ...(functions.includes(registration.handler)
          ? [triggerUsage(analysis, registration, boot)]
          : []),
      ],
    })),
  );
  const booted = [
    boot,
    ...follow(
      usages,
      boot.calls.map(({ callee }) => callee),
    ),
  ];
  return [
    ...registered,
    ...routeRoots(analysis, model, usages),
    { core: 0, usages: booted, isBoot: true },
  ];
}

/* ---- Cross-core ownership ---- */

function devicesOn(roots: readonly Root[], core: CoreId): ReadonlyMap<ProgramDevice, Node> {
  const onCore = roots.filter((root) => root.core === core).flatMap(({ usages }) => usages);
  return new Map(onCore.flatMap(({ devices }) => [...devices]));
}

function busOf(device: ProgramDevice): BusRef | undefined {
  if ("i2c" in device) {
    return device.i2c.bus;
  }
  return "bus" in device ? device.bus : undefined;
}

/** What all devices of a kind share, because the HAL has only one of it. */
const SHARED_BY_KIND: Partial<Record<ProgramDevice["kind"], string>> = {
  Analog: "the ADC",
  NeoPixel: "the NeoPixel output",
};

function sharesHardware(a: ProgramDevice, b: ProgramDevice): boolean {
  const first = busOf(a);
  const second = busOf(b);
  const isSameBus = first !== undefined && first.bus === second?.bus && first.id === second.id;
  return a === b || isSameBus || (a.kind === b.kind && SHARED_BY_KIND[a.kind] !== undefined);
}

/** Why `device` cannot belong to core 1, given the devices of core 0. */
function core1Conflict(device: ProgramDevice, core0: Iterable<ProgramDevice>): string | undefined {
  if (isRadioDevice(device)) {
    return "radio devices must be used on core 0; pass data to core 1 via a Channel";
  }
  const rival = [...core0].find((other) => sharesHardware(device, other));
  if (rival === undefined) {
    return undefined;
  }
  const shared = SHARED_BY_KIND[device.kind] ?? "its bus";
  const reason = rival === device ? "is" : `shares ${shared} with \`${rival.name}\`, which is`;
  return `\`${device.name}\` ${reason} also used on core 0; keep each peripheral on one core`;
}

/** Interrupts are routed to the core that set a peripheral up, so one core must own it. */
function checkDevices({ reporter }: Analysis, roots: readonly Root[]): ReadonlySet<ProgramDevice> {
  const core0 = devicesOn(roots, 0);
  const core1 = devicesOn(roots, 1);
  for (const [device, node] of core1) {
    const message = core1Conflict(device, core0.keys());
    if (message !== undefined) {
      reporter.error(node, "CROSS_CORE_DEVICE", message);
    }
  }
  return new Set(core1.keys());
}

interface ChannelSide extends ChannelUse {
  readonly root: Root;
}

function checkChannelSide({ reporter }: Analysis, uses: readonly ChannelSide[]): void {
  const [first] = uses;
  const otherCore = uses.find(({ root }) => root.core !== first?.root.core);
  if (first !== undefined && otherCore !== undefined) {
    const message = `both cores act as ${first.side}; a channel has one ${first.side} core`;
    reporter.error(otherCore.node, "CROSS_CORE_CHANNEL", message);
  }
  const waiting = uses.filter(({ waits }) => waits);
  const otherTask = waiting.find(({ root }) => root !== waiting[0]?.root);
  if (otherTask !== undefined) {
    const message = `only one task can wait as ${otherTask.side} of a channel`;
    reporter.error(otherTask.node, "CHANNEL_SPSC", message);
  }
}

function channelArguments(
  analysis: Analysis,
  calls: readonly CallEdge[],
  parameter: ParameterDeclaration,
): ChannelSource[] {
  return calls.flatMap(({ callee, node }) => {
    if (callee !== parameter.parent || !isCallExpression(node)) {
      return [];
    }
    const index = callee.parameters.indexOf(parameter);
    const value = node.arguments[index] ?? parameter.initializer;
    const source = value && channelSource(analysis, value);
    if (!source) {
      analysis.reporter.error(
        value ?? node,
        "CHANNEL_SPSC",
        "the channel argument must identify a single channel",
      );
    }
    return source ?? [];
  });
}

/** Follow only callers on this root, so a helper can serve different queues on different cores. */
function channelSides(analysis: Analysis, root: Root): ChannelSide[] {
  const calls = root.usages.flatMap(({ calls: edges }) => edges);
  return root.usages
    .flatMap(({ channels }) => channels)
    .flatMap((use) => {
      const sources = new Set([use.channel]);
      for (const source of sources) {
        if (isParameterDeclaration(source)) {
          addAll(sources, channelArguments(analysis, calls, source));
        }
      }
      return [...sources].filter(isNewExpression).map((channel) => ({ ...use, channel, root }));
    });
}

function checkChannels(analysis: Analysis, roots: readonly Root[]): void {
  const uses = roots.flatMap((root) => channelSides(analysis, root));
  const sides = Map.groupBy(uses, ({ channel }) => channel);
  for (const channelUses of sides.values()) {
    for (const side of ["sender", "receiver"]) {
      checkChannelSide(
        analysis,
        channelUses.filter((use) => use.side === side),
      );
    }
  }
}

/* ---- Arrays ---- */

export function arraysFor(bindings: ArrayBindings, source: ArraySource): readonly ArrayNode[] {
  return isCreatedArray(source) ? [source] : [...(bindings.get(source) ?? [])];
}

/** The arrays that each name stands for, also when it is passed on. */
export function bindArrays(
  passed: readonly PassedArray[],
  known: ArrayBindings = new Map(),
): ArrayBindings {
  const bindings: ArrayBindings = new Map(known);
  let found = -1;
  let size = 0;
  while (found !== size) {
    found = size;
    for (const [parameter, source] of passed) {
      const arrays = [...(bindings.get(parameter) ?? []), ...arraysFor(bindings, source)];
      bindings.set(parameter, new Set(arrays));
    }
    size = [...bindings.values()].flatMap((arrays) => [...arrays]).length;
  }
  return bindings;
}

function passedIn(usages: readonly Usage[]): readonly PassedArray[] {
  return usages.flatMap(({ calls }) => calls.flatMap(({ arrays }) => [...arrays]));
}

interface RootArrayUse extends ArrayUse {
  readonly array: ArrayNode;
  readonly core: CoreId;
}

function arrayUses(analysis: Analysis, { usages, core }: Root): readonly RootArrayUse[] {
  const bindings = bindArrays(passedIn(usages), pointerBindings(analysis));
  return usages.flatMap(({ arrays }) =>
    [...arrays].flatMap(([source, use]) =>
      arraysFor(bindings, source).map((array) => ({ ...use, array, core })),
    ),
  );
}

function isCreatedBy(analysis: Analysis, node: FunctionNode, array: ArrayNode): boolean {
  return isDefaultValue(array) || arrayHome(analysis, array) === node;
}

/** An array of a function has one static slot, so two runs cannot use it at the same time. */
function checkArrayRecursion(analysis: Analysis, usages: ReadonlyMap<FunctionNode, Usage>): void {
  for (const [node, { calls, arrays }] of usages) {
    const isRecursive = reachable(
      usages,
      calls.map(({ callee }) => callee),
    ).has(node);
    const defaults = calls.flatMap((call) => [...call.arrays.values()]);
    const slots = [...arrays.keys(), ...defaults]
      .filter(isCreatedArray)
      .filter((array) => isSharedSlot(analysis, array) && isCreatedBy(analysis, node, array));
    const [slot] = slots;
    if (isRecursive && analysis.heap !== undefined) {
      addAll(analysis.heap.arrays, slots);
    } else if (isRecursive && slot !== undefined) {
      const message = `this function calls itself, and all its runs would share \`${arrayName(analysis, slot)}\`; keep the values in variables, or the array at module level`;
      analysis.reporter.error(slot, "ARRAY_RECURSION", message);
    }
  }
}

/** What each task has for itself, or only core 0 can use. */
const SEPARATE_STORAGES: ReadonlySet<ArrayStorage> = new Set(["frame", "heap"]);

/**
 * Two cores can read an array at the same time, but not while one of them changes it. The module body
 * is done before core 1 starts, and every task has a frame of its own.
 */
function checkSharedArrays(analysis: Analysis, roots: readonly Root[]): void {
  const running = roots.filter(({ isBoot }) => isBoot !== true);
  const uses = running
    .flatMap((root) => arrayUses(analysis, root))
    .filter(
      ({ array }) =>
        hasOwnSlot(analysis, array) && !SEPARATE_STORAGES.has(arrayStorage(analysis, array)),
    );
  for (const [array, group] of Map.groupBy(uses, (use) => use.array)) {
    const isChanged = group.some(({ isWritten }) => isWritten) || isSharedSlot(analysis, array);
    const other = group.find(({ core }) => core === 1);
    if (isChanged && other !== undefined && group.some(({ core }) => core === 0)) {
      const message = `both cores use \`${arrayName(analysis, array)}\`, which changes; send its values through a \`Channel\``;
      const node = isSharedSlot(analysis, array) ? array : other.node;
      analysis.reporter.error(node, "CROSS_CORE_ARRAY", message);
    }
  }
}

/** What `source` stands for on core 1, if that needs the heap or is replaced on core 0. */
function heapArray(
  analysis: Analysis,
  bindings: ArrayBindings,
  source: ArraySource,
): ArrayNode | undefined {
  const arrays = arraysFor(bindings, source);
  return isPropertyAssignment(source)
    ? arrays[0]
    : arrays.find((array) => arrayStorage(analysis, array) === "heap");
}

/** Arrays that need the heap, and where the functions of a root use them. */
function heapUses(
  analysis: Analysis,
  { usages }: Root,
): readonly (readonly [array: ArrayNode, node: Node])[] {
  const bindings = bindArrays(passedIn(usages), pointerBindings(analysis));
  return usages.flatMap(({ arrays }) =>
    [...arrays].flatMap(([source, { node }]) => {
      const array = heapArray(analysis, bindings, source);
      const isLocal = array !== undefined && source === array && arrayHome(analysis, array);
      return array ? [[array, isLocal ? array : node] as const] : [];
    }),
  );
}

/** Nothing guards the allocator and the reference counts, so the heap belongs to core 0. */
function checkHeap(analysis: Analysis, roots: readonly Root[]): void {
  const uses = roots.filter(({ core }) => core === 1).flatMap((root) => heapUses(analysis, root));
  const firstUses = new Map(uses.toReversed());
  for (const [array, node] of firstUses) {
    const message = `\`${arrayName(analysis, array)}\` needs the heap, which only core 0 can use; limit its length, or send its values through a \`Channel\``;
    analysis.reporter.error(node, "CROSS_CORE_ARRAY", message);
  }
}

/** The same for strings: those that core 1 builds, and state fields that keep one. */
function checkCore1Texts(
  { project, reporter }: Analysis,
  model: ProgramModel,
  usages: readonly Usage[],
): void {
  const isText = (name: string): boolean => {
    const field = model.state.get(name);
    return field?.kind === "scalar" && isManaged(field.type);
  };
  const fields = usages.flatMap(({ state }) =>
    [...state].flatMap(([name, node]) => (isText(name) ? [node] : [])),
  );
  if (project.facts.text.name === "text") {
    for (const node of new Set([...usages.flatMap(({ texts }) => texts), ...fields])) {
      const message = `\`${node.getText()}\` needs the heap, which only core 0 can use; send its values through a \`Channel\``;
      reporter.error(node, "DYNAMIC_ALLOC", message);
    }
  }
}

export function analyzeUsage(analysis: Analysis, model: ProgramModel): OwnershipModel {
  const usages = functionUsages(analysis, model);
  checkRecursion(analysis, usages);
  checkArrayRecursion(analysis, usages);
  const bootNodes = model.boot.flatMap((node) => [
    node,
    ...bodyDescendants(analysis.project, node),
  ]);
  const roots = buildRoots(analysis, model, usages, usageOf(analysis, model, bootNodes));
  checkChannels(analysis, roots);
  checkSharedArrays(analysis, roots);
  checkHeap(analysis, roots);
  const core1 = roots.filter(({ core }) => core === 1).flatMap((root) => root.usages);
  checkCore1Texts(analysis, model, core1);
  return {
    sharedState: new Set([
      ...core1.flatMap(({ state }) => [...state.keys()]),
      ...(core1.length ? model.persist.keys() : []),
    ]),
    core1Devices: checkDevices(analysis, roots),
    passedArrays: new Set(
      roots.flatMap(({ usages: used }) =>
        [...bindArrays(passedIn(used), pointerBindings(analysis)).values()].flatMap((set) => [
          ...set,
        ]),
      ),
    ),
  };
}
