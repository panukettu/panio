import {
  type Node,
  type VariableDeclaration,
  isArrayLiteralExpression,
  isObjectLiteralExpression,
  isOmittedExpression,
  isPropertyAssignment,
  isSpreadElement,
} from "typescript/ast";

import {
  arrayHome,
  arrayStorage,
  isConstantArray,
  isDefaultValue,
  runsOnce,
} from "../analysis/arrays.ts";
import { MAX_ELEMENTS, arrayLength, evaluate } from "../analysis/constants.ts";
import { arrayOwner, entryOf, propertyKey, resolveRef, sequenceOf } from "../analysis/refs.ts";
import { arrayElements, isConst, unwrap } from "../ast.ts";
import { cIdentifier, declare, headerOf, isScalar, pointerTo, spell } from "../ctypes.ts";
import type {
  ArrayInstance,
  ArrayNode,
  ArrayStorage,
  CType,
  Codegen,
  DiagnosticCode,
  FunctionScope,
  StateArray,
} from "../types.ts";
import { lowerAs } from "./expressions.ts";
import { findUnit, saveUnit } from "./per-unit.ts";
import { inferredType } from "./sizes.ts";
import { coerce, constantExpr, fail, localName, uniqueName } from "./values.ts";

type ArrayDraft = Pick<ArrayInstance, "element" | "length" | "capacity" | "isGrowable" | "storage">;

/* ---- Places ---- */

/** The state field that an array is the value of. */
function stateArray({ model }: Codegen, node: ArrayNode): StateArray | undefined {
  const fields = [...model.state.values()].filter((field) => field.kind === "array");
  return fields.find(({ array }) => array === node);
}

function storageOf({ codegen, unit }: FunctionScope, node: ArrayNode): ArrayStorage {
  if (stateArray(codegen, node) !== undefined) {
    return "state";
  }
  const storage = arrayStorage(codegen.analysis, node);
  const isInFrame = storage === "static" && isDefaultValue(node) && unit?.suspends === true;
  return isInFrame ? "frame" : storage;
}

/** Local arrays exist once per copy of their function, and default values once per caller. */
function instanceKey(scope: FunctionScope, node: ArrayNode): string {
  const storage = storageOf(scope, node);
  if (storage === "flash" || storage === "state" || scope.unit === undefined) {
    return "";
  }
  if (isDefaultValue(node)) {
    return scope.unit.cName;
  }
  return arrayHome(scope.codegen.analysis, node) === undefined ? "" : scope.unit.key;
}

/** Plain numbers take the size of all values that the array ever gets. */
export function elementType(scope: FunctionScope, node: ArrayNode): CType | undefined {
  const { codegen } = scope;
  const element = sequenceOf(codegen.analysis, node)?.element;
  return element?.kind === "number"
    ? inferredType(codegen, node, instanceKey(scope, node))
    : element;
}

/* ---- Values that exist before the program starts ---- */

/** `PSTR` only works inside functions, so static data points to texts with a name of their own. */
export function namedText({ texts }: Codegen, literal: string): string {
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

/** What leaves elements out, or an unknown number of them in. */
function gapIn(node: ArrayNode): Problem | undefined {
  const elements = arrayElements(node);
  if (!isArrayLiteralExpression(node)) {
    const [, start] = elements;
    const message = "`fill` has to set every element here; leave out its start and end";
    return start && { node: start, code: "UNSUPPORTED", message };
  }
  const gap = elements.find((element) => isSpreadElement(element) || isOmittedExpression(element));
  const message = "list every element; spread in arrays is not supported yet";
  return gap && { node: gap, code: "UNSUPPORTED", message };
}

/** Why the elements an array starts with cannot be compiled. */
function problemWith(scope: FunctionScope, node: ArrayNode): Problem | undefined {
  const gap = gapIn(node);
  if (gap !== undefined) {
    return gap;
  }
  if (arrayElements(node).length > MAX_ELEMENTS) {
    const message = `an array can have at most ${MAX_ELEMENTS} elements`;
    return { node, code: "LIMIT_EXCEEDED", message };
  }
  if (arrayLength(scope.codegen.analysis, node) === undefined) {
    const message = `the length must be a constant integer in 0..${MAX_ELEMENTS}`;
    return { node, code: "NOT_CONSTANT", message };
  }
  const message = "an array inside an object must start with compile-time constants";
  return hasNoCreator(scope, node) ? { node, code: "NOT_CONSTANT", message } : undefined;
}

/** C has no empty arrays, so those keep one unused slot. */
export function arrayType({
  element,
  capacity,
}: Pick<ArrayInstance, "element" | "capacity">): CType {
  return { kind: "array", element, length: Math.max(1, capacity) };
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

function nameOf(node: ArrayNode): string {
  return arrayOwner(node)?.name.getText() ?? "array";
}

function frameField(scope: FunctionScope, name: string, type: CType): string {
  const field = localName(scope, name);
  scope.frameFields.push({ name: field, type });
  return `f->${field}`;
}

function arrayPlace(scope: FunctionScope, node: ArrayNode, draft: ArrayDraft): string {
  const field = stateArray(scope.codegen, node);
  if (field !== undefined) {
    return draft.isGrowable
      ? uniqueName(scope.codegen, "arr_state", field.name)
      : `g_state.${field.cName}`;
  }
  return draft.storage === "frame"
    ? frameField(scope, nameOf(node), arrayType(draft))
    : uniqueName(scope.codegen, "arr", nameOf(node));
}

/** Only arrays that grow or are passed to functions need a header. */
function headerPlace(
  scope: FunctionScope,
  node: ArrayNode,
  { storage, element, isGrowable }: ArrayDraft,
): string | undefined {
  const field = isGrowable ? stateArray(scope.codegen, node) : undefined;
  if (field !== undefined) {
    return `g_state.${field.cName}`;
  }
  if (!isGrowable && !scope.codegen.ownership.passedArrays.has(node)) {
    return undefined;
  }
  return storage === "frame"
    ? frameField(scope, `${nameOf(node)}_header`, headerOf(element))
    : uniqueName(scope.codegen, storage === "state" ? "hdr_state" : "hdr", nameOf(node));
}

function createArray(scope: FunctionScope, node: ArrayNode, element: CType): ArrayInstance {
  const { codegen } = scope;
  const storage = storageOf(scope, node);
  const length = arrayLength(codegen.analysis, node) ?? 0;
  const capacity = Math.max(length, codegen.capacities.get(node) ?? 0);
  const isGrowable = codegen.analysis.resized.has(node);
  const draft = { storage, element, length, capacity, isGrowable };
  const header = headerPlace(scope, node, draft);
  const watchBit = codegen.watched.get(stateArray(codegen, node)?.name ?? "");
  return {
    ...draft,
    name: nameOf(node),
    code: arrayPlace(scope, node, draft),
    ...(header !== undefined && { header }),
    ...(watchBit !== undefined && { watchBit }),
    ...(isReady(scope, node, storage) && { initializer: staticInitializer(scope, node, draft) }),
  };
}

function defineArray(scope: FunctionScope, node: ArrayNode): ArrayInstance | undefined {
  const problem = problemWith(scope, node);
  if (problem !== undefined) {
    const { reporter } = scope.codegen.analysis;
    reporter.error(problem.node, problem.code, problem.message);
    return undefined;
  }
  const element = elementType(scope, node);
  if (element === undefined) {
    fail(scope, node, "the elements need one type of a known size, e.g. `const xs: u8[] = ...`");
    return undefined;
  }
  const { arrays } = scope.codegen;
  return saveUnit(arrays, node, instanceKey(scope, node), createArray(scope, node, element));
}

/** The storage of an array, created on first use; `undefined` after reporting why there is none. */
export function arrayOf(
  scope: FunctionScope,
  node: ArrayNode,
  user: Node = node,
): ArrayInstance | undefined {
  const { arrays, analysis } = scope.codegen;
  const home = arrayHome(analysis, node);
  const isLocal = home !== undefined && arrayStorage(analysis, node) !== "flash";
  if (isLocal && home !== scope.unit?.node) {
    fail(scope, user, "this array belongs to another function");
    return undefined;
  }
  return findUnit(arrays, node, instanceKey(scope, node)) ?? defineArray(scope, node);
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
  const array = arrayOf(scope, node);
  if (array === undefined || array.initializer !== undefined) {
    return array;
  }
  const create = isArrayLiteralExpression(node) ? listElements : repeatElement;
  create(scope, node, array);
  resetHeader(scope, array);
  return array;
}

/** Frames are used again without being cleared, and an array starts over at its declaration. */
function resetHeader({ lines }: FunctionScope, array: ArrayInstance): void {
  const { storage, header, element, length, isGrowable } = array;
  if (header !== undefined && storage === "frame") {
    lines.push(`${header} = (${headerOf(element).name})${headerInitializer(array)};`);
  } else if (isGrowable) {
    lines.push(`${header}.length = ${length};`);
  }
}

/** Only elements that nothing writes to are in flash, but the header has one type for both. */
export function headerInitializer(array: ArrayInstance): string {
  const { code, element, length, capacity, storage, watchBit = "PANIO_ARR_UNWATCHED" } = array;
  const isInFlash = storage === "flash";
  const data = isInFlash ? `(${spell(pointerTo(element))})${code}` : code;
  return `{${data}, ${length}, ${capacity}, ${isInFlash ? "PANIO_ARR_FLASH" : "0"}, ${watchBit}}`;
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
