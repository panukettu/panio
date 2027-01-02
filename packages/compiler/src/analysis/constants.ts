import {
  type BinaryExpression,
  type BindingElement,
  type CallExpression,
  type ConditionalExpression,
  type ElementAccessExpression,
  type EnumDeclaration,
  type EnumMember,
  type Identifier,
  type Node,
  type ObjectLiteralExpression,
  type PrefixUnaryExpression,
  type PropertyAccessExpression,
  type PropertyName,
  SyntaxKind,
  type TemplateExpression,
  type VariableDeclaration,
  isArrayLiteralExpression,
  isAsExpression,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isConditionalExpression,
  isElementAccessExpression,
  isEnumDeclaration,
  isEnumMember,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isNonNullExpression,
  isNumericLiteral,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isSatisfiesExpression,
  isSpreadAssignment,
  isStringLiteral,
  isTemplateExpression,
  isTypeReferenceNode,
  isVariableDeclaration,
} from "tsrs/ast";

import {
  type NodeHandlers,
  TYPED_ARRAY_BYTES,
  arrayElements,
  children,
  descendants,
  filledArray,
  handle,
  isArrayNode,
  isTypedArray,
  isConst,
  isFunctionNode,
  isListed,
  isMemberName,
  isOptionalChain,
  unwrap,
  unwrapSyntax,
  writtenTarget,
} from "../ast.ts";
import { VOID, intRange, isIntName, isScalar, typedElementBytes } from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis, ArrayNode, Binding, Constant, Ref, TypeFact } from "../types.ts";
import {
  constantKey,
  declarationRef,
  elementKey,
  isImmutable,
  isUndefinedName,
  recordProperty,
  resolveRef,
} from "./refs.ts";

/** Array lengths are `uint16_t` and stay positive as `int16_t`, like those of channels. */
export const MAX_ELEMENTS = 32_767;

type NumberOperator = (left: number, right: number) => number;

const NUMBER_OPERATORS: Partial<Record<SyntaxKind, NumberOperator>> = {
  [SyntaxKind.PlusToken]: (left, right) => left + right,
  [SyntaxKind.MinusToken]: (left, right) => left - right,
  [SyntaxKind.AsteriskToken]: (left, right) => left * right,
  [SyntaxKind.SlashToken]: (left, right) => left / right,
  [SyntaxKind.PercentToken]: (left, right) => left % right,
  [SyntaxKind.AsteriskAsteriskToken]: (left, right) => left ** right,
  [SyntaxKind.LessThanLessThanToken]: (left, right) => left << right,
  [SyntaxKind.GreaterThanGreaterThanToken]: (left, right) => left >> right,
  [SyntaxKind.GreaterThanGreaterThanGreaterThanToken]: (left, right) => left >>> right,
  [SyntaxKind.AmpersandToken]: (left, right) => left & right,
  [SyntaxKind.BarToken]: (left, right) => left | right,
  [SyntaxKind.CaretToken]: (left, right) => left ^ right,
};

const NUMBER_PREFIXES: Partial<Record<SyntaxKind, (value: number) => number>> = {
  [SyntaxKind.MinusToken]: (value) => -value,
  [SyntaxKind.PlusToken]: (value) => value,
  [SyntaxKind.TildeToken]: (value) => ~value,
};

type RelationalOperator = (left: number | string, right: number | string) => boolean;

const RELATIONAL_OPERATORS: Partial<Record<SyntaxKind, RelationalOperator>> = {
  [SyntaxKind.LessThanToken]: (left, right) => left < right,
  [SyntaxKind.LessThanEqualsToken]: (left, right) => left <= right,
  [SyntaxKind.GreaterThanToken]: (left, right) => left > right,
  [SyntaxKind.GreaterThanEqualsToken]: (left, right) => left >= right,
};

const EQUALITY_OPERATORS = new Set([
  SyntaxKind.EqualsEqualsEqualsToken,
  SyntaxKind.ExclamationEqualsEqualsToken,
  SyntaxKind.EqualsEqualsToken,
  SyntaxKind.ExclamationEqualsToken,
]);

const LOGICAL_OPERATORS = new Set([
  SyntaxKind.AmpersandAmpersandToken,
  SyntaxKind.BarBarToken,
  SyntaxKind.QuestionQuestionToken,
]);

const SHORT_CIRCUIT_OPS = new Set([
  SyntaxKind.AmpersandAmpersandToken,
  SyntaxKind.BarBarToken,
  SyntaxKind.QuestionQuestionToken,
]);

const UNIT_HELPERS: Readonly<Record<string, (value: number) => Constant>> = {
  us: (value) => ({ kind: "duration", us: value }),
  ms: (value) => ({ kind: "duration", us: value * 1000 }),
  sec: (value) => ({ kind: "duration", us: value * 1_000_000 }),
  hz: (value) => ({ kind: "frequency", hz: value }),
};

const MATH_CONSTANTS = new Map<string, number>([
  ["E", Math.E],
  ["LN2", Math.LN2],
  ["LN10", Math.LN10],
  ["LOG2E", Math.LOG2E],
  ["LOG10E", Math.LOG10E],
  ["PI", Math.PI],
  ["SQRT1_2", Math.SQRT1_2],
  ["SQRT2", Math.SQRT2],
]);

const NUMBER_CONSTANTS = new Map<string, number>([
  ["NaN", Number.NaN],
  ["POSITIVE_INFINITY", Number.POSITIVE_INFINITY],
  ["NEGATIVE_INFINITY", Number.NEGATIVE_INFINITY],
  ["MAX_SAFE_INTEGER", Number.MAX_SAFE_INTEGER],
  ["MIN_SAFE_INTEGER", Number.MIN_SAFE_INTEGER],
]);

const NUMBER_PREDICATES = new Map<string, (value: unknown) => boolean>([
  ["isNaN", Number.isNaN],
  ["isFinite", Number.isFinite],
  ["isInteger", Number.isInteger],
  ["isSafeInteger", Number.isSafeInteger],
]);

type MathEvaluator = (values: readonly number[]) => number | undefined;

function unaryMath(fn: (value: number) => number): MathEvaluator {
  return (values) => {
    const [x] = values;
    return values.length === 1 && x !== undefined ? fn(x) : undefined;
  };
}

function binaryMath(fn: (left: number, right: number) => number): MathEvaluator {
  return (values) => {
    const [a, b] = values;
    return values.length === 2 && a !== undefined && b !== undefined ? fn(a, b) : undefined;
  };
}

function variadicMath(fn: (...values: number[]) => number): MathEvaluator {
  return (values) => fn(...values);
}

const MATH_FUNCTIONS = new Map<string, MathEvaluator>([
  ["abs", unaryMath(Math.abs)],
  ["acos", unaryMath(Math.acos)],
  ["acosh", unaryMath(Math.acosh)],
  ["asin", unaryMath(Math.asin)],
  ["asinh", unaryMath(Math.asinh)],
  ["atan", unaryMath(Math.atan)],
  ["atan2", binaryMath(Math.atan2)],
  ["atanh", unaryMath(Math.atanh)],
  ["cbrt", unaryMath(Math.cbrt)],
  ["ceil", unaryMath(Math.ceil)],
  ["clz32", unaryMath(Math.clz32)],
  ["cos", unaryMath(Math.cos)],
  ["cosh", unaryMath(Math.cosh)],
  ["exp", unaryMath(Math.exp)],
  ["expm1", unaryMath(Math.expm1)],
  ["floor", unaryMath(Math.floor)],
  ["fround", unaryMath(Math.fround)],
  ["hypot", variadicMath(Math.hypot)],
  ["imul", binaryMath(Math.imul)],
  ["log", unaryMath(Math.log)],
  ["log1p", unaryMath(Math.log1p)],
  ["log10", unaryMath(Math.log10)],
  ["log2", unaryMath(Math.log2)],
  ["max", variadicMath(Math.max)],
  ["min", variadicMath(Math.min)],
  ["pow", binaryMath(Math.pow)],
  ["round", unaryMath(Math.round)],
  ["sign", unaryMath(Math.sign)],
  ["sin", unaryMath(Math.sin)],
  ["sinh", unaryMath(Math.sinh)],
  ["sqrt", unaryMath(Math.sqrt)],
  ["tan", unaryMath(Math.tan)],
  ["tanh", unaryMath(Math.tanh)],
  ["trunc", unaryMath(Math.trunc)],
]);

function saturate(helper: string, value: number): Constant | undefined {
  const name = helper.slice(2).toLowerCase();
  if (!helper.startsWith("as") || !isIntName(name)) {
    return undefined;
  }
  const [min, max] = intRange(name);
  return Math.trunc(Math.min(max, Math.max(min, value))) || 0;
}

function evaluateNumbers(analysis: Analysis, nodes: readonly Node[]): number[] | undefined {
  const values: number[] = [];
  for (const node of nodes) {
    const value = evaluate(analysis, node);
    if (typeof value !== "number") {
      return undefined;
    }
    values.push(value);
  }
  return values;
}

function evaluateMath(
  analysis: Analysis,
  name: string,
  args: readonly Node[],
): Constant | undefined {
  const evaluator = MATH_FUNCTIONS.get(name);
  if (evaluator === undefined) {
    return undefined;
  }
  const values = evaluateNumbers(analysis, args);
  return values === undefined ? undefined : evaluator(values);
}

type StringSearchFn = (receiver: string, search: string, pos?: number) => Constant;

const STRING_SEARCHES = new Map<string, StringSearchFn>([
  ["startsWith", (receiver, search, pos) => receiver.startsWith(search, pos)],
  ["endsWith", (receiver, search, pos) => receiver.endsWith(search, pos)],
  ["includes", (receiver, search, pos) => receiver.includes(search, pos)],
  ["indexOf", (receiver, search, pos) => receiver.indexOf(search, pos)],
  ["lastIndexOf", (receiver, search, pos) => receiver.lastIndexOf(search, pos)],
]);

function stringMethodName(node: CallExpression): string | undefined {
  const { expression } = node;
  if (!isPropertyAccessExpression(expression) || isOptionalChain(expression)) {
    return undefined;
  }
  return expression.name.text;
}

const FLOAT_MATH = new Set([
  "acos",
  "acosh",
  "asin",
  "asinh",
  "atan",
  "atan2",
  "atanh",
  "cbrt",
  "cos",
  "cosh",
  "exp",
  "expm1",
  "fround",
  "hypot",
  "log",
  "log1p",
  "log10",
  "log2",
  "pow",
  "sin",
  "sinh",
  "sqrt",
  "tan",
  "tanh",
]);

const FLOAT_BINARY_OPS = new Set([
  SyntaxKind.PlusToken,
  SyntaxKind.MinusToken,
  SyntaxKind.AsteriskToken,
  SyntaxKind.SlashToken,
  SyntaxKind.PercentToken,
  SyntaxKind.AsteriskAsteriskToken,
]);

const PASS_FLOAT_MATH = new Set(["abs", "min", "max", "sign"]);

function isMathFloatCall(analysis: Analysis, node: CallExpression): boolean {
  const callee = resolveRef(analysis, node.expression);
  const isMath =
    callee?.kind === "member" && callee.owner.kind === "global" && callee.owner.name === "Math";
  if (!isMath) {
    return false;
  }
  if (FLOAT_MATH.has(callee.name)) {
    return true;
  }
  return (
    PASS_FLOAT_MATH.has(callee.name) && node.arguments.some((arg) => isFloatConstant(analysis, arg))
  );
}

function isAnnotatedFloat({ project }: Analysis, decl: VariableDeclaration): boolean {
  return isIdentifier(decl.name) && isScalar(project.facts.ofNode.get(decl.name) ?? VOID, "f32");
}

function isFloatDecl(analysis: Analysis, decl: VariableDeclaration): boolean {
  if (!isConst(decl) || decl.initializer === undefined || analysis.resolving.has(decl)) {
    return false;
  }
  if (isAnnotatedFloat(analysis, decl)) {
    return true;
  }
  analysis.resolving.add(decl);
  const result = isIdentifier(decl.name) && isFloatConstant(analysis, decl.initializer);
  analysis.resolving.delete(decl);
  return result;
}

function isFloatVariable(analysis: Analysis, node: Identifier): boolean {
  const binding = resolveBinding(analysis.project, node);
  return (
    binding?.kind === "declaration" &&
    isVariableDeclaration(binding.node) &&
    isFloatDecl(analysis, binding.node)
  );
}

function isFloatBranch(analysis: Analysis, node: Node): boolean {
  if (isFloatConstant(analysis, node)) {
    return true;
  }
  const value = evaluate(analysis, node);
  return typeof value === "number" && !Number.isInteger(value);
}

function isFloatBinary(analysis: Analysis, target: BinaryExpression): boolean {
  if (target.operatorToken.kind === SyntaxKind.CommaToken) {
    return isFloatConstant(analysis, target.right);
  }
  const winner = logicalWinner(analysis, target);
  if (winner !== undefined) {
    return isFloatConstant(analysis, winner.node);
  }
  return (
    FLOAT_BINARY_OPS.has(target.operatorToken.kind) &&
    (isFloatConstant(analysis, target.left) || isFloatConstant(analysis, target.right))
  );
}

function isFloatCompound(analysis: Analysis, target: Node): boolean {
  if (isConditionalExpression(target)) {
    return isFloatBranch(analysis, target.whenTrue) || isFloatBranch(analysis, target.whenFalse);
  }
  if (isPrefixUnaryExpression(target)) {
    const keepsFloat =
      target.operator === SyntaxKind.MinusToken || target.operator === SyntaxKind.PlusToken;
    return keepsFloat && isFloatConstant(analysis, target.operand);
  }
  return isBinaryExpression(target) && isFloatBinary(analysis, target);
}

function isCharCodeCall(analysis: Analysis, node: CallExpression): boolean {
  if (stringMethodName(node) !== "charCodeAt" || !isPropertyAccessExpression(node.expression)) {
    return false;
  }
  return (
    resolveRef(analysis, node.expression) === undefined &&
    typeof evaluate(analysis, node.expression.expression) === "string"
  );
}

function isNumberFloatCall(analysis: Analysis, node: CallExpression): boolean {
  const callee = resolveRef(analysis, node.expression);
  const [arg] = node.arguments;
  return (
    callee?.kind === "global" &&
    callee.name === "Number" &&
    arg !== undefined &&
    isFloatConstant(analysis, arg)
  );
}

function isFloatTypeNode(node: Node): boolean {
  return isTypeReferenceNode(node) && isIdentifier(node.typeName) && node.typeName.text === "f32";
}

function isFloatWrapper(analysis: Analysis, node: Node): boolean {
  const fact = analysis.project.facts.ofNode.get(node);
  if (fact !== undefined && isScalar(fact, "f32")) {
    return true;
  }
  return (isAsExpression(node) || isSatisfiesExpression(node)) && isFloatTypeNode(node.type);
}

function wrappedExpression(node: Node): Node | undefined {
  const isWrapped =
    isParenthesizedExpression(node) ||
    isAsExpression(node) ||
    isSatisfiesExpression(node) ||
    isNonNullExpression(node);
  return isWrapped ? node.expression : undefined;
}

function hasFloatAssertion(analysis: Analysis, node: Node): boolean {
  let current: Node | undefined = node;
  while (current !== undefined) {
    if (isFloatWrapper(analysis, current)) {
      return true;
    }
    current = wrappedExpression(current);
  }
  return false;
}

/** Whether a folded numeric expression came from a float-returning operation like `Math.sqrt`. */
export function isFloatConstant(analysis: Analysis, node: Node): boolean {
  if (hasFloatAssertion(analysis, node)) {
    return true;
  }
  const target = unwrap(node);
  if (isCallExpression(target)) {
    return (
      isMathFloatCall(analysis, target) ||
      isCharCodeCall(analysis, target) ||
      isNumberFloatCall(analysis, target)
    );
  }
  return isIdentifier(target)
    ? isFloatVariable(analysis, target)
    : isFloatCompound(analysis, target);
}

function evaluateOptionalPosition(
  analysis: Analysis,
  node: Node | undefined,
): { readonly value: number | undefined } | undefined {
  if (node === undefined || isUndefinedName(analysis, node)) {
    return { value: undefined };
  }
  const value = evaluate(analysis, node);
  return typeof value === "number" ? { value } : undefined;
}

function applyStringSearch(
  analysis: Analysis,
  run: StringSearchFn,
  receiver: string,
  args: readonly Node[],
): Constant | undefined {
  const [searchNode, posNode] = args;
  const search = args.length <= 2 && searchNode ? evaluate(analysis, searchNode) : undefined;
  if (typeof search !== "string" || !receiver.isWellFormed() || !search.isWellFormed()) {
    return undefined;
  }
  const pos = evaluateOptionalPosition(analysis, posNode);
  return pos === undefined ? undefined : run(receiver, search, pos.value);
}

function applyCharCodeAt(
  analysis: Analysis,
  receiver: string,
  args: readonly Node[],
): Constant | undefined {
  if (args.length > 1 || !receiver.isWellFormed()) {
    return undefined;
  }
  const pos = evaluateOptionalPosition(analysis, args[0]);
  return pos === undefined ? undefined : receiver.charCodeAt(pos.value ?? 0);
}

const MAX_FIXED_DIGITS = 6;
const FLOAT_TEXT_LIMIT = 1e21;

function effectiveNumber(analysis: Analysis, node: Node, value: number): number {
  return isFloatConstant(analysis, node) || (Number.isFinite(value) && !Number.isInteger(value))
    ? Math.fround(value)
    : value;
}

function formatConstantFloat(value: number): string | undefined {
  const single = Math.fround(value);
  if (!Number.isFinite(single)) {
    return String(single);
  }
  return Number.isInteger(single) && Math.abs(single) < FLOAT_TEXT_LIMIT
    ? single.toFixed(0)
    : undefined;
}

function formatConstantNumber(analysis: Analysis, node: Node, value: number): string | undefined {
  if (isFloatConstant(analysis, node)) {
    return formatConstantFloat(value);
  }
  return isExactTextNumber(value) ? String(value) : undefined;
}

function evaluateRadix(analysis: Analysis, node: Node | undefined): number | undefined {
  if (node === undefined || isUndefinedName(analysis, node)) {
    return 10;
  }
  const value = evaluate(analysis, node);
  return typeof value === "number" && Number.isInteger(value) && value >= 2 && value <= 36
    ? value
    : undefined;
}

function evaluateNumberToString(
  analysis: Analysis,
  receiverNode: Node,
  receiver: number,
  args: readonly Node[],
): Constant | undefined {
  if (args.length > 1) {
    return undefined;
  }
  const radix = evaluateRadix(analysis, args[0]);
  if (radix === undefined) {
    return undefined;
  }
  if (radix === 10) {
    return formatConstantNumber(analysis, receiverNode, receiver);
  }
  return Number.isSafeInteger(receiver) && !isFloatConstant(analysis, receiverNode)
    ? receiver.toString(radix)
    : undefined;
}

function evaluateFixedDigits(analysis: Analysis, node: Node | undefined): number | undefined {
  if (node === undefined || isUndefinedName(analysis, node)) {
    return 0;
  }
  const value = evaluate(analysis, node);
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_FIXED_DIGITS
    ? value
    : undefined;
}

function evaluateNumberToFixed(
  analysis: Analysis,
  receiverNode: Node,
  receiver: number,
  args: readonly Node[],
): Constant | undefined {
  const digits = args.length <= 1 ? evaluateFixedDigits(analysis, args[0]) : undefined;
  if (digits === undefined) {
    return undefined;
  }
  if (!isFloatConstant(analysis, receiverNode) && Number.isSafeInteger(receiver)) {
    return receiver.toFixed(digits);
  }
  const single = Math.fround(receiver);
  if (!Number.isFinite(single)) {
    return String(single);
  }
  return Math.abs(single) < FLOAT_TEXT_LIMIT ? single.toFixed(digits) : undefined;
}

function evaluateStringMethod(
  analysis: Analysis,
  method: string,
  receiver: string,
  args: readonly Node[],
): Constant | undefined {
  if (method === "toString") {
    return args.length === 0 ? receiver : undefined;
  }
  if (method === "charCodeAt") {
    return applyCharCodeAt(analysis, receiver, args);
  }
  const search = STRING_SEARCHES.get(method);
  return search && applyStringSearch(analysis, search, receiver, args);
}

function evaluateNumberMethod(
  analysis: Analysis,
  method: string,
  receiverNode: Node,
  receiver: number,
  args: readonly Node[],
): Constant | undefined {
  if (method === "toString") {
    return evaluateNumberToString(analysis, receiverNode, receiver, args);
  }
  return method === "toFixed"
    ? evaluateNumberToFixed(analysis, receiverNode, receiver, args)
    : undefined;
}

function evaluateValueCall(analysis: Analysis, node: CallExpression): Constant | undefined {
  const method = stringMethodName(node);
  if (method === undefined || !isPropertyAccessExpression(node.expression)) {
    return undefined;
  }
  const receiverNode = node.expression.expression;
  const receiver = evaluate(analysis, receiverNode);
  if (typeof receiver === "string") {
    return evaluateStringMethod(analysis, method, receiver, node.arguments);
  }
  if (typeof receiver === "boolean") {
    return method === "toString" && node.arguments.length === 0 ? String(receiver) : undefined;
  }
  return typeof receiver === "number"
    ? evaluateNumberMethod(analysis, method, receiverNode, receiver, node.arguments)
    : undefined;
}

function evaluateBuiltin(
  analysis: Analysis,
  name: string,
  [argument]: readonly Node[],
): Constant | undefined {
  const value = argument === undefined ? undefined : evaluate(analysis, argument);
  return typeof value === "number"
    ? (UNIT_HELPERS[name]?.(value) ?? saturate(name, value))
    : undefined;
}

interface FoldedPrimitive {
  readonly value: number | string | boolean | undefined;
}

function foldedPrimitive(analysis: Analysis, node: Node | undefined): FoldedPrimitive | undefined {
  if (node === undefined || isUndefinedName(analysis, node)) {
    return { value: undefined };
  }
  const value = evaluate(analysis, node);
  return typeof value === "object" || value === undefined ? undefined : { value };
}

function effectivePrimitive(
  analysis: Analysis,
  node: Node | undefined,
  value: FoldedPrimitive["value"],
): FoldedPrimitive["value"] {
  return typeof value === "number" && node !== undefined
    ? effectiveNumber(analysis, node, value)
    : value;
}

function evaluateNumberPredicate(
  analysis: Analysis,
  name: string,
  args: readonly Node[],
): Constant | undefined {
  const predicate = NUMBER_PREDICATES.get(name);
  if (predicate === undefined || args.length > 1) {
    return undefined;
  }
  const [arg] = args;
  const argument = foldedPrimitive(analysis, arg);
  return argument === undefined
    ? undefined
    : predicate(effectivePrimitive(analysis, arg, argument.value));
}

function evaluateObjectIs(analysis: Analysis, args: readonly Node[]): Constant | undefined {
  if (args.length > 2) {
    return undefined;
  }
  const [leftArg, rightArg] = args;
  const left = foldedPrimitive(analysis, leftArg);
  const right = foldedPrimitive(analysis, rightArg);
  return left === undefined || right === undefined
    ? undefined
    : Object.is(
        effectivePrimitive(analysis, leftArg, left.value),
        effectivePrimitive(analysis, rightArg, right.value),
      );
}

function evaluateGlobalPredicate(
  analysis: Analysis,
  name: "isNaN" | "isFinite",
  args: readonly Node[],
): Constant | undefined {
  if (args.length > 1) {
    return undefined;
  }
  const [argument] = args;
  if (argument === undefined || isUndefinedName(analysis, argument)) {
    return name === "isNaN";
  }
  const raw = evaluate(analysis, argument);
  if (typeof raw !== "number") {
    return undefined;
  }
  const value = effectiveNumber(analysis, argument, raw);
  return name === "isNaN" ? Number.isNaN(value) : Number.isFinite(value);
}

export function isValidCodePoint(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0x10_ff_ff;
}

function isScalarCodePoint(value: number): boolean {
  return isValidCodePoint(value) && (value < 0xd8_00 || value > 0xdf_ff);
}

function evaluateStringStatic(
  analysis: Analysis,
  name: string,
  args: readonly Node[],
): Constant | undefined {
  if (name === "fromCharCode") {
    const values = evaluateNumbers(analysis, args);
    if (values === undefined) {
      return undefined;
    }
    const text = String.fromCharCode(...values);
    return text.isWellFormed() ? text : undefined;
  }
  if (name === "fromCodePoint") {
    const values = evaluateNumbers(analysis, args);
    return values !== undefined && values.every(isScalarCodePoint)
      ? String.fromCodePoint(...values)
      : undefined;
  }
  return undefined;
}

function evaluateStringCall(analysis: Analysis, args: readonly Node[]): Constant | undefined {
  if (args.length === 0) {
    return "";
  }
  if (args.length > 1) {
    return undefined;
  }
  const [argument] = args;
  if (argument === undefined || isUndefinedName(analysis, argument)) {
    return "undefined";
  }
  return formatConstantPart(analysis, argument, evaluate(analysis, argument));
}

function toConstantNumber(value: Constant | undefined): number | undefined {
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  return typeof value === "string" ? Number(value) : undefined;
}

function evaluateNumberCall(analysis: Analysis, args: readonly Node[]): Constant | undefined {
  if (args.length === 0) {
    return 0;
  }
  const [argument] = args;
  if (args.length > 1 || argument === undefined) {
    return undefined;
  }
  return isUndefinedName(analysis, argument)
    ? Number.NaN
    : toConstantNumber(evaluate(analysis, argument));
}

function evaluateGlobalCall(
  analysis: Analysis,
  name: string,
  args: readonly Node[],
): Constant | undefined {
  if (name === "Boolean") {
    if (args.length > 1) {
      return undefined;
    }
    const argument = foldedPrimitive(analysis, args[0]);
    return argument === undefined ? undefined : Boolean(argument.value);
  }
  if (name === "String") {
    return evaluateStringCall(analysis, args);
  }
  if (name === "Number") {
    return evaluateNumberCall(analysis, args);
  }
  return name === "isNaN" || name === "isFinite"
    ? evaluateGlobalPredicate(analysis, name, args)
    : undefined;
}

function foldIsArrayFact(fact: TypeFact | undefined): boolean | undefined {
  if (fact?.kind === "sequence") {
    return fact.isTyped !== true;
  }
  if (fact?.kind === "maybeArray") {
    return fact.array.isTyped === true ? false : undefined;
  }
  return fact !== undefined && fact.kind !== "unsupported" ? false : undefined;
}

function foldIsArrayTarget(analysis: Analysis, target: Node): boolean | undefined {
  const fact = analysis.project.facts.ofNode.get(target);
  const fromFact = foldIsArrayFact(fact);
  if (fromFact !== undefined) {
    return fromFact;
  }
  if (isArrayLiteralExpression(target) || filledArray(target) !== undefined) {
    return true;
  }
  const isNonArray =
    fact === undefined &&
    (isObjectLiteralExpression(target) || evaluate(analysis, target) !== undefined);
  return isNonArray ? false : undefined;
}

function evaluateArrayIsArray(analysis: Analysis, args: readonly Node[]): Constant | undefined {
  if (args.length > 1) {
    return undefined;
  }
  const [arg] = args;
  if (arg === undefined || isUndefinedName(analysis, arg)) {
    return false;
  }
  return isPure(analysis, arg) ? foldIsArrayTarget(analysis, unwrapSyntax(arg)) : undefined;
}

function evaluateGlobalMemberCall(
  analysis: Analysis,
  owner: string,
  name: string,
  args: readonly Node[],
): Constant | undefined {
  if (owner === "Math") {
    return evaluateMath(analysis, name, args);
  }
  if (owner === "Number") {
    return evaluateNumberPredicate(analysis, name, args);
  }
  if (owner === "String") {
    return evaluateStringStatic(analysis, name, args);
  }
  if (owner === "Array" && name === "isArray") {
    return evaluateArrayIsArray(analysis, args);
  }
  return owner === "Object" && name === "is" ? evaluateObjectIs(analysis, args) : undefined;
}

function evaluateCall(analysis: Analysis, node: CallExpression): Constant | undefined {
  const callee = resolveRef(analysis, node.expression);
  if (callee === undefined) {
    return evaluateValueCall(analysis, node);
  }
  if (callee.kind === "builtin") {
    return evaluateBuiltin(analysis, callee.name, node.arguments);
  }
  if (callee.kind === "global") {
    return evaluateGlobalCall(analysis, callee.name, node.arguments);
  }
  const member =
    callee.kind === "member" && callee.owner.kind === "global"
      ? evaluateGlobalMemberCall(analysis, callee.owner.name, callee.name, node.arguments)
      : undefined;
  return member ?? (callee.kind === "member" ? evaluateValueCall(analysis, node) : undefined);
}

interface BranchChoice {
  readonly node: Node;
  readonly value?: Constant;
}

function conditionalBranch(analysis: Analysis, node: ConditionalExpression): Node | undefined {
  const condition = foldedPrimitive(analysis, node.condition);
  if (condition === undefined) {
    return undefined;
  }
  return condition.value ? node.whenTrue : node.whenFalse;
}

function logicalChoice(
  kind: SyntaxKind,
  { value }: FoldedPrimitive,
  node: BinaryExpression,
): BranchChoice | undefined {
  if (kind === SyntaxKind.QuestionQuestionToken) {
    return value === undefined ? { node: node.right } : { node: node.left, value };
  }
  if (kind === SyntaxKind.AmpersandAmpersandToken) {
    if (value === undefined) {
      return undefined;
    }
    return value ? { node: node.right } : { node: node.left, value };
  }
  return value ? { node: node.left, value } : { node: node.right };
}

function logicalWinner(analysis: Analysis, node: BinaryExpression): BranchChoice | undefined {
  const { kind } = node.operatorToken;
  if (!LOGICAL_OPERATORS.has(kind)) {
    return undefined;
  }
  const left = foldedPrimitive(analysis, node.left);
  return left === undefined ? undefined : logicalChoice(kind, left, node);
}

function evaluateConditional(
  analysis: Analysis,
  node: ConditionalExpression,
): Constant | undefined {
  const branch = conditionalBranch(analysis, node);
  return branch === undefined ? undefined : evaluate(analysis, branch);
}

function evaluateLogical(analysis: Analysis, node: BinaryExpression): Constant | undefined {
  const winner = logicalWinner(analysis, node);
  return winner === undefined ? undefined : (winner.value ?? evaluate(analysis, winner.node));
}

function isWellFormedText(value: unknown): boolean {
  return typeof value !== "string" || value.isWellFormed();
}

function areEqualPrimitives(
  left: number | string | boolean | undefined,
  right: number | string | boolean | undefined,
): boolean | undefined {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  if (typeof left !== typeof right || !isWellFormedText(left) || !isWellFormedText(right)) {
    return undefined;
  }
  return left === right;
}

function evaluateEquality(
  analysis: Analysis,
  node: BinaryExpression,
  isNegated: boolean,
): Constant | undefined {
  const left = foldedPrimitive(analysis, node.left);
  const right = foldedPrimitive(analysis, node.right);
  const equal =
    left === undefined || right === undefined
      ? undefined
      : areEqualPrimitives(left.value, right.value);
  if (equal === undefined) {
    return undefined;
  }
  return isNegated ? !equal : equal;
}

function evaluateRelational(
  analysis: Analysis,
  node: BinaryExpression,
  operator: RelationalOperator,
): Constant | undefined {
  const left = evaluate(analysis, node.left);
  const right = evaluate(analysis, node.right);
  if (typeof left === "number" && typeof right === "number") {
    return operator(left, right);
  }
  const areWellFormedStrings =
    typeof left === "string" &&
    typeof right === "string" &&
    left.isWellFormed() &&
    right.isWellFormed();
  return areWellFormedStrings ? operator(left, right) : undefined;
}

function isExactTextNumber(value: number): boolean {
  return !Number.isFinite(value) || Number.isSafeInteger(value);
}

function formatConstantPart(
  analysis: Analysis,
  node: Node,
  value: Constant | undefined,
): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "boolean") {
    return String(value);
  }
  return typeof value === "number" ? formatConstantNumber(analysis, node, value) : undefined;
}

function evaluatePlus(analysis: Analysis, node: BinaryExpression): Constant | undefined {
  const left = evaluate(analysis, node.left);
  const right = evaluate(analysis, node.right);
  if (typeof left === "number" && typeof right === "number") {
    return left + right;
  }
  if (typeof left !== "string" && typeof right !== "string") {
    return undefined;
  }
  const leftText = formatConstantPart(analysis, node.left, left);
  const rightText = formatConstantPart(analysis, node.right, right);
  return leftText !== undefined && rightText !== undefined ? `${leftText}${rightText}` : undefined;
}

function evaluateNumberBinary(analysis: Analysis, node: BinaryExpression): Constant | undefined {
  const operator = NUMBER_OPERATORS[node.operatorToken.kind];
  if (operator === undefined) {
    return undefined;
  }
  const left = evaluate(analysis, node.left);
  const right = evaluate(analysis, node.right);
  return typeof left === "number" && typeof right === "number" ? operator(left, right) : undefined;
}

function evaluateBinary(analysis: Analysis, node: BinaryExpression): Constant | undefined {
  const { kind } = node.operatorToken;
  if (kind === SyntaxKind.CommaToken) {
    return isPure(analysis, node.left) ? evaluate(analysis, node.right) : undefined;
  }
  if (LOGICAL_OPERATORS.has(kind)) {
    return evaluateLogical(analysis, node);
  }
  if (EQUALITY_OPERATORS.has(kind)) {
    const isNegated =
      kind === SyntaxKind.ExclamationEqualsEqualsToken ||
      kind === SyntaxKind.ExclamationEqualsToken;
    return evaluateEquality(analysis, node, isNegated);
  }
  const relational = RELATIONAL_OPERATORS[kind];
  if (relational !== undefined) {
    return evaluateRelational(analysis, node, relational);
  }
  return kind === SyntaxKind.PlusToken
    ? evaluatePlus(analysis, node)
    : evaluateNumberBinary(analysis, node);
}

function evaluateTemplate(analysis: Analysis, node: TemplateExpression): Constant | undefined {
  let result = node.head.text;
  for (const { expression, literal } of node.templateSpans) {
    const part = formatConstantPart(analysis, expression, evaluate(analysis, expression));
    if (part === undefined) {
      return undefined;
    }
    result += `${part}${literal.text}`;
  }
  return result;
}

function evaluatePrefix(analysis: Analysis, node: PrefixUnaryExpression): Constant | undefined {
  if (node.operator === SyntaxKind.ExclamationToken) {
    const operand = foldedPrimitive(analysis, node.operand);
    return operand === undefined ? undefined : !operand.value;
  }
  const value = evaluate(analysis, node.operand);
  return typeof value === "number" ? NUMBER_PREFIXES[node.operator]?.(value) : undefined;
}

/** Calls and assignments can have effects, and an array on the heap does not exist before. */
function hasEffect({ heap }: Analysis, node: Node): boolean {
  return (
    isAwaitExpression(node) ||
    writtenTarget(node) !== undefined ||
    (isCallExpression(node) && filledArray(node) === undefined) ||
    (isArrayNode(node) && heap?.arrays.has(node) === true)
  );
}

function isShortCircuit(node: Node): boolean {
  return (
    isConditionalExpression(node) ||
    (isBinaryExpression(node) && SHORT_CIRCUIT_OPS.has(node.operatorToken.kind))
  );
}

/** Whether nothing gets lost if `node` never runs. */
export function isPure(analysis: Analysis, node: Node): boolean {
  if (isFunctionNode(node) || isMemberName(node)) {
    return true;
  }
  if (hasEffect(analysis, node)) {
    return evaluate(analysis, node) !== undefined;
  }
  if (isShortCircuit(node) && evaluate(analysis, node) !== undefined) {
    return true;
  }
  return children(node).every((child) => isPure(analysis, child));
}

/** What a constant can be read from: a literal in `node` is not created then. */
function constantSource(analysis: Analysis, node: Node): Ref | undefined {
  return isPure(analysis, node) ? resolveRef(analysis, node) : undefined;
}

export function typedArrayBytes({ project }: Analysis, node: Node): number | undefined {
  return typedElementBytes(project.facts.ofNode.get(unwrapSyntax(node)));
}

function evaluateByteLength(
  analysis: Analysis,
  array: ArrayNode,
  receiver: Node,
): number | undefined {
  const bytes = typedArrayBytes(analysis, receiver);
  const length = bytes === undefined ? undefined : arrayLength(analysis, array);
  return bytes !== undefined && length !== undefined ? length * bytes : undefined;
}

function evaluateArrayProperty(
  analysis: Analysis,
  owner: Ref,
  receiver: Node,
  key: string,
): number | undefined {
  if (key === "BYTES_PER_ELEMENT") {
    return typedArrayBytes(analysis, receiver);
  }
  if (owner.kind !== "array" || analysis.resized.has(owner.node)) {
    return undefined;
  }
  if (key === "length") {
    return arrayLength(analysis, owner.node);
  }
  return key === "byteLength" ? evaluateByteLength(analysis, owner.node, receiver) : undefined;
}

/** What fields are destructured from; a literal with effects is not a constant source either. */
function patternSource(analysis: Analysis, declaration: Node): Ref | undefined {
  const initializer = isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  const isRead = initializer === undefined || isPure(analysis, initializer);
  return isRead ? declarationRef(analysis, declaration) : undefined;
}

function evaluateRecordElement(
  analysis: Analysis,
  record: ObjectLiteralExpression,
  key: string,
  initializer: Node | undefined,
): Constant | undefined {
  const value = recordProperty(record, key, analysis);
  if (value !== undefined && !isUndefinedName(analysis, value)) {
    return evaluate(analysis, value);
  }
  const isClosed = !record.properties.some(isSpreadAssignment);
  return isClosed && initializer !== undefined ? evaluate(analysis, initializer) : undefined;
}

function resolveElementValue(analysis: Analysis, node: BindingElement): Constant | undefined {
  const source = node.parent.parent;
  const owner = patternSource(analysis, source);
  const key = elementKey(node, analysis);
  if (owner === undefined || key === undefined || owner.kind === "global") {
    return undefined;
  }
  if (owner.kind === "record") {
    return evaluateRecordElement(analysis, owner.node, key, node.initializer);
  }
  const arrayValue =
    isVariableDeclaration(source) && source.initializer !== undefined
      ? evaluateArrayProperty(analysis, owner, source.initializer, key)
      : undefined;
  return arrayValue ?? evaluateMember(analysis, owner, key);
}

/** A field destructured from a constant record, or the `length` of an array. */
function evaluateElement(analysis: Analysis, node: BindingElement): Constant | undefined {
  const { resolving } = analysis;
  if (resolving.has(node)) {
    return undefined;
  }
  resolving.add(node);
  const value = resolveElementValue(analysis, node);
  resolving.delete(node);
  return value;
}

const GLOBAL_NUMBERS = new Map([
  ["Infinity", Number.POSITIVE_INFINITY],
  ["NaN", Number.NaN],
]);

const BUILTIN_CONSTANTS = new Map<string, Constant>([
  ["HIGH", true],
  ["LOW", false],
  ["NONE", "none"],
]);

function evaluateExternal(binding: Binding | undefined, name: string): Constant | undefined {
  if (binding === undefined) {
    return GLOBAL_NUMBERS.get(name);
  }
  return binding.kind === "panio" && binding.module !== "@0xp/panio/board"
    ? BUILTIN_CONSTANTS.get(binding.name)
    : undefined;
}

export function enumMemberKey(name: PropertyName): string | undefined {
  return isIdentifier(name) || isStringLiteral(name) || isNoSubstitutionTemplateLiteral(name)
    ? name.text
    : undefined;
}

export function findEnumMember(decl: EnumDeclaration, name: string): EnumMember | undefined {
  return decl.members.find((member) => enumMemberKey(member.name) === name);
}

function autoEnumValue(analysis: Analysis, member: EnumMember): number | undefined {
  const { parent } = member;
  if (!isEnumDeclaration(parent)) {
    return undefined;
  }
  const index = parent.members.indexOf(member);
  if (index === 0) {
    return 0;
  }
  const previous = index > 0 ? parent.members[index - 1] : undefined;
  const prevValue = previous && evaluateEnumMember(analysis, previous);
  return typeof prevValue === "number" ? prevValue + 1 : undefined;
}

function computeEnumMember(analysis: Analysis, member: EnumMember): number | string | undefined {
  if (member.initializer === undefined) {
    return autoEnumValue(analysis, member);
  }
  const value = evaluate(analysis, member.initializer);
  return typeof value === "number" || typeof value === "string" ? value : undefined;
}

export function evaluateEnumMember(
  analysis: Analysis,
  member: EnumMember,
): number | string | undefined {
  const { resolving } = analysis;
  if (resolving.has(member)) {
    return undefined;
  }
  resolving.add(member);
  const value = computeEnumMember(analysis, member);
  resolving.delete(member);
  return value;
}

function evaluateIdentifier(analysis: Analysis, node: Identifier): Constant | undefined {
  const binding = resolveBinding(analysis.project, node);
  if (binding?.kind !== "declaration") {
    return evaluateExternal(binding, node.text);
  }
  if (isEnumMember(binding.node)) {
    return evaluateEnumMember(analysis, binding.node);
  }
  if (isBindingElement(binding.node)) {
    return evaluateElement(analysis, binding.node);
  }
  return isVariableDeclaration(binding.node) ? evaluateVariable(analysis, binding.node) : undefined;
}

function evaluateVariable(
  analysis: Analysis,
  declaration: VariableDeclaration,
): Constant | undefined {
  const { resolving } = analysis;
  if (!isConst(declaration) || !declaration.initializer || resolving.has(declaration)) {
    return undefined;
  }
  resolving.add(declaration);
  const value = isIdentifier(declaration.name)
    ? evaluate(analysis, declaration.initializer)
    : undefined;
  resolving.delete(declaration);
  return value;
}

function evaluateGlobalMember(owner: string, name: string): Constant | undefined {
  if (owner === "Math") {
    return MATH_CONSTANTS.get(name);
  }
  if (owner === "Number") {
    return NUMBER_CONSTANTS.get(name);
  }
  return name === "BYTES_PER_ELEMENT" ? TYPED_ARRAY_BYTES.get(owner) : undefined;
}

function evaluateMember(analysis: Analysis, owner: Ref, name: string): Constant | undefined {
  if (owner.kind === "global") {
    return evaluateGlobalMember(owner.name, name);
  }
  if (owner.kind === "enum") {
    const member = findEnumMember(owner.node, name);
    return member && evaluateEnumMember(analysis, member);
  }
  const value = owner.kind === "record" ? recordProperty(owner.node, name, analysis) : undefined;
  return value && evaluate(analysis, value);
}

function evaluateProperty(
  analysis: Analysis,
  node: PropertyAccessExpression,
): Constant | undefined {
  if (isOptionalChain(node)) {
    return undefined;
  }
  const owner = constantSource(analysis, node.expression);
  if (owner === undefined) {
    return undefined;
  }
  return (
    evaluateArrayProperty(analysis, owner, node.expression, node.name.text) ??
    evaluateMember(analysis, owner, node.name.text)
  );
}

function isLength(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_ELEMENTS;
}

/** The length that `Array(length).fill(...)` or a typed array gets. */
function lengthArgument(node: ArrayNode): Node | undefined {
  return (isTypedArray(node) ? node : filledArray(node))?.arguments?.[0];
}

/** The number of elements that an array is created with, if it is valid. */
export function arrayLength(analysis: Analysis, node: ArrayNode): number | undefined {
  if (isArrayLiteralExpression(node)) {
    return isListed(node) ? node.elements.length : undefined;
  }
  const argument = lengthArgument(node);
  const length = argument && evaluate(analysis, argument);
  return typeof length === "number" && isLength(length) ? length : undefined;
}

/** The elements of an array that nothing can change. */
function fixedElements(analysis: Analysis, node: ArrayNode): readonly Node[] {
  const isFixed = isListed(node) && isImmutable(analysis, node) && !analysis.resized.has(node);
  return isFixed && isArrayLiteralExpression(node) ? arrayElements(node) : [];
}

function evaluateArrayElement(
  analysis: Analysis,
  array: ArrayNode,
  index: number,
): Constant | undefined {
  const element = fixedElements(analysis, array)[index];
  return element && evaluate(analysis, element);
}

function evaluateIndexedMember(
  analysis: Analysis,
  owner: Ref,
  receiver: Node,
  index: Constant | undefined,
): Constant | undefined {
  if (owner.kind === "array" && typeof index === "number") {
    return evaluateArrayElement(analysis, owner.node, index);
  }
  if (owner.kind === "enum") {
    return typeof index === "string" ? evaluateMember(analysis, owner, index) : undefined;
  }
  const key = constantKey(index);
  return key === undefined
    ? undefined
    : (evaluateArrayProperty(analysis, owner, receiver, key) ??
        evaluateMember(analysis, owner, key));
}

/** An element of an immutable table, or a constant-keyed enum/record/global member. */
function evaluateAccess(analysis: Analysis, node: ElementAccessExpression): Constant | undefined {
  if (isOptionalChain(node)) {
    return undefined;
  }
  const owner = constantSource(analysis, node.expression);
  return owner === undefined
    ? undefined
    : evaluateIndexedMember(
        analysis,
        owner,
        node.expression,
        evaluate(analysis, node.argumentExpression),
      );
}

const EVALUATORS: NodeHandlers<Analysis, Constant | undefined> = {
  [SyntaxKind.NumericLiteral]: handle(isNumericLiteral, (_, { text }) =>
    Number(text.replaceAll("_", "")),
  ),
  [SyntaxKind.StringLiteral]: handle(isStringLiteral, (_, { text }) => text),
  [SyntaxKind.NoSubstitutionTemplateLiteral]: handle(
    isNoSubstitutionTemplateLiteral,
    (_, { text }) => text,
  ),
  [SyntaxKind.TrueKeyword]: () => true,
  [SyntaxKind.FalseKeyword]: () => false,
  [SyntaxKind.Identifier]: handle(isIdentifier, evaluateIdentifier),
  [SyntaxKind.PropertyAccessExpression]: handle(isPropertyAccessExpression, evaluateProperty),
  [SyntaxKind.PrefixUnaryExpression]: handle(isPrefixUnaryExpression, evaluatePrefix),
  [SyntaxKind.BinaryExpression]: handle(isBinaryExpression, evaluateBinary),
  [SyntaxKind.ConditionalExpression]: handle(isConditionalExpression, evaluateConditional),
  [SyntaxKind.TemplateExpression]: handle(isTemplateExpression, evaluateTemplate),
  [SyntaxKind.CallExpression]: handle(isCallExpression, evaluateCall),
  [SyntaxKind.ElementAccessExpression]: handle(isElementAccessExpression, evaluateAccess),
};

/** Whether the declaration has to store a pointer. */
function definesPointer(analysis: Analysis, node: VariableDeclaration): boolean {
  const names = [node, ...descendants(node.name).filter(isBindingElement)];
  return names.some((name) => declarationRef(analysis, name)?.kind === "arrayPointer");
}

/** Whether the only thing that a declaration does is to name something that exists without it. */
function isPlainAlias(analysis: Analysis, node: VariableDeclaration): boolean {
  const kind = declarationRef(analysis, node)?.kind;
  const { initializer } = node;
  if (definesPointer(analysis, node)) {
    return false;
  }
  const canHaveEffects = kind === "array" || kind === "arrayParam" || kind === "record";
  return canHaveEffects && initializer !== undefined
    ? isPure(analysis, initializer)
    : kind !== undefined;
}

/** Whether a variable only names a compile-time value, so it needs no storage. */
export function isStaticVariable(analysis: Analysis, node: VariableDeclaration): boolean {
  const { name, initializer } = node;
  const isConstant =
    isConst(node) &&
    isIdentifier(name) &&
    initializer !== undefined &&
    evaluate(analysis, initializer) !== undefined;
  return isConstant || isPlainAlias(analysis, node);
}

/** The compile-time value of an expression, or `undefined` when it needs the device. */
export function evaluate(analysis: Analysis, node: Node): Constant | undefined {
  const target = unwrap(node);
  return EVALUATORS[target.kind]?.(analysis, target);
}
