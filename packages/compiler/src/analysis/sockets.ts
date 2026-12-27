import { type Node, isCallExpression, isPropertyAccessExpression } from "typescript/ast";

import { unwrap } from "../ast.ts";
import { httpType } from "../facts.ts";
import type { Project } from "../types.ts";

/** Whether `node` is what a route gets first, before its context. */
export function isRouteInput(project: Project, node: Node): boolean {
  return httpType(project, node) === "Request" || isSocket(project, node);
}

export function isSocket(project: Project, node: Node): boolean {
  return httpType(project, node) === "WsSocket";
}

/** The method that `node` calls, if that is one of a WebSocket. */
export function socketMethod(project: Project, node: Node): string | undefined {
  const callee = isCallExpression(node) ? node.expression : undefined;
  const isMethod =
    callee !== undefined &&
    isPropertyAccessExpression(callee) &&
    isSocket(project, unwrap(callee.expression));
  return isMethod ? callee.name.text : undefined;
}

const WAITS = new Set(["send", "sendBytes", "receive", "close"]);

/** Whether `node` calls a method of a WebSocket for which the task has to wait. */
export function isSocketWait(project: Project, node: Node): boolean {
  return WAITS.has(socketMethod(project, node) ?? "");
}
