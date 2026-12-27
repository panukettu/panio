import {
  type BinaryExpression,
  type BindingElement,
  type CallExpression,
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
  isObjectLiteralExpression,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isReturnStatement,
  isSpreadAssignment,
  isSpreadElement,
  isVariableDeclaration,
} from "typescript/ast";

import {
  type NodeHandlers,
  arrayElements,
  enclosingFunction,
  handle,
  isArrayNode,
  isFunctionNode,
  unwrap,
} from "../ast.ts";
import { headerElement, isSlice, isString } from "../ctypes.ts";
import { httpType } from "../facts.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis, ArraySource, FunctionNode, TypeFact } from "../types.ts";
import { arrayHome, arraySource, changeAt } from "./arrays.ts";
import { type ArrayCall, arrayCallAt } from "./callbacks.ts";
import { entryOf, propertyKey, resolveRef } from "./refs.ts";
import { arraysFor } from "./usage.ts";

/**
 * Where a text can be: a variable, an array, the result of a function, the request itself, or
 * something that lives longer than the request.
 */
type Place = Node | "request" | "static";

interface TextFlow {
  readonly to: readonly Place[];
  /** The expression that `from` was found in. */
  readonly node: Node;
  readonly from: readonly Place[];
}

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

function declarationOf({ project }: Analysis, node: Node): readonly Place[] {
  const binding = isIdentifier(node) ? resolveBinding(project, node) : undefined;
  return binding?.kind === "declaration" ? [binding.node] : [];
}

/** Whether `node` reads a text of the request. */
function isRequestText(analysis: Analysis, node: Node): boolean {
  if (isPropertyAccessExpression(node)) {
    return REQUEST_TEXTS.has(node.name.text) && isRequest(analysis, node.expression);
  }
  const callee = isCallExpression(node) ? node.expression : undefined;
  return (
    callee !== undefined &&
    isPropertyAccessExpression(callee) &&
    REQUEST_METHODS.has(callee.name.text) &&
    isRequest(analysis, callee.expression)
  );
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

function callSources(analysis: Analysis, node: CallExpression): readonly Place[] {
  const method = arrayCallAt(analysis.project, node);
  if (method !== undefined) {
    const values = sourcesOfAll(analysis, [method.receiver, ...node.arguments]);
    return [...values, ...callbacksOf(analysis, method)];
  }
  const callee = resolveRef(analysis, node.expression);
  if (callee?.kind === "function") {
    return [callee.node];
  }
  const isResult = callee?.kind === "builtin" && callee.name === "ok";
  return isResult ? sourcesOfAll(analysis, [...node.arguments]) : [];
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
  [SyntaxKind.ObjectLiteralExpression]: handle(isObjectLiteralExpression, literalSources),
  [SyntaxKind.SpreadElement]: handle(isSpreadElement, (analysis, { expression }) =>
    sourcesOf(analysis, expression),
  ),
};

/** Where the texts in the value of an expression come from; those that it builds are new. */
function sourcesOf(analysis: Analysis, node: Node): readonly Place[] {
  const target = unwrap(node);
  if (isRequestText(analysis, target)) {
    return ["request"];
  }
  const fact = analysis.project.facts.ofNode.get(target);
  if (fact !== undefined && !holdsText(fact)) {
    return [];
  }
  return SOURCES[target.kind]?.(analysis, target) ?? placesOf(analysis, target);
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
  const isText = key !== undefined && REQUEST_TEXTS.has(propertyKey(key) ?? "");
  return isText && source !== undefined && isRequest(analysis, source);
}

function bindingFlows(analysis: Analysis, node: Node): readonly TextFlow[] {
  if (!isBindingElement(node)) {
    return [];
  }
  const fact = node.name && analysis.project.facts.ofNode.get(node.name);
  if (fact !== undefined && !holdsText(fact)) {
    return [];
  }
  const from = isRequestField(analysis, node) ? "request" : node.parent.parent;
  return [{ to: [node], node, from: [from] }];
}

/** The context of a route has texts of its URL. */
function parameterFlows({ project }: Analysis, node: Node): readonly TextFlow[] {
  if (!isParameterDeclaration(node) || !isFunctionNode(node.parent)) {
    return [];
  }
  const [request] = node.parent.parameters;
  const isContext =
    project.facts.routeParams.has(node.name) &&
    request !== undefined &&
    httpType(project, request.name) === "Request";
  return isContext ? [{ to: [node], node, from: ["request"] }] : [];
}

function assignedFlows(analysis: Analysis, node: Node): readonly TextFlow[] {
  if (!isBinaryExpression(node) || node.operatorToken.kind !== SyntaxKind.EqualsToken) {
    return [];
  }
  return [flow(analysis, placesOf(analysis, node.left), node.right)];
}

function methodFlows(analysis: Analysis, method: ArrayCall): readonly TextFlow[] {
  const { call, receiver } = method;
  const values = [receiver, ...call.arguments];
  const passed = callbacksOf(analysis, method).flatMap(({ parameters }) =>
    values.map((value) => flow(analysis, [...parameters], value)),
  );
  const isChanged = changeAt(analysis, call) !== undefined;
  const added = isChanged
    ? [...call.arguments].map((value) => flow(analysis, placesOf(analysis, receiver), value))
    : [];
  return [...passed, ...added];
}

function isSend({ project }: Analysis, { expression }: CallExpression): boolean {
  if (!isPropertyAccessExpression(expression)) {
    return false;
  }
  const isChannel = project.facts.ofNode.get(unwrap(expression.expression))?.kind === "channel";
  return isChannel && (expression.name.text === "send" || expression.name.text === "trySend");
}

function callFlows(analysis: Analysis, node: Node): readonly TextFlow[] {
  if (!isCallExpression(node)) {
    return [];
  }
  const method = arrayCallAt(analysis.project, node);
  if (method !== undefined) {
    return methodFlows(analysis, method);
  }
  if (isSend(analysis, node)) {
    return [...node.arguments].map((value) => flow(analysis, ["static"], value));
  }
  const callee = resolveRef(analysis, node.expression);
  const parameters = callee?.kind === "function" ? [...callee.node.parameters] : [];
  return parameters.flatMap((parameter, index) => {
    const value = node.arguments[index] ?? parameter.initializer;
    return value === undefined ? [] : [flow(analysis, [parameter], value)];
  });
}

/** A new array that a call gives has no other name than the call. */
function resultFlows(analysis: Analysis, node: Node): readonly TextFlow[] {
  return isCallExpression(node) ? [flow(analysis, [node], node)] : [];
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
    assignedFlows,
    callFlows,
    resultFlows,
    returnedFlows,
    elementFlows,
  ];
  return nodes.flatMap((node) => finders.flatMap((find) => find(analysis, node)));
}

/** The expressions with a text of a request that go where they outlive it. */
export function escapingTexts(analysis: Analysis, nodes: readonly Node[]): readonly Node[] {
  const flows = textFlows(analysis, nodes);
  const borrowed = new Set<Place>(["request"]);
  const isBorrowed = ({ from }: TextFlow): boolean => from.some((place) => borrowed.has(place));
  let size = 0;
  while (size !== borrowed.size) {
    ({ size } = borrowed);
    const places = flows.filter(isBorrowed).flatMap(({ to }) => to);
    for (const place of places.filter((to) => to !== "static")) {
      borrowed.add(place);
    }
  }
  const escaping = flows.filter((entry) => entry.to.includes("static") && isBorrowed(entry));
  return escaping.map(({ node }) => node);
}

/** Whether the program looks at any text of a request. */
export function readsRequest(analysis: Analysis, nodes: readonly Node[]): boolean {
  return (
    textFlows(analysis, nodes).some(({ from }) => from.includes("request")) ||
    nodes.some((node) => isRequestText(analysis, node))
  );
}

/** Without a heap, a text of a request is gone when its connection gets the next one. */
export function checkBorrowed(analysis: Analysis, nodes: readonly Node[]): boolean {
  const { project, reporter } = analysis;
  const escaping = isSlice(project.facts.text) ? escapingTexts(analysis, nodes) : [];
  for (const node of new Set(escaping)) {
    const isSent = isCallExpression(node.parent) && isSend(analysis, node.parent);
    const advice = isSent
      ? "send a number, a boolean or a literal instead"
      : "set `memory.heap` in panio.config.ts to keep a copy";
    const message = `\`${node.getText()}\` belongs to the request, which does not last; ${advice}`;
    reporter.error(node, "BORROWED_TEXT", message);
  }
  return escaping.length === 0;
}
