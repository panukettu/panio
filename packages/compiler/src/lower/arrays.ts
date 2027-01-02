import {
  type Node,
  type ObjectLiteralExpression,
  SyntaxKind,
  isArrayLiteralExpression,
  isIdentifier,
  isNewExpression,
  isObjectLiteralExpression,
  isOmittedExpression,
  isPropertyAssignment,
  isVariableDeclaration,
} from "tsrs/ast";

import {
  arrayHome,
  arraySource,
  arrayStorage,
  isConstantArray,
  isDefaultValue,
  runsOnce,
} from "../analysis/arrays.ts";
import { MAX_ELEMENTS, arrayLength, evaluate } from "../analysis/constants.ts";
import { isGroupEntry } from "../analysis/held.ts";
import { isWrittenAsJson } from "../analysis/json.ts";
import {
  arrayName,
  arrayOwner,
  declarationRef,
  dynamicField,
  entryOf,
  hasGuessedElements,
  isImmutable,
  propertyKey,
  replacedArray,
  resolveRef,
  sequenceOf,
} from "../analysis/refs.ts";
import { isElided } from "../analysis/results.ts";
import { nextMethod, reusedArray } from "../analysis/reuse.ts";
import { arrayElements, isArrayNode, isListed, outermost, unwrap } from "../ast.ts";
import {
  cIdentifier,
  declare,
  headerOf,
  isFlagged,
  isOptional,
  isSlice,
  keyOf,
  optionalPlace,
  pointerTo,
  spell,
  typeName,
  valueType,
  isString,
} from "../ctypes.ts";
import { projectLabel } from "../labels.ts";
import type {
  Analysis,
  ArrayInstance,
  ArrayNode,
  ArrayParam,
  ArrayStorage,
  ArrayView,
  CType,
  Codegen,
  DiagnosticCode,
  Field,
  FunctionScope,
  Registration,
  StateArray,
  StructType,
  Constant,
  UnionShape,
  Variant,
} from "../types.ts";
import { lengthOf, placeAt, rewind } from "./elements.ts";
import { lowerAs } from "./expressions.ts";
import { appendItem, reserve, visitItem } from "./items.ts";
import { putValue, sharedValue } from "./managed.ts";
import { findUnit, saveUnit } from "./per-unit.ts";
import {
  type Pointer,
  defineGlobal,
  defineSlot,
  fieldPointer,
  findSlot,
  renewCall,
  sharedElement,
  stemOf,
} from "./pointers.ts";
import { isAbsentFieldValue } from "./records.ts";
import { sizedElement } from "./sizes.ts";
import { fieldList, hasKeysOf } from "./unions.ts";
import { INVALID, coerce, constantExpr, fail, localName, uniqueName, use } from "./values.ts";

const UNKNOWN_ELEMENTS = "the elements need one type of a known size, e.g. `const xs: u8[] = ...`";

/** Where an array can get a name, or cannot any more. */
const NAMES = new Set([
  SyntaxKind.VariableDeclaration,
  SyntaxKind.PropertyAssignment,
  SyntaxKind.Block,
  SyntaxKind.ExpressionStatement,
  SyntaxKind.ReturnStatement,
  SyntaxKind.SourceFile,
]);

type ArrayDraft = Pick<ArrayInstance, "element" | "length" | "capacity" | "isGrowable" | "storage">;

/* ---- Places ---- */

/** The state field that an array is the value of. */
function stateArray({ model }: Codegen, node: ArrayNode): StateArray | undefined {
  const fields = [...model.state.values()].filter((field) => field.kind === "array");
  return fields.find(({ array }) => array === node);
}

/** The state field that has room for the array; one that keeps a pointer has none. */
function stateSlot(codegen: Codegen, node: ArrayNode): StateArray | undefined {
  return dynamicField(codegen.analysis, node) === undefined ? stateArray(codegen, node) : undefined;
}

function storageOf({ codegen, unit }: FunctionScope, node: ArrayNode): ArrayStorage {
  if (stateSlot(codegen, node) !== undefined) {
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

/** The type that the elements have by themselves, wherever the array goes. */
function ownElement(scope: FunctionScope, node: ArrayNode): CType | undefined {
  const { codegen } = scope;
  const { analysis } = codegen;
  const { element } = sequenceOf(analysis, node) ?? {};
  const isGuessed = hasGuessedElements(analysis, node);
  const shared = sharedElement(codegen, node, isGuessed || element?.kind === "number");
  const key = instanceKey(scope, node);
  return shared ?? (element && sizedElement(codegen, { node, key, element, isGuessed }));
}

export function elementType(scope: FunctionScope, node: ArrayNode): CType | undefined {
  if (isElided(scope.codegen.analysis, node)) {
    return scope.unit?.out?.array.element;
  }
  const expected = scope.expected.get(node);
  const isFixed = expected?.kind === "scalar" && expected.log === undefined;
  return isFixed ? expected : (ownElement(scope, node) ?? expected);
}

/* ---- Values that exist before the program starts ---- */

/** `PSTR` only works inside functions, so static data points to texts with a name of their own. */
export function namedText(codegen: Codegen, literal: string, node: Node): string {
  const { texts, labels } = codegen;
  const name = texts.get(literal) ?? `text_${texts.size}`;
  texts.set(literal, name);
  if (!labels.has(name)) {
    labels.set(name, projectLabel(codegen, node, "string literal"));
  }
  return name;
}

function staticVariant(
  { codegen }: FunctionScope,
  { tag, variants }: UnionShape,
  values: ReadonlyMap<string, Node>,
): Variant | undefined {
  if (tag !== undefined) {
    const entry = [...values].find(([key]) => cIdentifier(key) === tag);
    const constant = entry && evaluate(codegen.analysis, entry[1]);
    return variants.find(({ tags }) => tags.some((item) => item === constant));
  }
  const keys = new Set(values.keys());
  const matches = variants.filter(({ record }) => hasKeysOf(record, keys));
  return matches.length === 1 ? matches[0] : undefined;
}

function staticEntries(
  analysis: Analysis,
  record: ObjectLiteralExpression,
): ReadonlyMap<string, Node> {
  const entries = record.properties.map(entryOf).filter((entry) => entry !== undefined);
  return new Map(entries.map(({ name, value }) => [propertyKey(name, analysis) ?? "", value]));
}

function checkStaticExtra(
  scope: FunctionScope,
  fields: readonly Field[],
  values: ReadonlyMap<string, Node>,
): boolean {
  const keys = new Set(fields.map(keyOf));
  const extra = [...values].filter(
    ([key, value]) => !keys.has(key) && isAbsentFieldValue(scope, value),
  );
  for (const [key, value] of extra) {
    fail(scope, value, `\`${key}\` is not a field of this struct`);
  }
  return extra.length > 0;
}

function staticFieldCodes(
  scope: FunctionScope,
  fields: readonly Field[],
  values: ReadonlyMap<string, Node>,
): Map<string, string> {
  return new Map(
    fields.flatMap((field) => {
      const value = values.get(keyOf(field));
      const missing = isOptional(field.type) ? [[field.name, "{0}"] as const] : [];
      return value ? [[field.name, staticValue(scope, value, field.type)] as const] : missing;
    }),
  );
}

function missingStaticVariant(scope: FunctionScope, node: Node, { tag }: UnionShape): string {
  const message =
    tag === undefined
      ? "this object literal does not match any variant of the union"
      : `write \`${tag}\` as a literal`;
  return fail(scope, node, message).code;
}

function staticRecordLiteral(
  scope: FunctionScope,
  record: ObjectLiteralExpression,
  type: StructType,
): string {
  const values = staticEntries(scope.codegen.analysis, record);
  const variant = type.union && staticVariant(scope, type.union, values);
  if (type.union !== undefined && variant === undefined) {
    return missingStaticVariant(scope, record, type.union);
  }
  const { fields } = variant?.record ?? type;
  if (checkStaticExtra(scope, fields, values)) {
    return INVALID.code;
  }
  const codes = staticFieldCodes(scope, fields, values);
  return `{${fieldList(scope.codegen, type, codes, variant)}}`;
}

function staticRecord(scope: FunctionScope, node: Node, type: CType): string | undefined {
  const ref = resolveRef(scope.codegen.analysis, node);
  const record = ref?.kind === "record" ? ref.node : unwrap(node);
  if (type.kind !== "struct" || !isObjectLiteralExpression(record)) {
    return undefined;
  }
  return staticRecordLiteral(scope, record, type);
}

/** A constant for a place that has its value from the start. */
export function staticConstant(
  scope: FunctionScope,
  node: Node,
  value: Constant,
  type: CType,
): string {
  if (typeof value !== "string" || !isString(type)) {
    return coerce(scope, node, constantExpr(scope, value), type);
  }
  const name = namedText(scope.codegen, value, node);
  if (isSlice(type)) {
    return `{${name}, ${new TextEncoder().encode(value).length}}`;
  }
  return isFlagged(type) ? `{${name}, ${value.length}, 0}` : name;
}

function staticValue(scope: FunctionScope, node: Node, type: CType): string {
  if (isOptional(type)) {
    return `{.some = true, .value = ${staticValue(scope, node, optionalPlace(type))}}`;
  }
  const value = evaluate(scope.codegen.analysis, node);
  return value === undefined
    ? (staticRecord(scope, node, type) ?? fail(scope, node, "not a constant").code)
    : staticConstant(scope, node, value, type);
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

/** What leaves elements out. */
function gapIn(node: ArrayNode): Problem | undefined {
  if (!isArrayNode(node)) {
    return undefined;
  }
  const elements = arrayElements(node);
  if (!isArrayLiteralExpression(node)) {
    const [, start] = elements;
    const message = "`fill` has to set every element here; leave out its start and end";
    return start && { node: start, code: "UNSUPPORTED", message };
  }
  const gap = elements.find(isOmittedExpression);
  return gap && { node: gap, code: "UNSUPPORTED", message: "list every element" };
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
  if (isListed(node) && arrayLength(scope.codegen.analysis, node) === undefined) {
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
    owner !== undefined &&
    isPropertyAssignment(owner) &&
    isGroupEntry(codegen.analysis, owner) &&
    !isWrittenAsJson(codegen.analysis, node) &&
    !isConstantArray(codegen.analysis, node)
  );
}

/** An array that replaces the one of a state field is built next to it. */
function nameOf({ codegen: { analysis } }: FunctionScope, node: ArrayNode): string {
  const replaced = replacedArray(analysis, outermost(node).parent);
  return replaced !== undefined && isArrayNode(node)
    ? `new ${arrayName(analysis, replaced)}`
    : arrayName(analysis, node);
}

function frameField(scope: FunctionScope, name: string, type: CType): string {
  const field = localName(scope, name);
  scope.frameFields.push({ name: field, type });
  return `f->${field}`;
}

function arrayPlace(scope: FunctionScope, node: ArrayNode, draft: ArrayDraft): string {
  const field = stateSlot(scope.codegen, node);
  if (field !== undefined) {
    return draft.isGrowable
      ? uniqueName(scope.codegen, "arr_state", field.cName)
      : `g_state.${field.cName}`;
  }
  const stem = stemOf(nameOf(scope, node));
  return draft.storage === "frame"
    ? frameField(scope, stem, arrayType(draft))
    : uniqueName(scope.codegen, "arr", stem);
}

/** Whether functions or pointers can get the array. */
function isPassed({ analysis, ownership }: Codegen, node: ArrayNode): boolean {
  return ownership.passedArrays.has(node) || analysis.heap?.shared.has(node) === true;
}

/** Only arrays that grow, or that pointers can lead to, need a header. */
function headerPlace(
  scope: FunctionScope,
  node: ArrayNode,
  { storage, element, isGrowable }: ArrayDraft,
): string | undefined {
  const field = isGrowable ? stateSlot(scope.codegen, node) : undefined;
  if (field !== undefined) {
    return `g_state.${field.cName}`;
  }
  if (!isGrowable && !isPassed(scope.codegen, node)) {
    return undefined;
  }
  const stem = stemOf(nameOf(scope, node));
  return storage === "frame"
    ? frameField(scope, `${stem}_header`, headerOf(element))
    : uniqueName(scope.codegen, storage === "state" ? "hdr_state" : "hdr", stem);
}

/** A ring also knows which slot has its first element. */
function headPlace(
  scope: FunctionScope,
  node: ArrayNode,
  { storage }: ArrayDraft,
): string | undefined {
  const { codegen } = scope;
  if (!codegen.rings.has(node) || storage === "frame") {
    return undefined;
  }
  use(codegen, "panio_ring_at");
  const stem = stemOf(nameOf(scope, node));
  return uniqueName(codegen, storage === "state" ? "head_state" : "head", stem);
}

function hasElementType(scope: FunctionScope, node: ArrayNode, element: CType): boolean {
  const other = elementType(scope, node);
  return other !== undefined && typeName(other) === typeName(element);
}

/** The most elements that the array has, also before a method makes it of another one in its room. */
function capacityFor(scope: FunctionScope, node: ArrayNode, element: CType): number {
  const { analysis, capacities } = scope.codegen;
  const reused = reusedArray(analysis, node);
  return Math.max(
    arrayLength(analysis, node) ?? 0,
    capacities.get(node) ?? 0,
    reused && hasElementType(scope, reused, element) ? capacityFor(scope, reused, element) : 0,
  );
}

/** Where an array is if it shares its room with others. */
function pooledPlace({ pools }: Codegen, place: string): Pick<ArrayInstance, "code" | "pool"> {
  const pool = pools.get(place);
  return pool === undefined ? { code: place } : { code: `${pool}.${place}`, pool };
}

function createArray(scope: FunctionScope, node: ArrayNode, element: CType): ArrayInstance {
  const { codegen } = scope;
  const storage = storageOf(scope, node);
  const length = arrayLength(codegen.analysis, node) ?? 0;
  const capacity = capacityFor(scope, node, element);
  const isGrowable = codegen.analysis.resized.has(node);
  const draft = { storage, element, length, capacity, isGrowable };
  const header = headerPlace(scope, node, draft);
  const head = headPlace(scope, node, draft);
  const watchBit = codegen.watched.get(stateArray(codegen, node)?.name ?? "");
  return {
    ...draft,
    ...pooledPlace(codegen, arrayPlace(scope, node, draft)),
    name: nameOf(scope, node),
    ...(header !== undefined && { header }),
    ...(head !== undefined && { head }),
    ...(watchBit !== undefined && { watchBit }),
    ...(isReady(scope, node, storage) && { initializer: staticInitializer(scope, node, draft) }),
  };
}

/** Whether the elements cannot be compiled, which is reported. */
function isBroken(scope: FunctionScope, node: ArrayNode): boolean {
  const problem = problemWith(scope, node);
  if (problem !== undefined) {
    const { reporter } = scope.codegen.analysis;
    reporter.error(problem.node, problem.code, problem.message);
  }
  return problem !== undefined;
}

function defineArray(scope: FunctionScope, node: ArrayNode): ArrayInstance | undefined {
  if (isBroken(scope, node)) {
    return undefined;
  }
  const element = elementType(scope, node);
  if (element === undefined) {
    fail(scope, node, UNKNOWN_ELEMENTS);
    return undefined;
  }
  const { arrays } = scope.codegen;
  return saveUnit(arrays, node, instanceKey(scope, node), createArray(scope, node, element));
}

/** Whether the array is local to another function, which is reported. */
function isForeign(scope: FunctionScope, node: ArrayNode, user: Node): boolean {
  const { analysis } = scope.codegen;
  const home = arrayHome(analysis, node);
  const isLocal = home !== undefined && arrayStorage(analysis, node) !== "flash";
  if (isLocal && home !== scope.unit?.node) {
    fail(scope, user, "this array belongs to another function");
    return true;
  }
  return false;
}

/** The storage of an array, created on first use; `undefined` after reporting why there is none. */
export function arrayOf(
  scope: FunctionScope,
  node: ArrayNode,
  user: Node = node,
): ArrayInstance | undefined {
  if (isForeign(scope, node, user)) {
    return undefined;
  }
  const known = findUnit(scope.codegen.arrays, node, instanceKey(scope, node));
  return known ?? defineArray(scope, node);
}

/* ---- Arrays on the heap ---- */

function isOnHeap({ heap }: Analysis, node: ArrayNode): boolean {
  return heap?.arrays.has(node) === true;
}

/** Whether a name stands for the array itself, which then lives as long as that name. */
function isNamed({ codegen: { analysis } }: FunctionScope, node: ArrayNode): boolean {
  let { parent }: Node = node;
  while (!NAMES.has(parent.kind)) {
    ({ parent } = parent);
  }
  const isVariable = isVariableDeclaration(parent) && isIdentifier(parent.name);
  return isVariable
    ? arraySource(declarationRef(analysis, parent)) === node
    : isPropertyAssignment(parent) &&
        isGroupEntry(analysis, parent) &&
        arraySource(resolveRef(analysis, parent.initializer)) === node;
}

/** An entry for the memory report; the code only uses the pointer. */
function reportHeapArray(
  { arrays }: Codegen,
  node: Node,
  key: string,
  { name, code, element }: ArrayParam,
): void {
  const instance = { name, code, element, length: 0, capacity: 0, isGrowable: true };
  saveUnit(arrays, node, key, { ...instance, storage: "heap" });
}

function defineHeapArray(
  scope: FunctionScope,
  node: ArrayNode,
  element: CType,
): ArrayParam | undefined {
  const { codegen } = scope;
  const { analysis } = codegen;
  const field = dynamicField(analysis, node);
  if (field !== undefined) {
    const view = fieldPointer(codegen, field);
    return view && { ...view, isSlot: true };
  }
  const pointer: Pointer = {
    name: nameOf(scope, node),
    element,
    isReadonly: isImmutable(analysis, node),
    isHeap: true,
    isObserved: false,
    isSlot: true,
  };
  const isKept = isNamed(scope, node);
  const isGlobal = isKept && arrayHome(analysis, node) === undefined;
  return isGlobal
    ? defineGlobal(codegen, node, pointer)
    : defineSlot(scope, node, isKept ? "block" : "statement", pointer);
}

/** The variable that keeps an array on the heap, defined where the array is created. */
function heapArray(scope: FunctionScope, node: ArrayNode, user: Node): ArrayParam | undefined {
  if (isForeign(scope, node, user) || isBroken(scope, node)) {
    return undefined;
  }
  const known = findSlot(scope, node);
  if (known !== undefined) {
    return known;
  }
  const element = elementType(scope, node);
  const view = element && defineHeapArray(scope, node, element);
  if (view === undefined) {
    fail(scope, node, UNKNOWN_ELEMENTS);
  } else {
    reportHeapArray(scope.codegen, node, instanceKey(scope, node), view);
  }
  return view;
}

/* ---- Results of handlers ---- */

function heapHandlerSlot(codegen: Codegen, node: Node, name: string, element: CType): ArrayParam {
  const isSlot = true;
  const flags = { isReadonly: false, isHeap: true, isObserved: false, isSlot } as const;
  const slot = defineGlobal(codegen, node, { name, element, ...flags });
  reportHeapArray(codegen, node, "", slot);
  return slot;
}

/** The room for the array that a handler returns, which nothing looks at. */
export function handlerSlot(
  codegen: Codegen,
  { node, handler }: Registration,
  name: string,
): ArrayView | undefined {
  const { analysis, arrays, capacities } = codegen;
  const returns = analysis.project.facts.ofFunction.get(handler)?.returns;
  const isGuessed = handler.type === undefined;
  const element =
    returns?.kind === "sequence"
      ? sizedElement(codegen, { node, key: "", element: returns.element, isGuessed })
      : undefined;
  if (element === undefined) {
    return undefined;
  }
  return isOnHeap(analysis, node)
    ? heapHandlerSlot(codegen, node, `${name}()`, element)
    : saveUnit(arrays, node, "", {
        name: `${name}()`,
        code: uniqueName(codegen, "arr", name),
        header: uniqueName(codegen, "hdr", name),
        element,
        length: 0,
        capacity: capacities.get(node) ?? 0,
        isGrowable: true,
        storage: "static",
      });
}

/* ---- Creation at run time ---- */

/** The room for what a method makes of an array that has no name, which can then be there already. */
function nextSlot(scope: FunctionScope, node: ArrayNode): ArrayView | undefined {
  const next = nextMethod(scope.codegen.analysis, node);
  if (next === undefined) {
    return undefined;
  }
  const element = elementType(scope, node);
  if (element === undefined || !hasElementType(scope, next, element)) {
    return undefined;
  }
  const slot = slotOf(scope, next);
  return slot && { ...slot, element };
}

/** The room for an array that `node` creates: that of what becomes of it, or its own. */
export function slotOf(
  scope: FunctionScope,
  node: ArrayNode,
  user: Node = node,
): ArrayView | undefined {
  return nextSlot(scope, node) ?? ownSlot(scope, node, user);
}

/** The room of the array itself, or what the caller has for the result. */
function ownSlot(scope: FunctionScope, node: ArrayNode, user: Node): ArrayView | undefined {
  const { analysis } = scope.codegen;
  if (isOnHeap(analysis, node)) {
    return heapArray(scope, node, user);
  }
  if (!isElided(analysis, node)) {
    return arrayOf(scope, node, user);
  }
  return isForeign(scope, node, user) || isBroken(scope, node) ? undefined : scope.unit?.out?.array;
}

function listElements(scope: FunctionScope, node: ArrayNode, array: ArrayView): void {
  for (const [index, element] of arrayElements(node).entries()) {
    const { element: type } = array;
    const value = lowerAs(scope, element, type);
    const kept = sharedValue(scope.codegen, { node: element, type, value });
    scope.lines.push(`${placeAt(array, String(index))} = ${kept};`);
  }
}

/** Elements of other arrays are copied one array after the other, as in JavaScript. */
function joinElements(scope: FunctionScope, node: ArrayNode, array: ArrayView): void {
  for (const element of arrayElements(node)) {
    visitItem(scope, element, array, (item) => appendItem(scope, node, array, item));
  }
}

function repeatElement(scope: FunctionScope, node: ArrayNode, array: ArrayView): void {
  const { analysis } = scope.codegen;
  const [element = node] = arrayElements(node);
  const length = arrayLength(analysis, node) ?? 0;
  const value = isNewExpression(node) ? 0 : evaluate(analysis, element);
  if (value === 0 || value === false) {
    const place = placeAt(array, "0");
    scope.lines.push(`memset(&${place}, 0, ${length} * sizeof ${place});`);
  } else {
    fillElements(scope, array, {
      node: element,
      isNew: true,
      value: lowerAs(scope, element, array.element),
      start: "0",
      end: String(length),
    });
  }
}

/** What `fill` writes, and where. */
export interface Filling {
  readonly node: Node;
  /** Whether the slots hold nothing yet. */
  readonly isNew: boolean;
  readonly value: string;
  readonly start: string;
  readonly end: string;
}

export function fillElements(
  scope: FunctionScope,
  array: ArrayView,
  { node, isNew, value, start, end }: Filling,
): void {
  const { element: type } = array;
  const filler = localName(scope, "filler");
  const index = localName(scope, "index");
  const storing = { node, type, value: filler };
  const place = placeAt(array, index);
  scope.lines.push(
    "{",
    `${declare(valueType(type), filler)} = ${value};`,
    `for (uint16_t ${index} = ${start}; ${index} < ${end}; ${index}++) {`,
    isNew
      ? `${place} = ${sharedValue(scope.codegen, storing)};`
      : `${putValue(scope.codegen, place, storing)};`,
    "}",
    "}",
  );
}

/** The room of a caller has to count the elements before they are stored. */
function createListed(scope: FunctionScope, node: ArrayNode, array: ArrayView): void {
  const length = arrayLength(scope.codegen.analysis, node) ?? 0;
  const create = isArrayLiteralExpression(node) ? listElements : repeatElement;
  restart(scope, node, array);
  if (array.storage !== "param") {
    create(scope, node, array);
  } else if (length > 0) {
    reserve(scope, node, array, String(length));
    create(scope, node, array);
  }
}

/** Emits the code that gives an array its first elements, unless they are there from the start. */
export function createElements(scope: FunctionScope, node: ArrayNode): ArrayView | undefined {
  const array = slotOf(scope, node);
  if (array === undefined || (array.storage !== "param" && array.initializer !== undefined)) {
    return array;
  }
  if (isListed(node)) {
    createListed(scope, node, array);
  } else {
    restart(scope, node, array);
    joinElements(scope, node, array);
  }
  return array;
}

/** Frames are used again without being cleared, and an array starts over where it is created. */
export function restart({ codegen, lines }: FunctionScope, node: Node, array: ArrayView): void {
  if (array.storage === "param") {
    lines.push(array.isSlot ? `${renewCall(codegen, node, array)};` : `${lengthOf(array)} = 0;`);
    return;
  }
  const { storage, header, element, length, isGrowable } = array;
  if (header !== undefined && storage === "frame") {
    lines.push(`${header} = (${headerOf(element).name})${headerInitializer(array)};`);
  } else if (isGrowable) {
    lines.push(`${header}.length = ${length};`, ...rewind(array));
  }
}

/** Only elements that nothing writes to are in flash, but the header has one type for both. */
export function headerInitializer(array: ArrayInstance): string {
  const { code, element, length, capacity, storage, watchBit = "PANIO_ARR_UNWATCHED" } = array;
  const isInFlash = storage === "flash";
  const data = isInFlash ? `(${spell(pointerTo(element))})${code}` : code;
  return `{${data}, ${length}, ${capacity}, ${isInFlash ? "PANIO_ARR_FLASH" : "0"}, ${watchBit}}`;
}
