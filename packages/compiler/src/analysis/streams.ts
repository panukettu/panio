import {
  type CallExpression,
  type NewExpression,
  type Node,
  type ObjectLiteralExpression,
  isBindingElement,
  isCallExpression,
  isIdentifier,
  isNewExpression,
  isObjectLiteralExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isStringLiteral,
  isVariableDeclaration,
} from "tsrs/ast";

import { outermost, unwrap } from "../ast.ts";
import { httpType } from "../facts.ts";
import { resolveBinding, unalias } from "../scope.ts";
import type { Analysis, FunctionNode, LiveBody, LiveKind, Project } from "../types.ts";
import { entryOf, propertyKey, staticPropertyKey } from "./refs.ts";

interface MemberAccess {
  readonly owner: Node;
  readonly name: string;
}

export function memberAccess(project: Project, node: Node): MemberAccess | undefined {
  const member = unalias(project, node);
  if (isPropertyAccessExpression(member)) {
    return { owner: member.expression, name: member.name.text };
  }
  if (!isBindingElement(member)) {
    return undefined;
  }
  const source = member.parent.parent;
  const key = member.propertyName ?? member.name;
  const name = key && staticPropertyKey(key);
  const owner = isVariableDeclaration(source) && source.initializer;
  return owner && name ? { owner, name } : undefined;
}

export function isInvocation(node: Node): node is CallExpression | NewExpression {
  return isCallExpression(node) || isNewExpression(node);
}

/* ---- Responses ---- */

export function returnsResponse({ facts }: Project, node: FunctionNode): boolean {
  const returns = facts.ofFunction.get(node)?.returns;
  return returns?.kind === "unsupported" && returns.http === "Response";
}

function isResponseClass(project: Project, node: Node): boolean {
  const target = unalias(project, node);
  const binding = isIdentifier(target) ? resolveBinding(project, target) : undefined;
  return binding?.kind === "panio" && binding.name === "Response";
}

function isLiveKind(name: string | undefined): name is LiveKind {
  return name === "stream" || name === "sse";
}

/** `Response.stream(write)` */
function calledBody(project: Project, node: CallExpression, write: Node): LiveBody | undefined {
  const member = memberAccess(project, node.expression);
  return member !== undefined && isLiveKind(member.name) && isResponseClass(project, member.owner)
    ? { kind: member.name, write }
    : undefined;
}

function staticProperty(node: ObjectLiteralExpression, key: string): Node | undefined {
  let found: Node | undefined;
  for (const property of node.properties) {
    const entry = entryOf(property);
    if (entry !== undefined && staticPropertyKey(entry.name) === key) {
      found = entry.value;
    }
  }
  return found;
}

/** `new Response({ kind: "stream", write })` */
function createdBody(project: Project, node: NewExpression, body: Node): LiveBody | undefined {
  const record = unalias(project, body);
  if (!isObjectLiteralExpression(record) || !isResponseClass(project, node.expression)) {
    return undefined;
  }
  const named = staticProperty(record, "kind");
  const literal = named && unalias(project, named);
  const kind = literal && isStringLiteral(literal) ? literal.text : undefined;
  return isLiveKind(kind) ? { kind, write: staticProperty(record, "write") } : undefined;
}

/** What `node` sends if it creates a response that a function writes piece by piece. */
export function liveBody(project: Project, node: Node): LiveBody | undefined {
  if (!isInvocation(node) || httpType(project, node) !== "Response") {
    return undefined;
  }
  const [first] = node.arguments ?? [];
  if (first === undefined) {
    return undefined;
  }
  return isCallExpression(node)
    ? calledBody(project, node, first)
    : createdBody(project, node, first);
}

/** Whether a function is written where the response is created that runs it. */
export function isLiveCallback(project: Project, node: Node): boolean {
  const write = outermost(node);
  const { parent } = write;
  const body = isPropertyAssignment(parent) ? outermost(parent.parent) : write;
  return liveBody(project, body.parent)?.write === write;
}

/* ---- Writers ---- */

export function isWriter(project: Project, node: Node): boolean {
  const type = httpType(project, node);
  return type === "ChunkWriter" || type === "SseWriter";
}

/** `write`, `send` or `isOpen` if `node` calls that of the writer for a response. */
export function writerMethod(project: Project, node: Node): string | undefined {
  const callee = isCallExpression(node) ? node.expression : undefined;
  const isMethod =
    callee !== undefined &&
    isPropertyAccessExpression(callee) &&
    isWriter(project, unwrap(callee.expression));
  return isMethod ? callee.name.text : undefined;
}

function isNamedEntry(analysis: Analysis, property: Node): boolean {
  const entry = entryOf(property);
  return entry !== undefined && propertyKey(entry.name, analysis) !== undefined;
}

/** Whether an object literal shows all its fields by name. */
export function isPlainRecord(analysis: Analysis, node: Node): node is ObjectLiteralExpression {
  return (
    isObjectLiteralExpression(node) &&
    node.properties.every((property) => isNamedEntry(analysis, property))
  );
}

/** Whether `node` sends a piece of a response, for which the task has to wait. */
export function isWrite(project: Project, node: Node): boolean {
  const method = writerMethod(project, node);
  return method === "write" || method === "send";
}
