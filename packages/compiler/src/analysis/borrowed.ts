import {
  type BinaryExpression,
  type BindingElement,
  type CallExpression,
  type NewExpression,
  type Node,
  type ObjectLiteralExpression,
  type VariableDeclaration,
  SyntaxKind,
  isArrayLiteralExpression,
  isArrowFunction,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isBlock,
  isCallExpression,
  isConditionalExpression,
  isElementAccessExpression,
  isForOfStatement,
  isIdentifier,
  isNewExpression,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isReturnStatement,
  isSpreadAssignment,
  isSpreadElement,
  isVariableDeclaration,
  isVoidExpression,
} from "tsrs/ast";

import {
  type NodeHandlers,
  arrayElements,
  enclosingFunction,
  handle,
  isArrayNode,
  isComma,
  isTypedArray,
  isCreatedArray,
  isFunctionNode,
  isMemberNode,
  isOptionalChain,
  isValueAssignment,
  unwrap,
} from "../ast.ts";
import {
  headerElement,
  isManaged,
  isOptional,
  isSlice,
  isString,
  optionalPlace,
} from "../ctypes.ts";
import { httpType } from "../facts.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis, ArraySource, FunctionNode, Ref, TypeFact } from "../types.ts";
import { arrayHome, arraySource, changeAt } from "./arrays.ts";
import { type ArrayCall, arrayCallAt } from "./callbacks.ts";
import { registrationMethod } from "./program.ts";
import { charText, writtenText } from "./radios.ts";
import {
  type Entry,
  accessKey,
  entryOf,
  isUndefinedName,
  propertyKey,
  resolveRef,
} from "./refs.ts";
import { isRouteInput } from "./sockets.ts";
import { heldOperands } from "./texts.ts";
import {
  type RadioText,
  lineDevice,
  listDevice,
  packetSocket,
  radioText,
  scanDevice,
  textDevice,
} from "./transfers.ts";
import { arraysFor } from "./usage.ts";

/**
 * The last packet of a UDP socket, list or text of a device, line of a UART, text of a
 * characteristic or radio, or the last message of a WebSocket.
 */
export type Message = NewExpression | Entry["node"] | RadioText | "message";

/**
 * Where a text can be: a variable, an array, the result of a function, the request itself, a
 * `Message`, the text that a handler gets of a write, or something that lives longer than those.
 */
type Place = Node | RadioText | "message" | "request" | "static" | "written";

/** What each parameter of a function gets from one call. */
type PassedTexts = ReadonlyMap<Place, readonly Place[]>;

interface TextFlow {
  readonly to: readonly Place[];
  /** The expression that `from` was found in. */
  readonly node: Node;
  readonly from: readonly Place[];
  /** Set where `from` is the function that a call runs. */
  readonly passed?: PassedTexts;
}

/** The request and the parameters that the texts at a place can come from. */
type Origins = ReadonlyMap<Place, ReadonlySet<Place>>;

const REQUEST_TEXTS = new Set(["path", "url"]);
const REQUEST_METHODS = new Set(["text", "query", "header"]);

function isRequest({ project }: Analysis, node: Node): boolean {
  return httpType(project, unwrap(node)) === "Request";
}

function holdsText(fact: TypeFact): boolean {
  switch (fact.kind) {
    case "struct":
    case "union": {
      return fact.fields.some(({ type }) => holdsText(type));
    }
    case "sequence": {
      return holdsText(fact.element);
    }
    case "maybeArray": {
      return holdsText(fact.array);
    }
    case "pointer": {
      const element = headerElement(fact);
      return element !== undefined && holdsText(element);
    }
    default: {
      return isString(fact) || fact.kind === "unsupported";
    }
  }
}

/** Whether a value can hold a text, or the bytes of a message. */
export function holdsBorrowed(fact: TypeFact): boolean {
  const canHoldBytes = fact.kind === "struct" || fact.kind === "pointer";
  return holdsText(fact) || fact.kind === "maybeArray" || (canHoldBytes && isManaged(fact));
}

/* ---- Places ---- */

function arrayPlaces(analysis: Analysis, source: ArraySource): readonly Place[] {
  const arrays = arraysFor(analysis.bindings, source);
  return [
    source,
    ...arrays.map((array) => (arrayHome(analysis, array) === undefined ? "static" : array)),
  ];
}

/** The variables and arrays that the value of `node` is in, or is a part of. */
function placesOf(analysis: Analysis, node: Node): readonly Place[] {
  const target = unwrap(node);
  const ref = resolveRef(analysis, target);
  if (ref?.kind === "stateField") {
    return ["static"];
  }
  const array = arraySource(ref);
  if (array !== undefined) {
    return arrayPlaces(analysis, array);
  }
  return isPropertyAccessExpression(target) || isElementAccessExpression(target)
    ? placesOf(analysis, target.expression)
    : declarationOf(analysis, target);
}

/** A function stands for its results, which its name does not hold. */
function declarationOf({ project }: Analysis, node: Node): readonly Place[] {
  const binding = isIdentifier(node) ? resolveBinding(project, node) : undefined;
  return binding?.kind === "declaration" && !isFunctionNode(binding.node) ? [binding.node] : [];
}

/** Whether `node` reads JSON with texts in it. */
export function isTextJson({ project: { facts } }: Analysis, node: Node): boolean {
  const fact = facts.ofNode.get(node);
  return facts.json.has(node) && fact !== undefined && holdsText(fact);
}

/** Whether `node` gets a message of a socket, the text of a file or the names that a scan finds. */
export function receivesMessage(analysis: Analysis, node: Node): boolean {
  return (
    analysis.project.facts.receives.has(node) ||
    packetSocket(analysis, node) !== undefined ||
    textDevice(analysis, node) !== undefined ||
    scanDevice(analysis, node) !== undefined
  );
}

/** The last message, list or text that `node` gets of a socket or device. */
function deviceMessage(analysis: Analysis, node: Node): Message | undefined {
  return analysis.project.facts.receives.has(node)
    ? "message"
    : (packetSocket(analysis, node) ?? listDevice(analysis, node) ?? textDevice(analysis, node));
}

/** The text that `node` reads into the one place that its device has for it. */
export function readText(analysis: Analysis, node: Node): Message | undefined {
  return charText(analysis, node) ?? lineDevice(analysis, node) ?? radioText(analysis, node);
}

/** What `node` gets that is only there until the next one replaces it. */
export function borrowedMessage(analysis: Analysis, node: Node): Message | undefined {
  return deviceMessage(analysis, node) ?? readText(analysis, node);
}

function borrowedMessages(analysis: Analysis, nodes: readonly Node[]): ReadonlySet<Message> {
  return new Set(nodes.flatMap((node) => borrowedMessage(analysis, node) ?? []));
}

/** Whether an argument expression always evaluates to `undefined`, triggering a parameter default. */
export function isUndefinedArg(analysis: Analysis, node: Node): boolean {
  const target = unwrap(node);
  if (isVoidExpression(target)) {
    return true;
  }
  if (isComma(target)) {
    return isUndefinedArg(analysis, target.right);
  }
  return isUndefinedName(analysis, target);
}

function isRequestCall(analysis: Analysis, node: Node): boolean {
  const callee = isCallExpression(node) ? unwrap(node.expression) : undefined;
  if (callee === undefined || !isMemberNode(callee)) {
    return false;
  }
  const name = accessKey(analysis, callee);
  const isText = (name !== undefined && REQUEST_METHODS.has(name)) || isTextJson(analysis, node);
  return isText && isRequest(analysis, callee.expression);
}

/** Whether `node` reads a text of the request. */
function isRequestText(analysis: Analysis, node: Node): boolean {
  const key = accessKey(analysis, node);
  if (key !== undefined && isMemberNode(node)) {
    return REQUEST_TEXTS.has(key) && isRequest(analysis, node.expression);
  }
  return isRequestCall(analysis, node);
}

function sourcesOfAll(analysis: Analysis, nodes: readonly Node[]): readonly Place[] {
  return nodes.flatMap((node) => sourcesOf(analysis, node));
}

function literalSources(
  analysis: Analysis,
  { properties }: ObjectLiteralExpression,
): readonly Place[] {
  const values = properties.flatMap((property) =>
    isSpreadAssignment(property) ? [property.expression] : (entryOf(property)?.value ?? []),
  );
  return sourcesOfAll(analysis, values);
}

/** The functions that an array method calls. */
function callbacksOf(analysis: Analysis, { call }: ArrayCall): readonly FunctionNode[] {
  return [...call.arguments].flatMap((argument) => {
    const ref = resolveRef(analysis, argument);
    return ref?.kind === "function" ? [ref.node] : [];
  });
}

function toStringSources(analysis: Analysis, node: CallExpression): readonly Place[] {
  const expression = unwrap(node.expression);
  const isIdentity =
    isMemberNode(expression) &&
    !isOptionalChain(expression) &&
    accessKey(analysis, expression) === "toString";
  return isIdentity ? sourcesOf(analysis, expression.expression) : [];
}

function isPassthroughCall(callee: Ref | undefined): boolean {
  return (
    (callee?.kind === "builtin" && callee.name === "ok") ||
    (callee?.kind === "global" && callee.name === "String")
  );
}

/** `resultFlows` tells what the result of a call is made of. */
function callSources(analysis: Analysis, node: CallExpression): readonly Place[] {
  const callee = resolveRef(analysis, node.expression);
  if (callee?.kind === "function" || arrayCallAt(analysis.project, node) !== undefined) {
    return [node];
  }
  if (isPassthroughCall(callee)) {
    return sourcesOfAll(analysis, [...node.arguments]);
  }
  return callee === undefined ? toStringSources(analysis, node) : [];
}

const CHOICES = new Set([
  SyntaxKind.QuestionQuestionToken,
  SyntaxKind.BarBarToken,
  SyntaxKind.AmpersandAmpersandToken,
]);

function choiceSources(
  analysis: Analysis,
  { left, right, operatorToken }: BinaryExpression,
): readonly Place[] {
  if (operatorToken.kind === SyntaxKind.CommaToken) {
    return sourcesOf(analysis, right);
  }
  return CHOICES.has(operatorToken.kind) ? sourcesOfAll(analysis, [left, right]) : [];
}

const SOURCES: NodeHandlers<Analysis, readonly Place[]> = {
  [SyntaxKind.ArrayLiteralExpression]: handle(isArrayLiteralExpression, (analysis, { elements }) =>
    sourcesOfAll(analysis, [...elements]),
  ),
  [SyntaxKind.AwaitExpression]: handle(isAwaitExpression, (analysis, { expression }) =>
    sourcesOf(analysis, expression),
  ),
  [SyntaxKind.BinaryExpression]: handle(isBinaryExpression, choiceSources),
  [SyntaxKind.CallExpression]: handle(isCallExpression, callSources),
  [SyntaxKind.ConditionalExpression]: handle(
    isConditionalExpression,
    (analysis, { whenTrue, whenFalse }) => sourcesOfAll(analysis, [whenTrue, whenFalse]),
  ),
  [SyntaxKind.ElementAccessExpression]: handle(
    isElementAccessExpression,
    (analysis, { expression }) => sourcesOf(analysis, expression),
  ),
  [SyntaxKind.ObjectLiteralExpression]: handle(isObjectLiteralExpression, literalSources),
  [SyntaxKind.PropertyAccessExpression]: handle(
    isPropertyAccessExpression,
    (analysis, { expression }) => sourcesOf(analysis, expression),
  ),
  [SyntaxKind.SpreadElement]: handle(isSpreadElement, (analysis, { expression }) =>
    sourcesOf(analysis, expression),
  ),
};

/** Where the elements of an array are; those of a parameter are what each call passes. */
function elementSources(analysis: Analysis, node: Node): readonly Place[] {
  const array = arraySource(resolveRef(analysis, node));
  return array === undefined || isParameterDeclaration(array) ? [] : arrayPlaces(analysis, array);
}

/** Whether `node` is an array that it does not create, such as the bytes of a message. */
function isNamedArray(analysis: Analysis, node: Node): boolean {
  const array = arraySource(resolveRef(analysis, node));
  return array !== undefined && !isCreatedArray(array);
}

/** Whether `node` is a text or a named array, whose members are read from its memory. */
export function isBorrowable(analysis: Analysis, node: Node): boolean {
  const fact = analysis.project.facts.ofNode.get(node);
  const value = isOptional(fact) ? optionalPlace(fact) : fact;
  return (
    value?.kind === "maybeArray" ||
    (value !== undefined && isString(value)) ||
    isNamedArray(analysis, node)
  );
}

/** Where the texts in the value of an expression come from; those that it builds are new. */
function sourcesOf(analysis: Analysis, node: Node): readonly Place[] {
  const target = unwrap(node);
  const borrowed = isRequestText(analysis, target) ? "request" : borrowedMessage(analysis, target);
  if (borrowed !== undefined) {
    return [borrowed];
  }
  const fact = analysis.project.facts.ofNode.get(target);
  if (fact !== undefined && !holdsBorrowed(fact) && !isNamedArray(analysis, target)) {
    return [];
  }
  return [
    ...elementSources(analysis, target),
    ...(SOURCES[target.kind]?.(analysis, target) ?? declarationOf(analysis, target)),
  ];
}

/* ---- Flows ---- */

function flow(analysis: Analysis, to: readonly Place[], node: Node): TextFlow {
  return { to, node, from: sourcesOf(analysis, node) };
}

/** The value of a variable; the one of a `for...of` loop gets the elements. */
function variableSource({ initializer, parent }: VariableDeclaration): Node | undefined {
  return initializer ?? (isForOfStatement(parent.parent) ? parent.parent.expression : undefined);
}

function variableFlows(analysis: Analysis, node: Node): readonly TextFlow[] {
  const source = isVariableDeclaration(node) ? variableSource(node) : undefined;
  return source === undefined ? [] : [flow(analysis, [node], source)];
}

/** Whether `node` is the `path` of `const { path } = req`. */
function isRequestField(
  analysis: Analysis,
  { name, propertyName, parent }: BindingElement,
): boolean {
  const owner = parent.parent;
  const key = propertyName ?? name;
  const source = isVariableDeclaration(owner) ? owner.initializer : undefined;
  const isText = key !== undefined && REQUEST_TEXTS.has(propertyKey(key, analysis) ?? "");
  return isText && source !== undefined && isRequest(analysis, source);
}

function bindingFlows(analysis: Analysis, node: Node): readonly TextFlow[] {
  if (!isBindingElement(node)) {
    return [];
  }
  const fact = node.name && analysis.project.facts.ofNode.get(node.name);
  if (fact !== undefined && fact.kind !== "sequence" && !holdsBorrowed(fact)) {
    return [];
  }
  const source = isRequestField(analysis, node) ? "request" : node.parent.parent;
  const fallback = node.initializer ? sourcesOf(analysis, node.initializer) : [];
  return [{ to: [node], node, from: [source, ...fallback] }];
}

/** The context of a route has texts of its URL. */
function parameterFlows({ project }: Analysis, node: Node): readonly TextFlow[] {
  if (!isParameterDeclaration(node) || !isFunctionNode(node.parent)) {
    return [];
  }
  const [first] = node.parent.parameters;
  const isContext =
    project.facts.routeParams.has(node.name) &&
    first !== undefined &&
    isRouteInput(project, first.name);
  return isContext ? [{ to: [node], node, from: ["request"] }] : [];
}

function writtenFlows(analysis: Analysis, node: Node): readonly TextFlow[] {
  const parameter = writtenText(analysis, node);
  return parameter === undefined ? [] : [{ to: [parameter], node, from: ["written"] }];
}

function assignedFlows(analysis: Analysis, node: Node): readonly TextFlow[] {
  if (!isBinaryExpression(node) || !isValueAssignment(node.operatorToken.kind)) {
    return [];
  }
  return [flow(analysis, placesOf(analysis, node.left), node.right)];
}

/** A method that changes its array can add its arguments to it. */
function addedFlows(analysis: Analysis, { call, receiver }: ArrayCall): readonly TextFlow[] {
  return changeAt(analysis, call) === undefined
    ? []
    : [...call.arguments].map((value) => flow(analysis, placesOf(analysis, receiver), value));
}

function isSend(analysis: Analysis, { expression }: CallExpression): boolean {
  const callee = unwrap(expression);
  if (!isMemberNode(callee)) {
    return false;
  }
  const name = accessKey(analysis, callee);
  const isChannel =
    analysis.project.facts.ofNode.get(unwrap(callee.expression))?.kind === "channel";
  return isChannel && (name === "send" || name === "trySend");
}

function callFlows(analysis: Analysis, node: Node): readonly TextFlow[] {
  if (!isCallExpression(node)) {
    return [];
  }
  const method = arrayCallAt(analysis.project, node);
  if (method !== undefined) {
    return addedFlows(analysis, method);
  }
  return isSend(analysis, node)
    ? [...node.arguments].map((value) => flow(analysis, ["static"], value))
    : [];
}

/** Callbacks get the elements of the array and what the method gets; `reduce` passes results on. */
function methodResults(analysis: Analysis, arrayCall: ArrayCall): readonly TextFlow[] {
  const { call: node, receiver, method } = arrayCall;
  const from = sourcesOfAll(analysis, [receiver, ...node.arguments]);
  const isReduce = method === "reduce" || method === "reduceRight";
  const results = callbacksOf(analysis, arrayCall).map((callback) => {
    const values = isReduce ? [...from, callback] : from;
    const passed = new Map([...callback.parameters].map((parameter) => [parameter, values]));
    return { to: [node], node, from: [callback], passed };
  });
  return [{ to: [node], node, from }, ...results];
}

function passedTexts(
  analysis: Analysis,
  node: CallExpression,
  { parameters }: FunctionNode,
): PassedTexts {
  const entries = [...parameters].map((parameter, index) => {
    const passed = node.arguments[index];
    const value =
      passed === undefined || isUndefinedArg(analysis, passed) ? parameter.initializer : passed;
    return [parameter, value === undefined ? [] : sourcesOf(analysis, value)] as const;
  });
  return new Map(entries);
}

/** The result of a call has no other name than the call. */
function resultFlows(analysis: Analysis, node: Node): readonly TextFlow[] {
  if (!isCallExpression(node)) {
    return [];
  }
  const method = arrayCallAt(analysis.project, node);
  if (method !== undefined) {
    return methodResults(analysis, method);
  }
  const callee = resolveRef(analysis, node.expression);
  return callee?.kind === "function"
    ? [{ to: [node], node, from: [callee.node], passed: passedTexts(analysis, node, callee.node) }]
    : [];
}

function returnedFlows(analysis: Analysis, node: Node): readonly TextFlow[] {
  if (isArrowFunction(node) && !isBlock(node.body)) {
    return [flow(analysis, [node], node.body)];
  }
  const home = isReturnStatement(node) ? enclosingFunction(node) : undefined;
  return isReturnStatement(node) && home !== undefined && node.expression !== undefined
    ? [flow(analysis, [home], node.expression)]
    : [];
}

function elementFlows(analysis: Analysis, node: Node): readonly TextFlow[] {
  return isArrayNode(node)
    ? arrayElements(node).map((element) => flow(analysis, [node], element))
    : [];
}

function textFlows(analysis: Analysis, nodes: readonly Node[]): readonly TextFlow[] {
  const finders = [
    variableFlows,
    bindingFlows,
    parameterFlows,
    writtenFlows,
    assignedFlows,
    callFlows,
    resultFlows,
    returnedFlows,
    elementFlows,
  ];
  return nodes.flatMap((node) => finders.flatMap((find) => find(analysis, node)));
}

/* ---- Origins ---- */

function isCharacteristic(place: Place): boolean {
  return typeof place !== "string" && entryOf(place) !== undefined;
}

function isOrigin(place: Place): boolean {
  return typeof place === "string"
    ? place !== "static"
    : isParameterDeclaration(place) ||
        isCharacteristic(place) ||
        (isNewExpression(place) && !isTypedArray(place));
}

function originsAt(origins: Origins, places: readonly Place[]): readonly Place[] {
  return places.flatMap((place) => [
    ...(isOrigin(place) ? [place] : []),
    ...(origins.get(place) ?? []),
  ]);
}

/** A call replaces the parameters of the function by what it passes, which others do not see. */
function flowOrigins(origins: Origins, { from, passed }: TextFlow): readonly Place[] {
  return originsAt(origins, from).flatMap((origin) => {
    const places = passed?.get(origin);
    return places === undefined ? [origin] : originsAt(origins, places);
  });
}

function addOrigins(origins: Map<Place, Set<Place>>, entry: TextFlow): void {
  const found = flowOrigins(origins, entry);
  for (const place of entry.to.filter((to) => to !== "static")) {
    origins.set(place, new Set([...(origins.get(place) ?? []), ...found]));
  }
}

function findOrigins(flows: readonly TextFlow[]): Origins {
  const origins = new Map<Place, Set<Place>>();
  let found = -1;
  let size = 0;
  while (found !== size) {
    found = size;
    for (const entry of flows) {
      addOrigins(origins, entry);
    }
    size = [...origins.values()].flatMap((known) => [...known]).length;
  }
  return origins;
}

/** The `sources`, and every parameter that gets a text of them from some call. */
function borrowedOrigins(
  flows: readonly TextFlow[],
  origins: Origins,
  sources: Iterable<Place>,
): ReadonlySet<Place> {
  const borrowed = new Set<Place>(sources);
  const passed = flows.flatMap((entry) => [...(entry.passed ?? [])]);
  let size = 0;
  while (size !== borrowed.size) {
    ({ size } = borrowed);
    const reached = passed.filter(([, places]) =>
      originsAt(origins, places).some((origin) => borrowed.has(origin)),
    );
    for (const [parameter] of reached) {
      borrowed.add(parameter);
    }
  }
  return borrowed;
}

/** Whether the program looks at any text of a client. */
export function readsRequest(analysis: Analysis, nodes: readonly Node[]): boolean {
  return nodes.some(
    (node) =>
      isRequestText(analysis, node) ||
      deviceMessage(analysis, node) !== undefined ||
      [...bindingFlows(analysis, node), ...parameterFlows(analysis, node)].some(({ from }) =>
        from.includes("request"),
      ),
  );
}

/** Whether the program gets a line of a UART or the text of a characteristic. */
function readsText(analysis: Analysis, nodes: readonly Node[]): boolean {
  return nodes.some((node) => readText(analysis, node) ?? writtenText(analysis, node));
}

/** The expressions with something of a request or a message that go where they outlive it. */
export function escapingTexts(analysis: Analysis, nodes: readonly Node[]): readonly Node[] {
  if (!readsRequest(analysis, nodes) && !readsText(analysis, nodes)) {
    return [];
  }
  const flows = textFlows(analysis, nodes);
  const origins = findOrigins(flows);
  const sources = [...borrowedMessages(analysis, nodes), "request", "written"] as const;
  const borrowed = borrowedOrigins(flows, origins, sources);
  return flows
    .filter(({ to }) => to.includes("static"))
    .filter((entry) => flowOrigins(origins, entry).some((origin) => borrowed.has(origin)))
    .map(({ node }) => node);
}

/** The function that `program.watch` compares the results of. */
function watchedFunction(analysis: Analysis, node: Node): FunctionNode | undefined {
  const isWatch = isCallExpression(node) && registrationMethod(analysis, node) === "watch";
  const ref = isWatch && node.arguments[0] && resolveRef(analysis, node.arguments[0]);
  return ref && ref.kind === "function" ? ref.node : undefined;
}

/** A watched function, and a text that it can give although the next one replaces it. */
type WatchedText = readonly [read: FunctionNode, text: Place];

export function watchedTexts(analysis: Analysis, nodes: readonly Node[]): readonly WatchedText[] {
  const { ofFunction } = analysis.project.facts;
  const watched = nodes.flatMap((node) => watchedFunction(analysis, node) ?? []);
  const givesText = watched.filter((read) => {
    const returns = ofFunction.get(read)?.returns;
    return returns !== undefined && holdsText(returns);
  });
  if (givesText.length === 0) {
    return [];
  }
  const origins = findOrigins(textFlows(analysis, nodes));
  return givesText.flatMap((read) => {
    const text = [...(origins.get(read) ?? [])].find(
      (place) => typeof place === "string" || !isParameterDeclaration(place),
    );
    return text === undefined ? [] : [[read, text] as const];
  });
}

/** Whether a line or the text of a characteristic goes anywhere before the program is done with it. */
export function holdsReadText(analysis: Analysis, nodes: readonly Node[]): boolean {
  const texts = new Set<Place>(nodes.flatMap((node) => readText(analysis, node) ?? []));
  if (texts.size === 0) {
    return false;
  }
  const kept = textFlows(analysis, nodes).flatMap(({ from, passed }) => [
    ...from,
    ...[...(passed?.values() ?? [])].flat(),
  ]);
  const logged = nodes
    .flatMap((node) => heldOperands(analysis, node))
    .flatMap((operand) => sourcesOf(analysis, operand));
  return [...kept, ...logged].some((place) => texts.has(place));
}

/** Finds out which messages an expression has something of. */
export function messageReads(
  analysis: Analysis,
  nodes: readonly Node[],
): (node: Node) => readonly Message[] {
  const flows = textFlows(analysis, nodes);
  const origins = findOrigins(flows);
  const messages = [...borrowedMessages(analysis, nodes)].map((message) => ({
    message,
    borrowed: borrowedOrigins(flows, origins, [message]),
  }));
  return (node) => {
    const found = originsAt(origins, sourcesOf(analysis, node));
    return messages
      .filter(({ borrowed }) => found.some((origin) => borrowed.has(origin)))
      .map(({ message }) => message);
  };
}

function reportEscape({ project, reporter }: Analysis, node: Node, isSent: boolean): void {
  const fact = project.facts.ofNode.get(unwrap(isSpreadElement(node) ? node.expression : node));
  const advice = isSent
    ? "send a number, a boolean or a literal instead"
    : "set `memory.heap` in panio.config.ts to keep a copy";
  const message = `\`${node.getText()}\` belongs to a request, message, line, characteristic or radio, which does not last; ${advice}`;
  const isText = fact === undefined || holdsText(fact);
  reporter.error(node, isText ? "BORROWED_TEXT" : "DYNAMIC_ALLOC", message);
}

/** Without a heap, nothing keeps the previous value of a watched function for the next check. */
function checkWatchedTexts(analysis: Analysis, nodes: readonly Node[]): boolean {
  const watched = analysis.heap === undefined ? watchedTexts(analysis, nodes) : [];
  for (const [read, text] of watched) {
    const [origin, other] = isCharacteristic(text)
      ? [
          "the text of a characteristic, which the next write",
          ", use `program.on` with the `write` event,",
        ]
      : ["a text of a device or message, which the next one", ""];
    const message = `this gives ${origin} replaces, so there is no previous value to compare it to; watch a comparison such as \`text === "on"\`${other} or set \`memory.heap\` in panio.config.ts to keep a copy`;
    analysis.reporter.error(read, "BORROWED_TEXT", message);
  }
  return watched.length === 0;
}

/** Without a heap, a text of a request or message is gone when the next one arrives. */
export function checkBorrowed(analysis: Analysis, nodes: readonly Node[]): boolean {
  const { heap, project } = analysis;
  const canBorrow =
    isSlice(project.facts.text) ||
    (heap === undefined &&
      (readsText(analysis, nodes) ||
        nodes.some((node) => deviceMessage(analysis, node) !== undefined)));
  const escaping = canBorrow ? escapingTexts(analysis, nodes) : [];
  for (const node of new Set(escaping)) {
    reportEscape(analysis, node, isCallExpression(node.parent) && isSend(analysis, node.parent));
  }
  return checkWatchedTexts(analysis, nodes) && escaping.length === 0;
}
