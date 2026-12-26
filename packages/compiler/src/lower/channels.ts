import { type NewExpression, isIdentifier, isVariableDeclaration } from "typescript/ast";

import { MAX_ELEMENTS, evaluate } from "../analysis/constants.ts";
import { U16, optionalOf, isManaged } from "../ctypes.ts";
import type { CType, ChannelInstance, Codegen, Expr, StructType } from "../types.ts";
import { uniqueName } from "./values.ts";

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
    capacity <= MAX_ELEMENTS;
  if (!isValid) {
    const message = `the capacity must be a constant integer in 1..${MAX_ELEMENTS}`;
    analysis.reporter.error(argument, "NOT_CONSTANT", message);
  }
  return isValid ? capacity : 1;
}

function elementOf({ analysis }: Codegen, node: NewExpression): CType | undefined {
  const fact = analysis.project.facts.ofNode.get(node);
  const element = fact?.kind === "channel" ? fact.element : undefined;
  if (element !== undefined && !isManaged(element)) {
    return element;
  }
  const message = element
    ? "a channel copies its elements to the other core, which cannot use the heap; send numbers, booleans or literals instead of arrays and strings that the program builds"
    : "channel elements must be primitives or plain structs of a known size";
  analysis.reporter.error(node, "UNSUPPORTED", message);
  return undefined;
}

/** The static ring buffer behind a `new Channel<T, N>(N)`; created on first use. */
export function channelOf(codegen: Codegen, node: NewExpression): ChannelInstance | undefined {
  const known = codegen.channels.get(node);
  if (known !== undefined) {
    return known;
  }
  const element = elementOf(codegen, node);
  if (element === undefined) {
    return undefined;
  }
  const name = channelName(node);
  const channel = {
    name,
    cName: uniqueName(codegen, "ch", name),
    element,
    capacity: channelCapacity(codegen, node),
  };
  codegen.channels.set(node, channel);
  return channel;
}

export function channelLength({ cName }: ChannelInstance): Expr {
  return { code: `${cName}_len(&${cName})`, type: U16 };
}

/** What `tryRecv` returns: the element, or nothing when the channel is empty. */
export function receivedType({ analysis }: Codegen, { element }: ChannelInstance): StructType {
  return optionalOf(analysis.project.structs, element);
}
