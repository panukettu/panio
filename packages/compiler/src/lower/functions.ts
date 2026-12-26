import {
  type Node,
  type ParameterDeclaration,
  isBlock,
  isFunctionDeclaration,
  isIdentifier,
  isVariableDeclaration,
} from "typescript/ast";

import { returnedArray } from "../analysis/results.ts";
import {
  I32,
  U8,
  VOID,
  bare,
  byAlignment,
  cIdentifier,
  headerElement,
  headerOf,
  pointerTo,
  sizedType,
  typeName,
} from "../ctypes.ts";
import type {
  ArrayParam,
  CType,
  Codegen,
  Field,
  FunctionNode,
  FunctionRole,
  FunctionScope,
  FunctionUnit,
  LoweredFunction,
  OutParam,
  StructType,
} from "../types.ts";
import { lowerEffect } from "./assignments.ts";
import { findUnit, saveUnit } from "./per-unit.ts";
import { canSuspend } from "./promises.ts";
import { returnsArray } from "./results.ts";
import { placeType } from "./sizes.ts";
import { lowerReturnValue, lowerStatement } from "./statements.ts";
import { uniqueName, zeroOf } from "./values.ts";

const MAX_STATES = 255;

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

function isPlainName({ name, dotDotDotToken }: ParameterDeclaration): boolean {
  return isIdentifier(name) && dotDotDotToken === undefined;
}

function unsupportedParameter(
  { analysis: { reporter } }: Codegen,
  node: ParameterDeclaration,
): undefined {
  const message = `\`${node.getText()}\` has no fixed-size C layout; refer to devices and channels by name`;
  reporter.error(
    node,
    "UNSUPPORTED",
    isPlainName(node) ? message : "parameters must be plain names",
  );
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

/** One C function has one element type, so arrays of another one get a copy of the function. */
function paramType(codegen: Codegen, { node, key, argument }: ParamSource): CType | undefined {
  const fact = codegen.analysis.project.facts.ofNode.get(node.name);
  if (!isPlainName(node) || fact === undefined) {
    return undefined;
  }
  if (fact.kind === "sequence") {
    return argument ?? pointerTo(headerOf(sizedType(fact.element) ?? I32));
  }
  const type = placeType(codegen, { node, key, fact, isAnnotated: true });
  recordArgument(type, argument);
  return type;
}

function lowerParameter(codegen: Codegen, source: ParamSource): Field {
  const { node } = source;
  const type = paramType(codegen, source) ?? unsupportedParameter(codegen, node) ?? U8;
  return { name: `v_${cIdentifier(node.name.getText())}`, type };
}

function returnType(codegen: Codegen, node: FunctionNode, key: string): CType {
  const { project, reporter } = codegen.analysis;
  if (returnedArray(codegen.analysis, node) !== undefined) {
    return VOID;
  }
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

/** Writes through a parameter count for the array of the caller. */
function loggedElement(element: CType): CType {
  return element.kind === "scalar" ? { ...element, log: { values: [] } } : element;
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
    const fact = codegen.analysis.project.facts.ofNode.get(node.name);
    const isReadonly = fact?.kind === "sequence" && fact.isReadonly;
    const code = `${owner}${name}`;
    const place = loggedElement(element);
    const text = node.name.getText();
    return [[node, { storage: "param", name: text, code, element: place, isReadonly }] as const];
  });
  return new Map(entries);
}

function outParam(element: CType, owner: string): OutParam {
  const name = "out";
  const code = `${owner}${name}`;
  const place = loggedElement(bare(element));
  return {
    field: { name, type: pointerTo(headerOf(element)) },
    array: { storage: "param", name, code, element: place, isReadonly: false },
  };
}

/** Everything that a call of the function passes. */
export function inputsOf({ params, out }: FunctionUnit): readonly Field[] {
  return out === undefined ? params : [...params, out.field];
}

function createUnit(
  codegen: Codegen,
  node: FunctionNode,
  key: string,
  role: FunctionRole,
): FunctionUnit {
  const params = [...node.parameters].map((parameter, index) =>
    lowerParameter(codegen, { node: parameter, key, argument: role.args[index] }),
  );
  const name = declaredName(node);
  const suspends = canSuspend(codegen.analysis, node);
  const isHandler = name === undefined && role.name !== undefined;
  const owner = suspends ? "f->" : "";
  return {
    node,
    key,
    cName: isHandler ? role.name : uniqueName(codegen, "fn", name ?? "anonymous"),
    suspends,
    params,
    arrayParams: arrayParams(codegen, node, params, owner),
    ...(role.out && { out: outParam(role.out, owner) }),
    returns: isHandler ? VOID : returnType(codegen, node, key),
  };
}

/* ---- Bodies ---- */

export function createScope(codegen: Codegen, unit?: FunctionUnit): FunctionScope {
  const params = unit?.params ?? [];
  const owner = unit?.suspends === true ? "f->" : "";
  const locals = params.flatMap(({ name, type }, index) => {
    const declaration: Node | undefined = unit?.node.parameters[index];
    return declaration && type.kind !== "pointer"
      ? [[declaration, { code: `${owner}${name}`, type }] as const]
      : [];
  });
  return {
    codegen,
    ...(unit && { unit }),
    locals: new Map(locals),
    localNames: new Set(params.map(({ name }) => name)),
    lines: [],
    temporaries: [],
    frameFields: [],
    awaited: new Map(),
    suspensions: [],
    breakTargets: [],
    callbacks: [],
  };
}

function lowerFunctionBody(scope: FunctionScope, { node, returns, suspends }: FunctionUnit): void {
  const { body } = node;
  if (body === undefined) {
    return;
  }
  if (isBlock(body)) {
    for (const statement of body.statements) {
      lowerStatement(scope, statement);
    }
  } else if (returns.kind === "void" && !suspends && !returnsArray(scope)) {
    lowerEffect(scope, body);
  } else {
    lowerReturnValue(scope, body);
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
    ...scope.temporaries,
    ...(scope.suspensions.length === 0 ? ["(void)ctx;"] : []),
    "switch (f->state) {",
    "case 0:;",
    ...scope.lines,
    ...(isOpen(scope, unit) ? [`f->ret = ${zeroOf(unit.returns)};`] : []),
    "}",
    "return PANIO_POLL_READY;",
  ];
  return { unit, body, frame };
}

function lowerPlain(scope: FunctionScope, unit: FunctionUnit): LoweredFunction {
  const unused = inputsOf(unit).map(({ name }) => `(void)${name};`);
  const end = isOpen(scope, unit) ? [`return ${zeroOf(unit.returns)};`] : [];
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
