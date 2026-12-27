import {
  type Node,
  SyntaxKind,
  isArrayLiteralExpression,
  isBinaryExpression,
  isCallExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
  isSpreadElement,
} from "typescript/ast";

import { isBranch, outermost, unwrap } from "../ast.ts";
import type { Analysis, JsonSchema } from "../types.ts";
import { isResponse, resolveRef } from "./refs.ts";

/** The bits of the integer that tells which fields a client has sent. */
const MAX_REQUIRED_FIELDS = 64;

function isJsonReply(analysis: Analysis, node: Node, body: Node): boolean {
  if (!isCallExpression(node) || node.arguments[0] !== body) {
    return false;
  }
  const callee = resolveRef(analysis, node.expression);
  return callee?.kind === "member" && callee.name === "json" && isResponse(callee.owner);
}

/** Whether `node` is what `a ?? node` falls back to; the left side is computed before its check. */
function isFallback(node: Node): boolean {
  const { parent } = node;
  return (
    isBinaryExpression(parent) &&
    parent.operatorToken.kind === SyntaxKind.QuestionQuestionToken &&
    parent.right === node
  );
}

/** Whether `node` is a literal that only lists more elements for the one around it. */
function isListedPart(node: Node): boolean {
  return isSpreadElement(node.parent) && isArrayLiteralExpression(unwrap(node));
}

/** Whether `Response.json` writes the value of `node` right away, so that nothing has to keep it. */
export function isWrittenAsJson(analysis: Analysis, node: Node): boolean {
  const value = outermost(node);
  const { parent } = value;
  if (isPropertyAssignment(parent) || isShorthandPropertyAssignment(parent)) {
    return isWrittenAsJson(analysis, parent.parent);
  }
  const isPart = isArrayLiteralExpression(parent) || isListedPart(value);
  return isPart || isBranch(value) || isFallback(value)
    ? isWrittenAsJson(analysis, parent)
    : isJsonReply(analysis, parent, value);
}

function partsOf(schema: JsonSchema): readonly JsonSchema[] {
  switch (schema.kind) {
    case "array": {
      return [schema.element];
    }
    case "record": {
      return schema.fields.map(({ value }) => value);
    }
    case "union": {
      return schema.members.map(({ record }) => record);
    }
    default: {
      return [];
    }
  }
}

function hasArray(schema: JsonSchema): boolean {
  return schema.kind === "array" || partsOf(schema).some(hasArray);
}

function isTooLarge(schema: JsonSchema): boolean {
  const isLarge = schema.kind === "record" && schema.fields.length > MAX_REQUIRED_FIELDS;
  return isLarge || partsOf(schema).some(isTooLarge);
}

/** Whether a request can put arrays on the heap. */
export function readsArrays({ project }: Analysis): boolean {
  return [...project.facts.json.values()].some(
    (schema) => schema !== undefined && hasArray(schema),
  );
}

/** Without a heap, there is no room for arrays whose length the client chooses. */
export function checkJson({ project, heap, reporter }: Analysis): boolean {
  const calls = [...project.facts.json];
  const unknown = calls.filter(([, schema]) => schema === undefined || isTooLarge(schema));
  const arrays = calls.filter(([, schema]) => schema !== undefined && hasArray(schema));
  for (const [node] of unknown) {
    const message = `\`req.json\` needs the type of the value, e.g. \`req.json<{ level: u8 }>()\`; it can have numbers, booleans, strings, arrays, optional fields, up to ${MAX_REQUIRED_FIELDS} fields in an object, and unions of literals or of objects with a tag`;
    reporter.error(node, "UNSUPPORTED", message);
  }
  for (const [node] of heap === undefined ? arrays : []) {
    const message =
      "an array from a request lives on the heap; set `memory.heap` in panio.config.ts";
    reporter.error(node, "DYNAMIC_ALLOC", message);
  }
  return unknown.length === 0 && (heap !== undefined || arrays.length === 0);
}
