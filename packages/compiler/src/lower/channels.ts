import { type NewExpression, isIdentifier, isVariableDeclaration } from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { optionalOf } from "../ctypes.ts";
import type { ChannelInstance, Codegen, StructType } from "../types.ts";
import { uniqueName } from "./values.ts";

const MAX_CAPACITY = 32_767;

function channelName(node: NewExpression): string {
  const { parent } = node;
  const isNamed = isVariableDeclaration(parent) && isIdentifier(parent.name);
  return isNamed ? parent.name.text : "channel";
}

function channelCapacity({ analysis }: Codegen, node: NewExpression): number {
  const [argument = node] = node.arguments ?? [];
  const capacity = evaluate(analysis, argument);
  const isValid =
    typeof capacity === "number" &&
    Number.isInteger(capacity) &&
    capacity >= 1 &&
    capacity <= MAX_CAPACITY;
  if (!isValid) {
    const message = `the capacity must be a constant integer in 1..${MAX_CAPACITY}`;
    analysis.reporter.error(argument, "NOT_CONSTANT", message);
  }
  return isValid ? capacity : 1;
}

/** The static ring buffer behind a `new Channel<T, N>(N)`; created on first use. */
export function channelOf(codegen: Codegen, node: NewExpression): ChannelInstance | undefined {
  const known = codegen.channels.get(node);
  if (known !== undefined) {
    return known;
  }
  const fact = codegen.analysis.project.facts.ofNode.get(node);
  if (fact?.kind !== "channel") {
    const message = "channel elements must be primitives or plain structs of a known size";
    codegen.analysis.reporter.error(node, "UNSUPPORTED", message);
    return undefined;
  }
  const channel = {
    cName: uniqueName(codegen, "ch", channelName(node)),
    element: fact.element,
    capacity: channelCapacity(codegen, node),
  };
  codegen.channels.set(node, channel);
  return channel;
}

/** What `tryRecv` returns: the element, or nothing when the channel is empty. */
export function receivedType({ analysis }: Codegen, { element }: ChannelInstance): StructType {
  return optionalOf(analysis.project.structs, element);
}
