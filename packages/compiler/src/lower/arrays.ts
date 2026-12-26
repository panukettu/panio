import {
  type ElementAccessExpression,
  type Node,
  SyntaxKind,
  type VariableDeclaration,
  isArrayLiteralExpression,
  isBinaryExpression,
  isObjectLiteralExpression,
  isOmittedExpression,
  isPropertyAssignment,
  isSpreadElement,
} from "typescript/ast";

import { arrayStorage, isConstantArray, runsOnce } from "../analysis/arrays.ts";
import { MAX_ELEMENTS, arrayLength, evaluate } from "../analysis/constants.ts";
import {
  arrayOwner,
  entryOf,
  isImmutable,
  propertyKey,
  resolveRef,
  sequenceOf,
} from "../analysis/refs.ts";
import { arrayElements, enclosingFunction, isConst, unwrap } from "../ast.ts";
import {
  I64,
  U16,
  U32,
  abiOf,
  cIdentifier,
  declare,
  intOf,
  isScalar,
  layoutOf,
  spell,
} from "../ctypes.ts";
import type {
  ArrayInstance,
  ArrayNode,
  ArrayStorage,
  CType,
  DiagnosticCode,
  Expr,
  FunctionScope,
  OptionalExpr,
  PendingValue,
  ScalarType,
} from "../types.ts";
import { combineNumbers, lowerAs, lowerExpression } from "./expressions.ts";
import { commonNumber, isWide, variableNumber } from "./numbers.ts";
import { checkOperandOrder } from "./order.ts";
import {
  INVALID,
  cast,
  coerce,
  constantExpr,
  fail,
  group,
  localName,
  uniqueName,
  use,
} from "./values.ts";

/** A checked position in an array. */
interface Slot {
  readonly array: ArrayInstance;
  readonly index: string;
  /** C condition for an index inside the array; absent for constant indices. */
  readonly isInside?: string;
}

type PrepareIndex = (assignment: string, index: string) => string;
type ArrayDraft = Pick<ArrayInstance, "element" | "length" | "storage">;

const STABLE_INDEX = /^(?:f->)?v_\w+$/u;

/* ---- Element types ---- */

/** Plain numbers take the size that fits every constant, like a plain `number` variable. */
function commonSize(scope: FunctionScope, elements: readonly Node[]): ScalarType {
  const constants = elements
    .map((element) => evaluate(scope.codegen.analysis, element))
    .filter((value) => value !== undefined);
  return variableNumber(constants.map((value) => constantExpr(scope, value)));
}

function elementType(scope: FunctionScope, node: ArrayNode): CType | undefined {
  const { analysis, arrays } = scope.codegen;
  const element = arrays.get(node)?.element ?? sequenceOf(analysis.project, node)?.element;
  return element?.kind === "number" ? commonSize(scope, arrayElements(node)) : element;
}

/* ---- Values that exist before the program starts ---- */

/** `PSTR` only works inside functions, so static data points to texts with a name of their own. */
function namedText({ texts }: FunctionScope["codegen"], literal: string): string {
  const name = texts.get(literal) ?? `text_${texts.size}`;
  texts.set(literal, name);
  return name;
}

function staticRecord(scope: FunctionScope, node: Node, type: CType): string | undefined {
  const ref = resolveRef(scope.codegen.analysis, node);
  const record = ref?.kind === "record" ? ref.node : unwrap(node);
  if (type.kind !== "struct" || !isObjectLiteralExpression(record)) {
    return undefined;
  }
  const entries = record.properties.map(entryOf).filter((entry) => entry !== undefined);
  const values = new Map(
    entries.map(({ name, value }) => [cIdentifier(propertyKey(name) ?? ""), value]),
  );
  const fields = type.fields.map(({ name, type: field }) => {
    const value = values.get(name);
    return `.${name} = ${value ? staticValue(scope, value, field) : "0"}`;
  });
  return `{${fields.join(", ")}}`;
}

function staticValue(scope: FunctionScope, node: Node, type: CType): string {
  const value = evaluate(scope.codegen.analysis, node);
  if (value === undefined) {
    return staticRecord(scope, node, type) ?? fail(scope, node, "not a constant").code;
  }
  return typeof value === "string" && isScalar(type, "string")
    ? namedText(scope.codegen, value)
    : coerce(scope, node, constantExpr(scope, value), type);
}

function staticInitializer(
  scope: FunctionScope,
  node: ArrayNode,
  { element, length }: Pick<ArrayInstance, "element" | "length">,
): string {
  const values = arrayElements(node).map((value) => staticValue(scope, value, element));
  if (values.length === 0) {
    return "{0}";
  }
  return isArrayLiteralExpression(node)
    ? `{${values.join(", ")}}`
    : `{[0 ... ${Math.max(length, 1) - 1}] = ${values[0] ?? "0"}}`;
}

/* ---- Instances ---- */

interface Problem {
  readonly node: Node;
  readonly code: DiagnosticCode;
  readonly message: string;
}

/** Why the elements an array starts with cannot be compiled. */
function problemWith(scope: FunctionScope, node: ArrayNode): Problem | undefined {
  const gap = arrayElements(node).find(
    (element) => isSpreadElement(element) || isOmittedExpression(element),
  );
  if (gap !== undefined) {
    const message = "list every element; spread in arrays is not supported yet";
    return { node: gap, code: "UNSUPPORTED", message };
  }
  if (arrayLength(scope.codegen.analysis, node) === undefined) {
    const message = `the length must be a constant integer in 0..${MAX_ELEMENTS}`;
    return { node, code: "NOT_CONSTANT", message };
  }
  const message = "an array inside an object must start with compile-time constants";
  return hasNoCreator(scope, node) ? { node, code: "NOT_CONSTANT", message } : undefined;
}

/** C has no empty arrays, so those keep one unused slot. */
export function arrayType({ element, length }: Omit<ArrayDraft, "storage">): CType {
  return { kind: "array", element, length: Math.max(1, length) };
}

/** Whether the array is complete before any code runs. */
function isReady({ codegen }: FunctionScope, node: ArrayNode, storage: ArrayStorage): boolean {
  return storage === "flash" || (runsOnce(node) && isConstantArray(codegen.analysis, node));
}

/** Arrays inside constant objects have no statement of their own that could fill them. */
function hasNoCreator({ codegen }: FunctionScope, node: ArrayNode): boolean {
  const owner = arrayOwner(node);
  return (
    owner !== undefined && isPropertyAssignment(owner) && !isConstantArray(codegen.analysis, node)
  );
}

function arrayPlace(scope: FunctionScope, name: string, array: ArrayDraft): string {
  if (array.storage !== "frame") {
    return uniqueName(scope.codegen, "arr", name);
  }
  const field = localName(scope, name);
  scope.frameFields.push({ name: field, type: arrayType(array) });
  return `f->${field}`;
}

function createArray(scope: FunctionScope, node: ArrayNode, element: CType): ArrayInstance {
  const { analysis } = scope.codegen;
  const name = arrayOwner(node)?.name.getText() ?? "array";
  const storage = arrayStorage(analysis, node);
  const draft = { name, storage, element, length: arrayLength(analysis, node) ?? 0 };
  const array = { ...draft, code: arrayPlace(scope, name, draft) };
  return isReady(scope, node, storage)
    ? { ...array, initializer: staticInitializer(scope, node, draft) }
    : array;
}

function defineArray(
  scope: FunctionScope,
  node: ArrayNode,
  size?: ScalarType,
): ArrayInstance | undefined {
  const problem = problemWith(scope, node);
  if (problem !== undefined) {
    const { reporter } = scope.codegen.analysis;
    reporter.error(problem.node, problem.code, problem.message);
    return undefined;
  }
  const element = size ?? elementType(scope, node);
  if (element === undefined) {
    fail(scope, node, "the elements need one type of a known size, e.g. `const xs: u8[] = ...`");
    return undefined;
  }
  const array = createArray(scope, node, element);
  scope.codegen.arrays.set(node, array);
  return array;
}

/** The storage of an array, created on first use; `undefined` after reporting why there is none. */
export function arrayOf(
  scope: FunctionScope,
  node: ArrayNode,
  user: Node = node,
): ArrayInstance | undefined {
  const { arrays, analysis } = scope.codegen;
  const home = enclosingFunction(node);
  const isLocal = home !== undefined && arrayStorage(analysis, node) !== "flash";
  if (isLocal && home !== scope.unit?.node) {
    fail(scope, user, "this array belongs to another function");
    return undefined;
  }
  return arrays.get(node) ?? defineArray(scope, node);
}

/* ---- Creation at run time ---- */

function fillArray(
  scope: FunctionScope,
  { code, element, length }: ArrayInstance,
  value: string,
): void {
  const filler = localName(scope, "filler");
  const index = localName(scope, "index");
  scope.lines.push(
    "{",
    `${declare(element, filler)} = ${value};`,
    `for (uint16_t ${index} = 0; ${index} < ${length}; ${index}++) ${code}[${index}] = ${filler};`,
    "}",
  );
}

/** Plain numbers that only exist at run time; together they determine the size of the elements. */
function isUnsized(scope: FunctionScope, node: ArrayNode): boolean {
  const { analysis, arrays } = scope.codegen;
  const isPlain = sequenceOf(analysis.project, node)?.element.kind === "number";
  const isLate = isPlain && !arrays.has(node) && !isConstantArray(analysis, node);
  return isLate && problemWith(scope, node) === undefined;
}

function fillWithNumber(scope: FunctionScope, node: ArrayNode): ArrayInstance | undefined {
  const [element = node] = arrayElements(node);
  const value = lowerExpression(scope, element);
  const array = defineArray(scope, node, variableNumber([value]));
  if (array !== undefined) {
    fillArray(scope, array, coerce(scope, element, value, array.element));
  }
  return array;
}

function listNumbers(scope: FunctionScope, node: ArrayNode): ArrayInstance | undefined {
  const pending = arrayElements(node).map((element): PendingValue => {
    const value = lowerExpression(scope, element);
    return { node: element, value, line: scope.lines.push("") - 1 };
  });
  const array = defineArray(scope, node, variableNumber(pending.map(({ value }) => value)));
  if (array === undefined) {
    return undefined;
  }
  for (const [index, { node: element, value, line }] of pending.entries()) {
    const code = coerce(scope, element, value, array.element);
    scope.lines[line] = `${array.code}[${index}] = ${code};`;
  }
  return array;
}

function listElements(scope: FunctionScope, node: ArrayNode, array: ArrayInstance): void {
  for (const [index, element] of arrayElements(node).entries()) {
    scope.lines.push(`${array.code}[${index}] = ${lowerAs(scope, element, array.element)};`);
  }
}

function repeatElement(scope: FunctionScope, node: ArrayNode, array: ArrayInstance): void {
  const [element = node] = arrayElements(node);
  const value = evaluate(scope.codegen.analysis, element);
  if (value === 0 || value === false) {
    scope.lines.push(`memset(${array.code}, 0, sizeof ${array.code});`);
  } else {
    fillArray(scope, array, lowerAs(scope, element, array.element));
  }
}

/** Emits the code that gives an array its first elements, unless they are there from the start. */
export function createElements(scope: FunctionScope, node: ArrayNode): ArrayInstance | undefined {
  const isList = isArrayLiteralExpression(node);
  if (isUnsized(scope, node)) {
    return isList ? listNumbers(scope, node) : fillWithNumber(scope, node);
  }
  const array = arrayOf(scope, node);
  if (array !== undefined && array.initializer === undefined) {
    const create = isList ? listElements : repeatElement;
    create(scope, node, array);
  }
  return array;
}

export function declareArray(
  scope: FunctionScope,
  declaration: VariableDeclaration,
  node: ArrayNode,
): void {
  if (isConst(declaration)) {
    createElements(scope, node);
  } else {
    fail(scope, declaration, "declare arrays with `const`; their elements can still change");
  }
}

/* ---- Elements ---- */

function constantSlot(scope: FunctionScope, node: Node, array: ArrayInstance, index: number): Slot {
  if (!Number.isInteger(index) || index < 0 || index >= array.length) {
    const message = `\`${array.name}\` has ${array.length} elements, so there is none at ${index}`;
    scope.codegen.analysis.reporter.error(node, "ARRAY_INDEX", message);
    return { array, index: "0" };
  }
  return { array, index: String(index) };
}

/** Negative indices become large ones, so that one comparison finds both. */
function unsignedType(type: CType): ScalarType {
  const name = intOf(type);
  return name === "u32" || name === "i32" ? U32 : U16;
}

const EXACT = new Set([SyntaxKind.PlusToken, SyntaxKind.MinusToken, SyntaxKind.AsteriskToken]);

/** Calculates with a `u32` in 64 bits: a sum that wrapped could name an existing element. */
function lowerIndex(scope: FunctionScope, node: Node): Expr {
  const target = unwrap(node);
  const isExact = isBinaryExpression(target) && EXACT.has(target.operatorToken.kind);
  if (!isExact || evaluate(scope.codegen.analysis, target) !== undefined) {
    return lowerExpression(scope, target);
  }
  checkOperandOrder(scope, target, [target.left, target.right]);
  const left = lowerIndex(scope, target.left);
  const right = lowerIndex(scope, target.right);
  const isUnsigned = commonNumber([left, right]).name === "u32";
  const operands = { left: isUnsigned ? { code: cast(left, I64), type: I64 } : left, right };
  return combineNumbers(scope, target, target.operatorToken.kind, operands);
}

function checkedIndex(scope: FunctionScope, node: Node): Expr {
  const index = lowerIndex(scope, node);
  if (isWide(index)) {
    return { code: `${use(scope.codegen, "panio_index_i64")}(${index.code})`, type: U16 };
  }
  if (index === INVALID || intOf(index.type) !== undefined) {
    return index;
  }
  const message = "an index must be an integer; use `Math.floor` or `| 0`";
  scope.codegen.analysis.reporter.error(node, "LOSSY_NUMBER", message);
  return INVALID;
}

function arrayAt(scope: FunctionScope, node: Node): ArrayInstance | undefined {
  const { analysis } = scope.codegen;
  const ref = resolveRef(analysis, node);
  const isNew = ref?.kind === "array" && ref.node === unwrap(node);
  if (isNew && arrayStorage(analysis, ref.node) !== "flash") {
    fail(scope, node, "store this array in a `const` before reading its elements");
    return undefined;
  }
  if (ref?.kind === "array") {
    return arrayOf(scope, ref.node, node);
  }
  fail(scope, node, "only elements of arrays can be read by index");
  return undefined;
}

/** An index that is only known at run time; `prepare` returns code that evaluates it once. */
function dynamicSlot(
  scope: FunctionScope,
  node: Node,
  array: ArrayInstance,
  prepare: PrepareIndex,
): Slot {
  const { code, type } = checkedIndex(scope, node);
  if (array.length === 0) {
    return { array, index: "0", isInside: "false" };
  }
  const unsigned = unsignedType(type);
  if (STABLE_INDEX.test(code)) {
    return { array, index: code, isInside: `(${spell(unsigned)})${code} < ${array.length}` };
  }
  const index = localName(scope, "at");
  scope.temporaries.push(`${declare(unsigned, index)};`);
  const value = prepare(`${index} = (${spell(unsigned)})${group(code)}`, index);
  return { array, index, isInside: `${value} < ${array.length}` };
}

function slotAt(
  scope: FunctionScope,
  { expression, argumentExpression }: ElementAccessExpression,
  prepare: PrepareIndex,
): Slot | undefined {
  const array = arrayAt(scope, expression);
  if (array === undefined) {
    return undefined;
  }
  const constant = evaluate(scope.codegen.analysis, argumentExpression);
  return typeof constant === "number"
    ? constantSlot(scope, argumentExpression, array, constant)
    : dynamicSlot(scope, argumentExpression, array, prepare);
}

/** On AVR, flash has its own address space and needs its own instructions. */
export function readElement(
  { codegen }: FunctionScope,
  { code, element, storage }: ArrayInstance,
  index: string,
): Expr {
  const place = `${code}[${index}]`;
  const { hal } = codegen.analysis.project.board;
  if (storage !== "flash" || hal !== "avr") {
    return { code: place, type: element };
  }
  if (element.kind === "scalar" && layoutOf(element, abiOf(hal)).size === 1) {
    return { code: `(${spell(element)})PANIO_READ_U8(&${place})`, type: element };
  }
  const reader = `panio_read_${spell(element).replaceAll(/\W+/gu, "_")}`;
  codegen.flashReads.set(reader, element);
  return { code: `${reader}(&${place})`, type: element };
}

/** `xs[i]` as a value that is missing outside the array. */
export function elementAt(
  scope: FunctionScope,
  node: ElementAccessExpression,
): OptionalExpr | undefined {
  const slot = slotAt(scope, node, (assignment) => `(${assignment})`);
  return (
    slot && {
      value: readElement(scope, slot.array, slot.index),
      ...(slot.isInside !== undefined && { isPresent: `(${slot.isInside})` }),
    }
  );
}

/** The type of the elements that `xs[i]` reads. */
export function accessedType(
  scope: FunctionScope,
  { expression }: ElementAccessExpression,
): CType | undefined {
  const ref = resolveRef(scope.codegen.analysis, expression);
  return ref?.kind === "array" ? elementType(scope, ref.node) : undefined;
}

/** `xs[i]` as the target of an assignment, whose index is evaluated first. */
export function elementTarget(
  scope: FunctionScope,
  node: ElementAccessExpression,
): Slot | undefined {
  const ref = resolveRef(scope.codegen.analysis, node.expression);
  if (ref?.kind === "array" && isImmutable(scope.codegen.analysis.project, ref.node)) {
    fail(scope, node, "this array is `readonly` or has no name, so its elements cannot change");
    return undefined;
  }
  return slotAt(scope, node, (assignment, index) => {
    scope.lines.push(`${assignment};`);
    return index;
  });
}
