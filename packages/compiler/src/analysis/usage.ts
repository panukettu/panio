import {
  type CallExpression,
  type Node,
  isBindingElement,
  isCallExpression,
  isIdentifier,
  isPropertyAccessExpression,
  isPropertyAssignment,
} from "typescript/ast";

import { descendants, isAsync, isFunctionNode, ownDescendants } from "../ast.ts";
import type {
  Analysis,
  BusRef,
  CallEdge,
  ChannelUse,
  CoreId,
  Device,
  FunctionNode,
  FunctionUsage,
  OwnershipModel,
  ProgramModel,
  Ref,
} from "../types.ts";
import { isRadioDevice } from "./radios.ts";
import { bindingElementRef, resolveRef, rootOf } from "./refs.ts";

/** One independently scheduled piece of code: a registration, or the boot statements. */
interface Root {
  readonly core: CoreId;
  readonly usages: readonly FunctionUsage[];
}

interface UsageDraft {
  readonly calls: CallEdge[];
  readonly state: Map<string, Node>;
  readonly devices: Map<Device, Node>;
  readonly channels: ChannelUse[];
}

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
  const device = root.kind === "instance" ? model.devices.get(root.node) : undefined;
  if (device !== undefined) {
    draft.devices.set(device, node);
  }
}

function recordCall(analysis: Analysis, draft: UsageDraft, node: CallExpression): void {
  const callee = resolveRef(analysis, node.expression);
  if (callee?.kind === "function") {
    draft.calls.push({ callee: callee.node, node });
  }
  if (callee?.kind !== "member" || callee.owner.kind !== "instance") {
    return;
  }
  const { className, node: channel } = callee.owner;
  const use = className === "Channel" ? CHANNEL_METHODS[callee.name] : undefined;
  if (use !== undefined) {
    draft.channels.push({ ...use, channel, node });
  }
}

/** The name of a member is not a reference to a variable that happens to share it. */
function isMemberName(node: Node): boolean {
  const { parent } = node;
  return isPropertyAccessExpression(parent) || isPropertyAssignment(parent)
    ? parent.name === node
    : isBindingElement(parent) && parent.propertyName === node;
}

function usageOf(analysis: Analysis, model: ProgramModel, nodes: readonly Node[]): FunctionUsage {
  const draft: UsageDraft = { calls: [], state: new Map(), devices: new Map(), channels: [] };
  for (const node of nodes) {
    const isReference =
      (isIdentifier(node) && !isMemberName(node)) || isPropertyAccessExpression(node);
    const ref = isBindingElement(node)
      ? bindingElementRef(analysis, node)
      : isReference && resolveRef(analysis, node);
    if (ref) {
      recordRef(model, draft, ref, node);
    }
    if (isCallExpression(node)) {
      recordCall(analysis, draft, node);
    }
  }
  return draft;
}

function functionUsages(
  analysis: Analysis,
  model: ProgramModel,
): ReadonlyMap<FunctionNode, FunctionUsage> {
  const functions = [...analysis.project.modules.values()]
    .flatMap(({ file }) => descendants(file))
    .filter(isFunctionNode);
  return new Map(functions.map((node) => [node, usageOf(analysis, model, ownDescendants(node))]));
}

function reachable(
  usages: ReadonlyMap<FunctionNode, FunctionUsage>,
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

/** A frame that contained itself would have no static size. */
function checkRecursion(
  analysis: Analysis,
  usages: ReadonlyMap<FunctionNode, FunctionUsage>,
): void {
  for (const [node, { calls }] of usages) {
    const recursive = returnsPromise(analysis, node)
      ? calls.find(({ callee }) => reachable(usages, [callee]).has(node))
      : undefined;
    if (recursive !== undefined) {
      const message = "an async function cannot await itself, directly or through other functions";
      analysis.reporter.error(recursive.node, "ASYNC_RECURSION", message);
    }
  }
}

function buildRoots(
  model: ProgramModel,
  usages: ReadonlyMap<FunctionNode, FunctionUsage>,
  boot: FunctionUsage,
): readonly Root[] {
  const follow = (start: readonly FunctionNode[]): FunctionUsage[] =>
    [...reachable(usages, start)].flatMap((node) => usages.get(node) ?? []);
  const { state, channels } = boot;
  const registered = model.registrations.map((registration): Root => {
    const own = follow([registration.handler]);
    const source: FunctionUsage[] =
      registration.kind === "on"
        ? [
            {
              calls: [],
              state,
              devices: new Map([[registration.origin.device, registration.node]]),
              channels,
            },
          ]
        : [];
    return { core: registration.kind === "spawn1" ? 1 : 0, usages: [...own, ...source] };
  });
  const booted = [boot, ...follow(boot.calls.map(({ callee }) => callee))];
  return [...registered, { core: 0, usages: booted }];
}

/* ---- Cross-core ownership ---- */

function devicesOn(roots: readonly Root[], core: CoreId): ReadonlyMap<Device, Node> {
  const onCore = roots.filter((root) => root.core === core).flatMap(({ usages }) => usages);
  return new Map(onCore.flatMap(({ devices }) => [...devices]));
}

function busOf(device: Device): BusRef | undefined {
  if ("i2c" in device) {
    return device.i2c.bus;
  }
  return "bus" in device ? device.bus : undefined;
}

function sharesHardware(a: Device, b: Device): boolean {
  const first = busOf(a);
  const second = busOf(b);
  const isSameBus = first !== undefined && first.bus === second?.bus && first.id === second.id;
  return a === b || isSameBus;
}

/** Why `device` cannot belong to core 1, given the devices of core 0. */
function core1Conflict(device: Device, core0: Iterable<Device>): string | undefined {
  if (isRadioDevice(device)) {
    return "radio devices must be used on core 0; pass data to core 1 via a Channel";
  }
  const rival = [...core0].find((other) => sharesHardware(device, other));
  if (rival === undefined) {
    return undefined;
  }
  const reason = rival === device ? "is" : `shares its bus with \`${rival.name}\`, which is`;
  return `\`${device.name}\` ${reason} also used on core 0; keep each peripheral on one core`;
}

/** Interrupts are routed to the core that set a peripheral up, so one core must own it. */
function checkDevices({ reporter }: Analysis, roots: readonly Root[]): ReadonlySet<Device> {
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

function checkChannels(analysis: Analysis, roots: readonly Root[]): void {
  const uses = roots.flatMap((root) =>
    root.usages.flatMap(({ channels }) => channels.map((use): ChannelSide => ({ ...use, root }))),
  );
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

export function analyzeUsage(analysis: Analysis, model: ProgramModel): OwnershipModel {
  const usages = functionUsages(analysis, model);
  checkRecursion(analysis, usages);
  const bootNodes = model.boot.flatMap((node) => [node, ...ownDescendants(node)]);
  const roots = buildRoots(model, usages, usageOf(analysis, model, bootNodes));
  checkChannels(analysis, roots);
  const core1 = roots.filter(({ core }) => core === 1).flatMap((root) => root.usages);
  return {
    sharedState: new Set(core1.flatMap(({ state }) => [...state.keys()])),
    core1Devices: checkDevices(analysis, roots),
  };
}
