import {
  type Node,
  type ParameterDeclaration,
  isArrayBindingPattern,
  isBlock,
  isFunctionDeclaration,
  isIdentifier,
  isObjectBindingPattern,
  isVariableDeclaration,
} from "tsrs/ast";

import { canBeOnHeap, hasHeapArrays } from "../analysis/pointers.ts";
import { isReadonlySource } from "../analysis/refs.ts";
import { returnedArray } from "../analysis/results.ts";
import { returnsResponse } from "../analysis/streams.ts";
import { descendants, writtenTarget } from "../ast.ts";
import {
  I32,
  U8,
  VOID,
  bare,
  byAlignment,
  cIdentifier,
  claimName,
  countsUsers,
  headerElement,
  headerOf,
  pointerTo,
  sizedType,
  typeName,
  withLog,
} from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type {
  ArrayParam,
  CType,
  Codegen,
  Expr,
  Field,
  FunctionNode,
  FunctionRole,
  FunctionScope,
  FunctionUnit,
  LoweredFunction,
  OutParam,
  StructType,
  TypeFact,
  Analysis,
} from "../types.ts";
import { lowerEffect } from "./assignments.ts";
import { connectionOf, httpParameter } from "./http.ts";
import { findUnit, saveUnit } from "./per-unit.ts";
import { describePointer } from "./pointers.ts";
import { canSuspend } from "./promises.ts";
import { inRegion } from "./regions.ts";
import { returnsArray } from "./results.ts";
import { placeType } from "./sizes.ts";
import { lowerBody, lowerReturnValue } from "./statements.ts";
import { uniqueName, zeroOf } from "./values.ts";
import { defineLocal, lowerPattern } from "./variables.ts";

const MAX_STATES = 255;

const CONNECTION_OF_SLOT = "panio_http_conn_t *conn = &g_http_conns[f->slot];";

/* ---- Signatures ---- */

/** Tells apart the copies of a function for different types of arguments and results. */
function unitKey(
  { analysis }: Codegen,
  { parameters }: FunctionNode,
  { args, out }: FunctionRole,
): string {
  const names = [...parameters].map(({ name }, index) => {
    const kind = analysis.project.facts.ofNode.get(name)?.kind;
    const type = kind === "sequence" || kind === "number" ? args[index] : undefined;
    return type === undefined ? "" : typeName(type);
  });
  return [names.join(","), ...(out === undefined ? [] : [typeName(out)])].join("->");
}

function isSupportedParam({ name, dotDotDotToken }: ParameterDeclaration): boolean {
  return dotDotDotToken === undefined && (isIdentifier(name) || isObjectBindingPattern(name));
}

function unsupportedParamMessage(node: ParameterDeclaration): string {
  if (node.dotDotDotToken !== undefined) {
    return "rest parameters are not supported";
  }
  if (isArrayBindingPattern(node.name)) {
    return "array destructuring is not supported";
  }
  return `\`${node.getText()}\` has no fixed-size C layout; refer to devices and channels by name`;
}

function unsupportedParameter(
  { analysis: { reporter } }: Codegen,
  node: ParameterDeclaration,
): undefined {
  reporter.error(node, "UNSUPPORTED", unsupportedParamMessage(node));
}

/** A parameter, the copy of the function that it belongs to, and the type that this copy is for. */
interface ParamSource {
  readonly node: ParameterDeclaration;
  readonly key: string;
  readonly argument: CType | undefined;
}

/** The values of handlers are only lowered after all sizes have settled, unlike those of calls. */
function recordArgument(param: CType | undefined, argument: CType | undefined): void {
  if (param?.kind === "scalar" && argument !== undefined) {
    param.log?.values.push({ code: "", type: argument });
  }
}

function paramFact(analysis: Analysis, node: ParameterDeclaration): TypeFact | undefined {
  const fact = isSupportedParam(node) ? analysis.project.facts.ofNode.get(node.name) : undefined;
  return isObjectBindingPattern(node.name) && fact?.kind !== "struct" ? undefined : fact;
}

/** One C function has one element type, so arrays of another one get a copy of the function. */
function paramType(codegen: Codegen, { node, key, argument }: ParamSource): CType | undefined {
  const http = httpParameter(codegen.analysis, node);
  if (http !== undefined) {
    return http;
  }
  const fact = paramFact(codegen.analysis, node);
  if (fact === undefined) {
    return undefined;
  }
  if (fact.kind === "sequence") {
    return argument ?? pointerTo(headerOf(sizedType(fact.element) ?? I32));
  }
  const type = placeType(codegen, { node, key, fact, isAnnotated: true });
  recordArgument(type, argument);
  return type;
}

function lowerParameter(codegen: Codegen, source: ParamSource, taken: Set<string>): Field {
  const { node } = source;
  const type = paramType(codegen, source) ?? unsupportedParameter(codegen, node) ?? U8;
  const name = isIdentifier(node.name)
    ? `v_${cIdentifier(node.name.text)}`
    : claimName(taken, "v_param");
  return { name, type };
}

function returnType(codegen: Codegen, node: FunctionNode, key: string): CType {
  const returned = returnedArray(codegen.analysis, node);
  if (returned?.kind === "pointer") {
    return pointerTo(headerOf(describePointer(codegen, node).element));
  }
  const isElsewhere = returned !== undefined || returnsResponse(codegen.analysis.project, node);
  return isElsewhere ? VOID : valueType(codegen, node, key);
}

function valueType(codegen: Codegen, node: FunctionNode, key: string): CType {
  const { project, reporter } = codegen.analysis;
  const fact = project.facts.ofFunction.get(node)?.returns ?? VOID;
  const isAnnotated = node.type !== undefined;
  const type = placeType(codegen, { node, key, fact, isAnnotated });
  if (type === undefined) {
    const text = fact.kind === "unsupported" ? fact.text : fact.kind;
    const message = `the return type \`${text}\` has no fixed-size C layout`;
    reporter.error(node, "UNSUPPORTED", message);
  }
  return type ?? VOID;
}

export function declaredName(node: FunctionNode): string | undefined {
  if (isFunctionDeclaration(node)) {
    return node.name?.text;
  }
  const { parent } = node;
  return isVariableDeclaration(parent) && isIdentifier(parent.name) ? parent.name.text : undefined;
}

/** What the array parameters point to. */
function arrayParams(
  codegen: Codegen,
  { parameters }: FunctionNode,
  params: readonly Field[],
  owner: string,
): ReadonlyMap<Node, ArrayParam> {
  const entries = [...parameters].flatMap((node, index) => {
    const { name = "", type } = params[index] ?? {};
    const element = type && headerElement(type);
    if (element === undefined) {
      return [];
    }
    const { analysis } = codegen;
    const param: ArrayParam = {
      storage: "param",
      name: node.name.getText(),
      code: `${owner}${name}`,
      element: withLog(element),
      isReadonly: isReadonlySource(analysis, node),
      isHeap: canBeOnHeap(analysis, node),
      isObserved: analysis.observed.has(node),
    };
    return [[node, param] as const];
  });
  return new Map(entries);
}

function outParam({ analysis }: Codegen, element: CType, owner: string): OutParam {
  const name = "out";
  return {
    field: { name, type: pointerTo(headerOf(element)) },
    array: {
      storage: "param",
      name,
      code: `${owner}${name}`,
      element: withLog(bare(element)),
      isReadonly: false,
      isHeap: hasHeapArrays(analysis),
      isObserved: false,
    },
  };
}

/** Everything that a call of the function passes. */
export function inputsOf({ connection, params, out }: FunctionUnit): readonly Field[] {
  return [
    ...(connection ? [connection] : []),
    ...params.filter(({ type }) => type.kind !== "void"),
    ...(out ? [out.field] : []),
  ];
}

/** The variable for the result of a function that chooses between arrays. */
function resultPointer(
  codegen: Codegen,
  node: FunctionNode,
  owner: string,
): ArrayParam | undefined {
  return returnedArray(codegen.analysis, node)?.kind === "pointer"
    ? { ...describePointer(codegen, node), storage: "param", code: `${owner}ret` }
    : undefined;
}

function createUnit(
  codegen: Codegen,
  node: FunctionNode,
  key: string,
  role: FunctionRole,
): FunctionUnit {
  const taken = new Set(
    [...node.parameters].flatMap(({ name }) =>
      isIdentifier(name) ? [`v_${cIdentifier(name.text)}`] : [],
    ),
  );
  const params = [...node.parameters].map((parameter, index) =>
    lowerParameter(codegen, { node: parameter, key, argument: role.args[index] }, taken),
  );
  const name = declaredName(node);
  const suspends = canSuspend(codegen.analysis, node);
  const isHandler = name === undefined && role.name !== undefined;
  const owner = suspends ? "f->" : "";
  const result = resultPointer(codegen, node, owner);
  return {
    node,
    key,
    cName: isHandler ? role.name : uniqueName(codegen, "fn", name ?? "anonymous"),
    suspends,
    ...connectionOf(codegen.analysis, node, suspends),
    params,
    arrayParams: arrayParams(codegen, node, params, owner),
    ...(role.out && { out: outParam(codegen, role.out, owner) }),
    ...(result && { result }),
    returns: isHandler ? VOID : returnType(codegen, node, key),
  };
}

/* ---- Bodies ---- */

/** Parameters that hold a value of their own; the others stand for an array. */
function valueParams({ params, node, suspends }: FunctionUnit): ReadonlyMap<Node, Expr> {
  const owner = suspends ? "f->" : "";
  const values = params.flatMap(({ name, type }, index) => {
    const declaration: Node | undefined = node.parameters[index];
    return declaration && type.kind !== "void" && headerElement(type) === undefined
      ? [[declaration, { code: `${owner}${name}`, type }] as const]
      : [];
  });
  return new Map(values);
}

/** Frames are used again without being cleared. */
function resultResets({ suspends, result }: FunctionUnit): string[] {
  return suspends && result?.isHeap === true ? [`${result.code} = NULL;`] : [];
}

export function createScope(codegen: Codegen, unit?: FunctionUnit): FunctionScope {
  return {
    codegen,
    ...(unit && { unit }),
    locals: new Map(unit && valueParams(unit)),
    localNames: new Set(unit?.params.map(({ name }) => name)),
    lines: [],
    temporaries: [],
    frameFields: [],
    resets: unit ? resultResets(unit) : [],
    awaited: new Map(),
    suspensions: [],
    breakTargets: [],
    callbacks: [],
    regions: [],
    views: new Map(),
    expected: new Map(),
  };
}

function isReassigned({ project }: Analysis, body: Node, declaration: Node): boolean {
  return descendants(body).some((node) => {
    const target = writtenTarget(node);
    const binding = target && isIdentifier(target) ? resolveBinding(project, target) : undefined;
    return binding?.kind === "declaration" && binding.node === declaration;
  });
}

/** Callers keep what they pass, so a parameter that gets another value needs its own variable. */
function ownParameters(scope: FunctionScope, { parameters }: FunctionNode, body: Node): void {
  for (const parameter of parameters) {
    const { name } = parameter;
    const passed = scope.locals.get(parameter);
    if (
      passed !== undefined &&
      isIdentifier(name) &&
      countsUsers(scope.codegen.analysis, passed.type) &&
      isReassigned(scope.codegen.analysis, body, parameter)
    ) {
      defineLocal(scope, name, passed.type, passed.code);
    }
  }
}

/** Unpacks destructured object parameters into local bindings. */
function unpackParameters(scope: FunctionScope, { parameters }: FunctionNode): void {
  for (const parameter of parameters) {
    const passed = scope.locals.get(parameter);
    if (passed !== undefined && isObjectBindingPattern(parameter.name)) {
      const { name } = parameter;
      inRegion(scope, "statement", parameter, () => lowerPattern(scope, name, () => passed));
    }
  }
}

function lowerBodyOf(scope: FunctionScope, unit: FunctionUnit, body: Node): void {
  const { node, returns, suspends } = unit;
  if (isBlock(body)) {
    lowerBody(scope, body);
  } else if (returnsResponse(scope.codegen.analysis.project, node)) {
    lowerReturnValue(scope, body);
  } else if (returns.kind === "void" && !suspends && !returnsArray(scope)) {
    lowerEffect(scope, body);
  } else {
    lowerReturnValue(scope, body);
  }
}

function lowerFunctionBody(scope: FunctionScope, unit: FunctionUnit): void {
  const { body } = unit.node;
  if (body !== undefined) {
    inRegion(scope, "block", body, () => {
      unpackParameters(scope, unit.node);
      ownParameters(scope, unit.node, body);
      lowerBodyOf(scope, unit, body);
    });
  }
}

function frameType(scope: FunctionScope, unit: FunctionUnit): StructType {
  const { cName, returns } = unit;
  const awaited = [...scope.awaited].map(([name, type]): Field => ({ name, type }));
  const fields: Field[] = [
    ...inputsOf(unit),
    ...scope.frameFields,
    ...(returns.kind === "void" ? [] : [{ name: "ret", type: returns }]),
    ...(awaited.length === 0
      ? []
      : [{ name: "await", type: { kind: "union", fields: awaited } } as const]),
    { name: "state", type: U8 },
  ];
  return {
    kind: "struct",
    role: "record",
    name: `frame_${cName}_t`,
    fields: byAlignment(scope.codegen.analysis.project.board.hal, fields),
  };
}

/** Whether the function can end without a `return`, and so with `undefined`. */
function isOpen({ lines }: FunctionScope, { returns }: FunctionUnit): boolean {
  return returns.kind !== "void" && lines.at(-1)?.startsWith("return ") !== true;
}

function lowerSuspending(scope: FunctionScope, unit: FunctionUnit): LoweredFunction {
  const frame = frameType(scope, unit);
  if (scope.suspensions.length > MAX_STATES) {
    const message = `a function can \`await\` at most ${MAX_STATES} times; split it up`;
    scope.codegen.analysis.reporter.error(unit.node, "LIMIT_EXCEEDED", message);
  }
  const body = [
    `${frame.name} *f = raw;`,
    ...(unit.connection ? [CONNECTION_OF_SLOT, "(void)conn;"] : []),
    ...scope.temporaries,
    ...(scope.suspensions.length === 0 ? ["(void)ctx;"] : []),
    "switch (f->state) {",
    "case 0:;",
    ...scope.resets,
    ...scope.lines,
    ...(isOpen(scope, unit) ? [`f->ret = ${zeroOf(scope.codegen, unit.returns)};`] : []),
    "}",
    "return PANIO_POLL_READY;",
  ];
  return { unit, body, frame };
}

function lowerPlain(scope: FunctionScope, unit: FunctionUnit): LoweredFunction {
  const unused = inputsOf(unit).map(({ name }) => `(void)${name};`);
  const end = isOpen(scope, unit) ? [`return ${zeroOf(scope.codegen, unit.returns)};`] : [];
  return { unit, body: [...unused, ...scope.temporaries, ...scope.lines, ...end] };
}

/**
 * The C function for a TypeScript function and the given types of arguments; lowered when it is first
 * referenced.
 */
export function unitOf(
  codegen: Codegen,
  node: FunctionNode,
  role: FunctionRole = { args: [] },
): FunctionUnit {
  const key = unitKey(codegen, node, role);
  const known = findUnit(codegen.units, node, key);
  if (known !== undefined) {
    return known;
  }
  const unit = createUnit(codegen, node, key, role);
  saveUnit(codegen.units, node, key, unit);
  const scope = createScope(codegen, unit);
  lowerFunctionBody(scope, unit);
  const lower = unit.suspends ? lowerSuspending : lowerPlain;
  codegen.functions.set(unit, lower(scope, unit));
  return unit;
}
