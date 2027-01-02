import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import {
  type BinaryExpression,
  type CallExpression,
  type Node,
  SyntaxKind,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isConditionalExpression,
  isElementAccessExpression,
  isIdentifier,
  isNewExpression,
  isParameterDeclaration,
  isPartOfTypeNode,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isTemplateSpan,
  isVariableDeclaration,
} from "tsrs/ast";
import {
  type Checker,
  SymbolFlags,
  type Symbol as TsSymbol,
  type Type,
  TypeFlags,
  isClassOrInterfaceType,
} from "tsrs/async";

import {
  TYPED_ARRAYS,
  descendants,
  isArrayNode,
  isFunctionNode,
  isMemberName,
  isOptionalChain,
  unwrap,
} from "./ast.ts";
import {
  BOOL,
  DURATION,
  F32,
  I16,
  I32,
  I8,
  SYMBOL,
  U16,
  U32,
  U8,
  VOID,
  cIdentifier,
  fieldFor,
  internStruct,
  isIntName,
  isNumeric,
  isOptional,
  isScalar,
  keyOf,
  optionalOf,
  resultOf,
  sizedType,
  unionOf,
} from "./ctypes.ts";
import { jsonSchemas } from "./schema.ts";
import type {
  CType,
  Field,
  FunctionFact,
  FunctionNode,
  HttpValue,
  Module,
  NumberFact,
  Project,
  ScalarName,
  SequenceFact,
  StructRegistry,
  TypeFact,
  TypeFacts,
  StructType,
  Tag,
  UnionShape,
  Variant,
  ScalarType,
} from "./types.ts";

export interface Conversion {
  readonly checker: Checker;
  readonly structs: StructRegistry;
  readonly known: Map<number, TypeFact>;
  readonly text: ScalarType;
  /** Types being converted right now; a repeat means the type contains itself. */
  readonly path: readonly number[];
}

/** Contract types without a runtime value on the device. */
const COMPILE_TIME_TYPES = new Set([
  "BleCharacteristic",
  "BleChars",
  "BleRef",
  "BoardHandle",
  "BusRef",
  "EventSource",
  "Frequency",
  "Hal",
  "PanioBoard",
  "Pin",
  "WifiRef",
]);

const NUMBER: NumberFact = { kind: "number" };

const PRIMITIVE_FACTS: readonly (readonly [TypeFlags, TypeFact])[] = [
  [TypeFlags.BooleanLike, BOOL],
  [TypeFlags.StringLiteral, SYMBOL],
  [TypeFlags.NumberLike, NUMBER],
  [TypeFlags.VoidLike | TypeFlags.Never, VOID],
];

const ANONYMOUS_NAMES = new Set(["__type", "__object"]);

const HTTP_VALUES: ReadonlyMap<string, HttpValue> = new Map([
  ["ServerRequest", "Request"],
  ["Request", "Request"],
  ["ServerReply", "Response"],
  ["Response", "Response"],
  ["ChunkWriter", "ChunkWriter"],
  ["SseWriter", "SseWriter"],
  ["WsSocket", "WsSocket"],
]);

/** TypeScript folds case in declaration paths on case-insensitive volumes. */
function packageRoot(): string {
  const root = path.resolve(import.meta.dir, "../../..");
  const lower = root.toLowerCase();
  const folded = existsSync(lower) && realpathSync(lower) === realpathSync(root);
  return (folded ? lower : root).replaceAll(path.sep, "/");
}

const PACKAGE_ROOT = packageRoot();
const HTTP_SOURCES = ["/packages/hal/src/types.ts", "/packages/std/src/http.ts"];

function isPanioSource(file: string, sources: readonly string[]): boolean {
  return sources.some(
    (suffix) =>
      file === `${PACKAGE_ROOT}${suffix}` || file.endsWith(`/node_modules/@0xp/panio${suffix}`),
  );
}

function httpValue(type: Type, symbol: TsSymbol): HttpValue | undefined {
  const value = HTTP_VALUES.get(symbol.name);
  if (value === undefined || !isClassOrInterfaceType(type)) {
    return undefined;
  }
  const panio = symbol.declarations.some((declaration) =>
    isPanioSource(declaration.path, HTTP_SOURCES),
  );
  return panio ? value : undefined;
}

export function httpType({ facts }: Project, node: Node): HttpValue | undefined {
  const fact = facts.ofNode.get(node);
  return fact?.kind === "unsupported" ? fact.http : undefined;
}

async function unsupported({ checker }: Conversion, type: Type): Promise<TypeFact> {
  return { kind: "unsupported", text: await checker.typeToString(type) };
}

function sizedAlias(name: string | undefined): CType | undefined {
  const isSized = name !== undefined && (isIntName(name) || name === "f32");
  const scalar: ScalarName | undefined = isSized ? name : undefined;
  return scalar && { kind: "scalar", name: scalar };
}

function isNumberFact(fact: TypeFact): boolean {
  return fact.kind === "number" || (fact.kind === "scalar" && isNumeric(fact));
}

/** Primitive facts are shared constants, so equal primitives are the same object. */
function commonFact(facts: readonly TypeFact[]): TypeFact | undefined {
  const [first] = facts;
  if (facts.every((fact) => fact === first)) {
    return first;
  }
  if (!facts.every(isNumberFact)) {
    return undefined;
  }
  return facts.some((fact) => isScalar(fact, "f32")) ? F32 : NUMBER;
}

/** The type of the value in a successful `Result`. */
export async function okType(
  { checker }: Conversion,
  members: readonly Type[],
): Promise<Type | undefined> {
  const symbols = await Promise.all(members.map(async (member) => member.getSymbol()));
  const ok = members[symbols.findIndex((symbol) => symbol?.name === "Ok")];
  const value = await ok?.getProperty("value");
  return value && checker.getTypeOfSymbol(value);
}

async function convertResult(
  conversion: Conversion,
  type: Type,
  members: readonly Type[],
): Promise<TypeFact> {
  const ok = await okType(conversion, members);
  const value = ok === undefined ? VOID : sizedType(await convert(conversion, ok));
  return value === undefined ? unsupported(conversion, type) : resultOf(conversion.structs, value);
}

async function isResult(members: readonly Type[]): Promise<boolean> {
  const symbols = await Promise.all(members.map(async (member) => member.getSymbol()));
  return symbols.every((symbol) => symbol?.name === "Ok" || symbol?.name === "Err");
}

/** The values of the properties that a type fixes to literals. */
export async function literalProperties(
  { checker }: Conversion,
  type: Type,
): Promise<ReadonlyMap<string, readonly Tag[]>> {
  const properties = await type.getProperties();
  const required = properties.filter((property) => !isOmittable(property));
  const entries = await Promise.all(
    required.map(async (property) => {
      const declared = await checker.getTypeOfSymbol(property);
      const types = declared.isUnionType() ? await declared.getTypes() : [declared];
      const values = types.flatMap((member) => (member.isLiteralType() ? [member.value] : []));
      const tags = values.filter((value) => typeof value !== "bigint");
      return [cIdentifier(property.name), tags.length === types.length ? tags : []] as const;
    }),
  );
  return new Map(entries.filter(([, tags]) => tags.length > 0));
}

/** Objects with the same fields are one variant, whatever their tags are. */
function variantsBy(
  tag: string,
  records: readonly StructType[],
  literals: readonly ReadonlyMap<string, readonly Tag[]>[],
): readonly Variant[] | undefined {
  const indexes = Map.groupBy(records.keys(), (index) => records[index]?.name);
  const variants = [...indexes.values()].flatMap((group): Variant[] => {
    const record = records[group[0] ?? 0];
    const tags = group.flatMap((index) => literals[index]?.get(tag) ?? []);
    return record ? [{ record, tags }] : [];
  });
  const tags = variants.flatMap((variant) => variant.tags);
  const isDiscriminant =
    literals.every((properties) => properties.has(tag)) &&
    new Set(tags).size === tags.length &&
    new Set(tags.map((value) => typeof value)).size === 1;
  return isDiscriminant ? variants : undefined;
}

function hasExclusiveKey(a: StructType, b: StructType): boolean {
  const otherKeys = new Set(b.fields.map(keyOf));
  return a.fields.some((field) => !isOptional(field.type) && !otherKeys.has(keyOf(field)));
}

function areDistinguishable(a: StructType, b: StructType): boolean {
  return hasExclusiveKey(a, b) || hasExclusiveKey(b, a);
}

/** Objects without a literal discriminant, told apart by required keys absent from other variants. */
function shapeVariants(records: readonly StructType[]): UnionShape | undefined {
  const unique = [...new Map(records.map((record) => [record.name, record])).values()].toSorted(
    (a, b) => a.name.localeCompare(b.name),
  );
  if (unique.length < 2) {
    return undefined;
  }
  const distinguishable = unique.every((first, index) =>
    unique.slice(index + 1).every((other) => areDistinguishable(first, other)),
  );
  return distinguishable
    ? { variants: unique.map((record, index) => ({ record, tags: [index] })) }
    : undefined;
}

/** A union of objects told apart by a literal property or by their keys. */
async function convertVariants(
  conversion: Conversion,
  type: Type,
  members: readonly Type[],
  facts: readonly TypeFact[],
): Promise<TypeFact | undefined> {
  const records = facts.flatMap((fact) =>
    fact.kind === "struct" && fact.role === "record" ? [fact] : [],
  );
  if (records.length < Math.max(facts.length, 2)) {
    return undefined;
  }
  const literals = await Promise.all(
    members.map(async (member) => literalProperties(conversion, member)),
  );
  const shapes = [...(literals[0]?.keys() ?? [])].flatMap((tag) => {
    const variants = variantsBy(tag, records, literals);
    return variants === undefined ? [] : [{ tag, variants }];
  });
  const shape = shapes[0] ?? shapeVariants(records);
  const alias = await type.getAliasSymbol();
  const name = alias === undefined ? "union" : `union_${cIdentifier(alias.name)}`;
  return shape && unionOf(conversion.structs, name, shape);
}

async function convertUnion(conversion: Conversion, type: Type): Promise<TypeFact> {
  const members = type.isUnionType() ? await type.getTypes() : [];
  if (await isResult(members)) {
    return convertResult(conversion, type, members);
  }
  const present = members.filter(({ flags }) => (flags & TypeFlags.Undefined) === 0);
  const facts = await Promise.all(present.map(async (member) => convert(conversion, member)));
  const common = commonFact(facts) ?? (await convertVariants(conversion, type, present, facts));
  const isMissable = present.length < members.length;
  const fact = common && isMissable ? optionalFact(conversion, common) : common;
  return fact ?? unsupported(conversion, type);
}

function optionalFact({ structs }: Conversion, common: TypeFact): TypeFact | undefined {
  const value = sizedType(common);
  const type = value && optionalOf(structs, value);
  if (type !== undefined && common.kind === "sequence") {
    return { kind: "maybeArray", type, array: common };
  }
  return type && common.kind === "number" ? { kind: "maybeNumber", type } : type;
}

function isOmittable({ flags }: TsSymbol): boolean {
  return (flags & SymbolFlags.Optional) !== 0;
}

async function convertField(conversion: Conversion, symbol: TsSymbol): Promise<Field | undefined> {
  const fact = await convert(conversion, await conversion.checker.getTypeOfSymbol(symbol));
  const type = sizedType(fact);
  if (type === undefined || type.kind === "void") {
    return undefined;
  }
  const isPlain = !isOmittable(symbol) || isOptional(type);
  return fieldFor(symbol.name, isPlain ? type : optionalOf(conversion.structs, type));
}

const ABSENT_FLAGS = TypeFlags.Undefined | TypeFlags.Never;

async function isAbsentProperty({ checker }: Conversion, symbol: TsSymbol): Promise<boolean> {
  if (!isOmittable(symbol)) {
    return false;
  }
  const type = await checker.getTypeOfSymbol(symbol);
  const members = type.isUnionType() ? await type.getTypes() : [type];
  return members.length > 0 && members.every(({ flags }) => (flags & ABSENT_FLAGS) !== 0);
}

async function convertRecord(conversion: Conversion, type: Type, name: string): Promise<TypeFact> {
  const properties = await type.getProperties();
  const absent = await Promise.all(
    properties.map(async (property) => isAbsentProperty(conversion, property)),
  );
  const present = properties.filter((_, index) => !absent[index]);
  const fields = await Promise.all(
    present.map(async (property) => convertField(conversion, property)),
  );
  const sized = fields.filter((field) => field !== undefined);
  return sized.length === 0 || sized.length < fields.length
    ? unsupported(conversion, type)
    : internStruct(conversion.structs, "record", cIdentifier(name), sized);
}

async function convertChannel(conversion: Conversion, type: Type): Promise<TypeFact> {
  const [element] = type.isTypeReference() ? await conversion.checker.getTypeArguments(type) : [];
  const fact = element && sizedType(await convert(conversion, element));
  return fact === undefined ? unsupported(conversion, type) : { kind: "channel", element: fact };
}

async function isReadonlySequence(type: Type): Promise<boolean> {
  if (type.isTupleType()) {
    const target = await type.getTarget();
    return target.readonly;
  }
  const symbol = await type.getSymbol();
  return symbol?.name === "ReadonlyArray";
}

function isElement(fact: TypeFact | undefined): fact is SequenceFact["element"] {
  const type = fact && sizedType(fact);
  return (
    type !== undefined &&
    type.kind !== "void" &&
    !(type.kind === "struct" && type.role === "optional")
  );
}

async function convertSequence(conversion: Conversion, type: Type): Promise<TypeFact> {
  const members = type.isTypeReference() ? await conversion.checker.getTypeArguments(type) : [];
  const facts = await Promise.all(members.map(async (member) => convert(conversion, member)));
  const element = commonFact(facts);
  return isElement(element)
    ? { kind: "sequence", element, isReadonly: await isReadonlySequence(type) }
    : unsupported(conversion, type);
}

const DATA_SYMBOLS = SymbolFlags.Interface | SymbolFlags.TypeLiteral | SymbolFlags.ObjectLiteral;

function isData({ name, flags }: TsSymbol, alias = name): boolean {
  const isCompileTime = COMPILE_TIME_TYPES.has(name) || COMPILE_TIME_TYPES.has(alias);
  return (flags & DATA_SYMBOLS) !== 0 && !isCompileTime;
}

async function convertData(
  conversion: Conversion,
  type: Type,
  symbol: TsSymbol,
): Promise<TypeFact> {
  const http = httpValue(type, symbol);
  if (http !== undefined) {
    return { kind: "unsupported", text: symbol.name, http };
  }
  const alias = await type.getAliasSymbol();
  if (!isData(symbol, alias?.name)) {
    return unsupported(conversion, type);
  }
  const name = ANONYMOUS_NAMES.has(symbol.name) ? "record" : symbol.name;
  return convertRecord(conversion, type, alias?.name ?? name);
}

const KNOWN_OBJECTS: ReadonlyMap<string | undefined, TypeFact> = new Map<string, TypeFact>([
  ["Duration", DURATION],
  ["Int8Array", { kind: "sequence", element: I8, isReadonly: false, isTyped: true }],
  ["Uint8Array", { kind: "sequence", element: U8, isReadonly: false, isTyped: true }],
  ["Int16Array", { kind: "sequence", element: I16, isReadonly: false, isTyped: true }],
  ["Uint16Array", { kind: "sequence", element: U16, isReadonly: false, isTyped: true }],
  ["Int32Array", { kind: "sequence", element: I32, isReadonly: false, isTyped: true }],
  ["Uint32Array", { kind: "sequence", element: U32, isReadonly: false, isTyped: true }],
  ["Float32Array", { kind: "sequence", element: F32, isReadonly: false, isTyped: true }],
]);

async function convertObject(conversion: Conversion, type: Type): Promise<TypeFact> {
  if (type.isTupleType() || (await conversion.checker.isArrayType(type))) {
    return convertSequence(conversion, type);
  }
  const symbol = await type.getSymbol();
  if (symbol?.name === "Channel") {
    return convertChannel(conversion, type);
  }
  const known = KNOWN_OBJECTS.get(symbol?.name);
  if (known !== undefined) {
    return known;
  }
  return symbol === undefined
    ? unsupported(conversion, type)
    : convertData(conversion, type, symbol);
}

function primitiveType(conversion: Conversion, type: Type): TypeFact | undefined {
  if (type.isLiteralType() && typeof type.value === "number" && !Number.isInteger(type.value)) {
    return F32;
  }
  if ((type.flags & TypeFlags.String) !== 0) {
    return conversion.text;
  }
  return PRIMITIVE_FACTS.find(([flags]) => (type.flags & flags) !== 0)?.[1];
}

async function convertUncached(conversion: Conversion, type: Type): Promise<TypeFact> {
  const alias = await type.getAliasSymbol();
  const sized = sizedAlias(alias?.name);
  if (sized !== undefined) {
    return sized;
  }
  const known = primitiveType(conversion, type);
  if (known !== undefined) {
    return known;
  }
  if (type.isUnionType()) {
    return convertUnion(conversion, type);
  }
  return type.isObjectType() ? convertObject(conversion, type) : unsupported(conversion, type);
}

export async function convert(conversion: Conversion, type: Type): Promise<TypeFact> {
  const { known, path } = conversion;
  if (path.includes(type.id)) {
    return unsupported(conversion, type);
  }
  const fact =
    known.get(type.id) ??
    (await convertUncached({ ...conversion, path: [...path, type.id] }, type));
  known.set(type.id, fact);
  return fact;
}

async function functionFact(conversion: Conversion, node: FunctionNode): Promise<FunctionFact> {
  const { checker } = conversion;
  const signature = await checker.getSignatureFromDeclaration(node);
  const returned = await checker.getReturnTypeOfSignature(signature);
  const symbol = await returned.getSymbol();
  const awaited = await checker.getAwaitedType(returned);
  return {
    returns: await convert(conversion, awaited ?? returned),
    isPromise: symbol?.name === "Promise",
  };
}

const TYPED_VALUES: readonly ((node: Node) => boolean)[] = [
  isElementAccessExpression,
  isArrayNode,
  isAwaitExpression,
  isConditionalExpression,
  isOptionalChain,
  isCallExpression,
  isPropertyAccessExpression,
  isNarrowedName,
];

/** A name whose type can depend on the checks before it, unlike that of its declaration. */
function isNarrowedName(node: Node): boolean {
  const { parent } = node;
  const isDeclared = "name" in parent && parent.name === node;
  return isIdentifier(node) && !isDeclared && !isMemberName(node) && !isPartOfTypeNode(node);
}

function typedBinary(node: BinaryExpression): readonly Node[] {
  const { kind } = node.operatorToken;
  if (kind === SyntaxKind.InKeyword) {
    return [node.right];
  }
  if (kind === SyntaxKind.QuestionQuestionToken || kind === SyntaxKind.CommaToken) {
    return [node];
  }
  const isSum = kind === SyntaxKind.PlusToken || kind === SyntaxKind.PlusEqualsToken;
  return isSum ? [node.left, node.right] : [];
}

function typedCall(node: CallExpression): readonly Node[] {
  const { expression } = node;
  if (
    isPropertyAccessExpression(expression) &&
    (expression.name.text === "toString" || expression.name.text === "toFixed")
  ) {
    return [node, expression.expression];
  }
  const isConversion =
    isIdentifier(expression) && (expression.text === "String" || expression.text === "Number");
  const [first] = node.arguments;
  return isConversion && first !== undefined ? [node, first] : [node];
}

/** Values whose type tells whether they were checked for `undefined`, or how they are laid out. */
function typedValues(node: Node): readonly Node[] {
  if (isTemplateSpan(node) || isSpreadAssignment(node)) {
    return [node.expression];
  }
  if (isBinaryExpression(node)) {
    return typedBinary(node);
  }
  if (isCallExpression(node)) {
    return typedCall(node);
  }
  return TYPED_VALUES.some((isTyped) => isTyped(node)) ? [node] : [];
}

function typedName(node: Node): Node | undefined {
  const isDeclaration =
    isVariableDeclaration(node) ||
    isBindingElement(node) ||
    isParameterDeclaration(node) ||
    isPropertyAssignment(node) ||
    isShorthandPropertyAssignment(node);
  if (isDeclaration) {
    return node.name;
  }
  return isNewExpression(node) ? node : undefined;
}

async function matchedStrings(
  checker: Checker,
  node: CallExpression,
  type: Type,
): Promise<readonly string[]> {
  if (!isPropertyAccessExpression(node.expression)) {
    return [];
  }
  const method = node.expression.name.text;
  if (method !== "find" && method !== "findLast" && method !== "filter") {
    return [];
  }
  const [element] =
    method === "filter" && type.isTypeReference() ? await checker.getTypeArguments(type) : [type];
  return stringLiterals(element);
}

async function programStrings(checker: Checker, nodes: readonly Node[], types: readonly Type[]) {
  const settings = new Map<string, readonly string[]>();
  const instances = nodes.flatMap((node, i) => (isNewExpression(node) ? (types[i] ?? []) : []));
  const symbols = await Promise.all(instances.map(async (type) => type.getSymbol()));
  const program = instances[symbols.findIndex((symbol) => symbol?.name === "Program")];
  const state = program && (await checker.getTypeOfPropertyOfType(program, "state"));
  if (state) {
    await stateStrings(checker, state, settings);
  }
  return settings;
}

/** Use the instantiated Program.state type, even when the initializer is narrower. */
async function stateStrings(
  checker: Checker,
  state: Type,
  result: Map<string, readonly string[]>,
  prefix = "",
  parents: readonly number[] = [],
): Promise<void> {
  if (!state.isObjectType() || parents.includes(state.id) || !(await isPlainRecord(state))) {
    return;
  }
  const fields = await state.getProperties();
  const types = await checker.getTypeOfSymbol(fields);
  await Promise.all(
    types.map(async (type, index) => {
      const name = prefix + fields[index]?.name;
      if (type.isObjectType()) {
        await stateStrings(checker, type, result, `${name}.`, [...parents, state.id]);
      } else {
        const literals = await stringLiterals(type);
        if (literals.length) {
          result.set(name, literals);
        }
      }
    }),
  );
}

async function stringLiterals(element: Type | undefined): Promise<readonly string[]> {
  const members = element?.isUnionType() ? await element.getTypes() : [element];
  return members.flatMap((member) =>
    member?.isLiteralType() && typeof member.value === "string" ? [member.value] : [],
  );
}

async function isPlainRecord(type: Type): Promise<boolean> {
  const [strings, numbers, calls, constructors] = await Promise.all([
    type.getStringIndexType(),
    type.getNumberIndexType(),
    type.getCallSignatures(),
    type.getConstructSignatures(),
  ]);
  return (
    strings === undefined &&
    numbers === undefined &&
    calls.length === 0 &&
    constructors.length === 0
  );
}

async function routeParams(checker: Checker, type: Type): Promise<readonly string[] | undefined> {
  const [params, extra] = await type.getProperties();
  if (params?.name !== "params" || extra || !(await isPlainRecord(type))) {
    return undefined;
  }
  const record = await checker.getTypeOfSymbol(params);
  if (!record.isObjectType() || !(await isPlainRecord(record))) {
    return undefined;
  }
  const properties = await record.getProperties();
  const types = await checker.getTypeOfSymbol(properties);
  return types.every(({ flags }) => (flags & TypeFlags.String) !== 0)
    ? properties.map(({ name }) => name)
    : undefined;
}

function isContextName({ parent }: Node, type: Type): boolean {
  return (
    isParameterDeclaration(parent) &&
    isFunctionNode(parent.parent) &&
    parent.parent.parameters[1] === parent &&
    type.isObjectType()
  );
}

async function omittableFields(
  nodes: readonly Node[],
  types: readonly Type[],
): Promise<TypeFacts["omittable"]> {
  const entries = await Promise.all(
    types.map(async (type, index) => {
      const node = nodes[index];
      const isSpread = node !== undefined && isSpreadAssignment(node.parent);
      const properties = isSpread ? await type.getProperties() : [];
      const names = properties.filter(isOmittable).map(({ name }) => cIdentifier(name));
      return node === undefined || names.length === 0 ? [] : [[node, new Set(names)] as const];
    }),
  );
  return new Map(entries.flat());
}

async function nodeFacts(
  conversion: Conversion,
  nodes: readonly Node[],
): Promise<
  Pick<TypeFacts, "ofNode" | "stateStrings" | "matchedStrings" | "omittable" | "routeParams">
> {
  const names = nodes.flatMap((node) => [typedName(node) ?? [], typedValues(node)].flat());
  const types = await conversion.checker.getTypeAtLocation(names);
  const matches = new Map<Node, readonly string[]>();
  const contexts = new Map<Node, readonly string[] | undefined>();
  const facts = await Promise.all(
    types.map(async (type, index) => {
      const node = names[index];
      if (node && isContextName(node, type)) {
        contexts.set(node, await routeParams(conversion.checker, type));
      }
      const literals =
        node && isCallExpression(node) ? await matchedStrings(conversion.checker, node, type) : [];
      if (node && literals.length > 0) {
        matches.set(node, literals);
      }
      return convert(conversion, type);
    }),
  );
  const ofNode = new Map(names.map((name, index) => [name, facts[index] ?? VOID]));
  const omittable = await omittableFields(names, types);
  const settings = await programStrings(conversion.checker, names, types);
  return {
    ofNode,
    stateStrings: settings,
    matchedStrings: matches,
    omittable,
    routeParams: withoutGaps(contexts),
  };
}

function callReceiver(node: Node): Node | undefined {
  return isCallExpression(node) && isPropertyAccessExpression(node.expression)
    ? node.expression.expression
    : undefined;
}

async function isArrayReceiver(checker: Checker, type: Type): Promise<boolean> {
  if (type.isTupleType() || (await checker.isArrayType(type))) {
    return true;
  }
  const symbol = await type.getSymbol();
  return TYPED_ARRAYS.has(symbol?.name);
}

async function arrayReceivers(
  checker: Checker,
  nodes: readonly Node[],
): Promise<ReadonlySet<Node>> {
  const receivers = nodes.map(callReceiver).filter((receiver) => receiver !== undefined);
  const types = await checker.getTypeAtLocation(receivers);
  const isArray = await Promise.all(types.map(async (type) => isArrayReceiver(checker, type)));
  return new Set(receivers.filter((_, index) => isArray[index]));
}

/** The functions that calls of `program.until` have in place. */
async function untilConditions(
  checker: Checker,
  nodes: readonly Node[],
): Promise<ReadonlySet<FunctionNode>> {
  const calls = nodes
    .filter(isCallExpression)
    .filter(({ expression }) => isNamed(unwrap(expression), "until"));
  const receivers = calls.map(({ expression }) => {
    const callee = unwrap(expression);
    return isPropertyAccessExpression(callee) ? callee.expression : callee;
  });
  const types = await checker.getTypeAtLocation(receivers);
  const symbols = await Promise.all(types.map(async (type) => type.getSymbol()));
  const own = calls.filter((_, index) => symbols[index]?.name === "Program");
  const conditions = own.flatMap(({ arguments: [first] }) => (first ? [unwrap(first)] : []));
  return new Set(conditions.filter(isFunctionNode));
}

/** A method of one of the types for HTTP. */
interface HttpMethod {
  readonly owner: HttpValue;
  readonly method: string;
}

function httpCalls(
  nodes: readonly Node[],
  { ofNode }: Pick<TypeFacts, "ofNode">,
  { owner, method }: HttpMethod,
): readonly Node[] {
  return nodes.filter((node) => {
    const receiver = callReceiver(node);
    const fact = receiver && ofNode.get(unwrap(receiver));
    const isOwner = fact?.kind === "unsupported" && fact.http === owner;
    return isOwner && isCallExpression(node) && isNamed(node.expression, method);
  });
}

function isNamed(callee: Node, method: string): boolean {
  return isPropertyAccessExpression(callee) && callee.name.text === method;
}

/** Resolves every type the synchronous compiler phases need, so they never call the checker. */
export async function collectFacts(
  checker: Checker,
  modules: Iterable<Module>,
  structs: StructRegistry,
  text: ScalarType,
): Promise<TypeFacts> {
  const conversion: Conversion = { checker, structs, text, known: new Map(), path: [] };
  const nodes = [...modules].flatMap(({ file }) => descendants(file));
  const functions = nodes.filter(isFunctionNode);
  const [values, arrays, conditions, returns] = await Promise.all([
    nodeFacts(conversion, nodes),
    arrayReceivers(checker, nodes),
    untilConditions(checker, nodes),
    Promise.all(functions.map(async (node) => functionFact(conversion, node))),
  ]);
  const ofFunction = new Map(functions.map((node, index) => [node, returns[index]]));
  const read = httpCalls(nodes, values, { owner: "Request", method: "json" });
  const receives = httpCalls(nodes, values, { owner: "WsSocket", method: "receive" });
  return {
    ...values,
    arrays,
    conditions,
    ofFunction: withoutGaps(ofFunction),
    json: await jsonSchemas(conversion, read),
    receives: new Set(receives),
    text,
  };
}

function withoutGaps<K, V>(entries: ReadonlyMap<K, V | undefined>): ReadonlyMap<K, V> {
  const present = new Map<K, V>();
  for (const [key, value] of entries) {
    if (value !== undefined) {
      present.set(key, value);
    }
  }
  return present;
}
