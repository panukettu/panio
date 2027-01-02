import {
  type CallExpression,
  type ConditionalExpression,
  type Node,
  isCallExpression,
  isConditionalExpression,
  isNoSubstitutionTemplateLiteral,
  isPropertyAccessExpression,
  isStringLiteral,
  isTemplateExpression,
} from "tsrs/ast";

import { evaluate } from "../analysis/constants.ts";
import { resolveRef } from "../analysis/refs.ts";
import { isConcatenation, isText } from "../analysis/texts.ts";
import { isOptionalChain, unwrap } from "../ast.ts";
import {
  BOOL,
  F32,
  I32,
  U32,
  isFlagged,
  isNumeric,
  isOptional,
  isScalar,
  isSlice,
  optionalPlace,
} from "../ctypes.ts";
import type { Analysis, Expr, FunctionScope, OptionalExpr, ScalarType } from "../types.ts";
import { saturate } from "./calls.ts";
import { lowerCondition, lowerExpression } from "./expressions.ts";
import { mayBeMissing, optionalValue } from "./optionals.ts";
import { checkOperandOrder } from "./order.ts";
import { isUndefined } from "./presence.ts";
import { INVALID, capture, chooseCode, fail, stringLiteral, temporary, use } from "./values.ts";

interface StringSearch {
  readonly helper: string;
  readonly type: ScalarType;
  readonly defaultPosition: string;
  readonly nanPosition?: string;
}

interface PositionSpec {
  readonly fallback: string;
  readonly nanFallback?: string;
}

const STRING_SEARCHES: Readonly<Record<string, StringSearch>> = {
  startsWith: { helper: "panio_str_starts_with", type: BOOL, defaultPosition: "0" },
  endsWith: { helper: "panio_str_ends_with", type: BOOL, defaultPosition: "INT32_MAX" },
  includes: { helper: "panio_str_includes", type: BOOL, defaultPosition: "0" },
  indexOf: { helper: "panio_str_index_of", type: I32, defaultPosition: "0" },
  lastIndexOf: {
    helper: "panio_str_last_index_of",
    type: I32,
    defaultPosition: "INT32_MAX",
    nanPosition: "INT32_MAX",
  },
};

function constantView(codegen: FunctionScope["codegen"], constant: string): string {
  const { length } = new TextEncoder().encode(constant);
  return `(${use(codegen, "panio_str_view_t")}){PANIO_STR(${stringLiteral(constant)}), ${length}u, false}`;
}

function pointerView(codegen: FunctionScope["codegen"], code: string): string {
  const helper = isFlagged(codegen.analysis.project.facts.text)
    ? "panio_view_ram"
    : "panio_view_flash";
  return `${use(codegen, helper)}(${code})`;
}

/** A string expression viewed as bytes, without allocating or copying. */
export function stringView(
  { codegen }: FunctionScope,
  { type, code, constant }: Expr,
): string | undefined {
  if (typeof constant === "string") {
    return constantView(codegen, constant);
  }
  if (isFlagged(type)) {
    return `${use(codegen, "panio_view_string")}(${code})`;
  }
  if (isSlice(type)) {
    return `${use(codegen, "panio_view_slice")}(${code})`;
  }
  if (isScalar(type, "symbol")) {
    return `${use(codegen, "panio_view_flash")}(${use(codegen, "panio_symbol_name")}(${code}))`;
  }
  return isScalar(type, "string") ? pointerView(codegen, code) : undefined;
}

function conditionalPosition(
  scope: FunctionScope,
  node: ConditionalExpression,
  spec: PositionSpec,
): string | undefined {
  const test = lowerCondition(scope, node.condition);
  const whenTrue = capture(scope, () => lowerPosition(scope, node.whenTrue, spec));
  const whenFalse = capture(scope, () => lowerPosition(scope, node.whenFalse, spec));
  if (whenTrue.value === undefined || whenFalse.value === undefined) {
    return undefined;
  }
  return chooseCode(
    scope,
    I32,
    test,
    { ...whenTrue, value: whenTrue.value },
    { ...whenFalse, value: whenFalse.value },
  );
}

function positionCode(scope: FunctionScope, value: Expr, nanFallback?: string): string {
  if (nanFallback !== undefined && isScalar(value.type, "f32")) {
    return typeof value.constant === "number" && Number.isNaN(value.constant)
      ? nanFallback
      : `${use(scope.codegen, "panio_pos_end_f32")}(${value.code})`;
  }
  return saturate(scope, value, "i32");
}

function presentPosition(
  scope: FunctionScope,
  node: Node,
  { fallback, nanFallback }: PositionSpec,
): string | undefined {
  const optional = mayBeMissing(scope, node)
    ? optionalValue(scope, node)
    : { value: lowerExpression(scope, node) };
  if (optional.value === INVALID) {
    return undefined;
  }
  if (optional.isPresent === "false") {
    return fallback;
  }
  if (!isNumeric(optional.value.type)) {
    fail(scope, node, "position must be a number");
    return undefined;
  }
  const code = positionCode(scope, optional.value, nanFallback);
  return optional.isPresent === undefined
    ? code
    : `(${optional.isPresent} ? ${code} : ${fallback})`;
}

function lowerPosition(
  scope: FunctionScope,
  node: Node | undefined,
  spec: PositionSpec,
): string | undefined {
  if (node === undefined || isUndefined(scope, node)) {
    return spec.fallback;
  }
  const target = unwrap(node);
  return isConditionalExpression(target)
    ? conditionalPosition(scope, target, spec)
    : presentPosition(scope, target, spec);
}

function lowerSearch(scope: FunctionScope, node: Node): string | undefined {
  const search = lowerExpression(scope, node);
  if (search === INVALID) {
    return undefined;
  }
  const needle = stringView(scope, search);
  if (needle === undefined) {
    fail(scope, node, "search argument must be a string");
  }
  return needle;
}

function lowerSearchArgs(
  scope: FunctionScope,
  node: CallExpression,
  haystack: string,
  { helper, type, defaultPosition, nanPosition }: StringSearch,
): Expr {
  const [searchNode, posNode] = node.arguments;
  if (searchNode === undefined) {
    return fail(scope, node, "expected a search string");
  }
  const needle = lowerSearch(scope, searchNode);
  const spec: PositionSpec = {
    fallback: defaultPosition,
    ...(nanPosition !== undefined && { nanFallback: nanPosition }),
  };
  const pos = needle && lowerPosition(scope, posNode, spec);
  return needle === undefined || pos === undefined
    ? INVALID
    : { code: `${use(scope.codegen, helper)}(${haystack}, ${needle}, ${pos})`, type };
}

function lowerCharCodeAt(scope: FunctionScope, node: CallExpression, haystack: string): Expr {
  const index = lowerPosition(scope, node.arguments[0], { fallback: "0" });
  return index === undefined
    ? INVALID
    : { code: `${use(scope.codegen, "panio_str_char_code_at")}(${haystack}, ${index})`, type: F32 };
}

function lowerStringMethod(
  scope: FunctionScope,
  node: CallExpression,
  receiverNode: Node,
  method: string,
): Expr | undefined {
  const search = Object.hasOwn(STRING_SEARCHES, method) ? STRING_SEARCHES[method] : undefined;
  if (search === undefined && method !== "charCodeAt") {
    return undefined;
  }
  checkOperandOrder(scope, node, [receiverNode, ...node.arguments]);
  const receiver = lowerExpression(scope, receiverNode);
  if (receiver === INVALID) {
    return INVALID;
  }
  const haystack = stringView(scope, receiver);
  if (haystack === undefined) {
    return undefined;
  }
  return search
    ? lowerSearchArgs(scope, node, haystack, search)
    : lowerCharCodeAt(scope, node, haystack);
}

export function lowerStringCall(scope: FunctionScope, node: CallExpression): Expr | undefined {
  const { expression } = node;
  if (!isPropertyAccessExpression(expression) || isOptionalChain(expression)) {
    return undefined;
  }
  return lowerStringMethod(scope, node, expression.expression, expression.name.text);
}

function isTextLiteralOrBuild(analysis: Analysis, target: Node): boolean {
  return (
    isStringLiteral(target) ||
    isNoSubstitutionTemplateLiteral(target) ||
    isTemplateExpression(target) ||
    isConcatenation(analysis, target)
  );
}

function isStringReceiver(analysis: Analysis, node: Node): boolean {
  const target = unwrap(node);
  if (isTextLiteralOrBuild(analysis, target) || typeof evaluate(analysis, target) === "string") {
    return true;
  }
  const fact = analysis.project.facts.ofNode.get(target);
  return isText(isOptional(fact) ? optionalPlace(fact) : fact);
}

export function isOptionalStringCall(scope: FunctionScope, node: Node): boolean {
  if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression)) {
    return false;
  }
  const { expression } = node;
  if (isOptionalChain(expression) || expression.name.text !== "codePointAt") {
    return false;
  }
  const { analysis } = scope.codegen;
  return (
    resolveRef(analysis, expression) === undefined &&
    isStringReceiver(analysis, expression.expression)
  );
}

export function lowerOptionalStringCall(scope: FunctionScope, node: Node): OptionalExpr {
  if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression)) {
    return { value: INVALID };
  }
  const receiverNode = node.expression.expression;
  checkOperandOrder(scope, node, [receiverNode, ...node.arguments]);
  const receiver = lowerExpression(scope, receiverNode);
  const haystack = receiver === INVALID ? undefined : stringView(scope, receiver);
  const index = haystack && lowerPosition(scope, node.arguments[0], { fallback: "0" });
  if (haystack === undefined || index === undefined) {
    return { value: INVALID };
  }
  const code = temporary(scope, "codePoint", U32);
  const isPresent = `${use(scope.codegen, "panio_str_code_point_at")}(${haystack}, ${index}, &${code})`;
  return { isPresent, value: { code, type: U32 } };
}
