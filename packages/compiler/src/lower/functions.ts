import {
  type Node,
  type ParameterDeclaration,
  isBlock,
  isFunctionDeclaration,
  isIdentifier,
  isVariableDeclaration,
} from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { F32, U8, VOID, byAlignment, cIdentifier, sizedType } from "../ctypes.ts";
import type {
  CType,
  Codegen,
  Field,
  FunctionNode,
  FunctionScope,
  FunctionUnit,
  HandlerRole,
  LoweredFunction,
  StructType,
} from "../types.ts";
import { lowerEffect } from "./assignments.ts";
import { canSuspend } from "./promises.ts";
import { lowerReturnValue, lowerStatement, settleReturns } from "./statements.ts";
import { uniqueName, zeroOf } from "./values.ts";

const MAX_STATES = 255;

/* ---- Signatures ---- */

function paramType(
  { analysis }: Codegen,
  node: ParameterDeclaration,
  argument: CType | undefined,
): CType | undefined {
  const fact = analysis.project.facts.ofNode.get(node.name);
  if (fact?.kind !== "number") {
    return fact && sizedType(fact);
  }
  const initial = node.initializer && evaluate(analysis, node.initializer);
  const isFraction = typeof initial === "number" && !Number.isInteger(initial);
  return argument ?? (isFraction ? F32 : sizedType(fact));
}

function lowerParameter(
  codegen: Codegen,
  node: ParameterDeclaration,
  argument: CType | undefined,
): Field {
  const { reporter } = codegen.analysis;
  const type = paramType(codegen, node, argument);
  const isPlain = isIdentifier(node.name) && node.dotDotDotToken === undefined;
  if (!isPlain) {
    reporter.error(node, "UNSUPPORTED", "parameters must be plain names");
  } else if (type === undefined) {
    const message = `\`${node.getText()}\` has no fixed-size C layout; refer to devices, channels and arrays by name`;
    reporter.error(node, "UNSUPPORTED", message);
  }
  return { name: `v_${cIdentifier(node.name.getText())}`, type: type ?? U8 };
}

function returnType({ analysis }: Codegen, node: FunctionNode): CType {
  const fact = analysis.project.facts.ofFunction.get(node)?.returns ?? VOID;
  const type = sizedType(fact);
  if (type === undefined) {
    const text = fact.kind === "unsupported" ? fact.text : fact.kind;
    const message = `the return type \`${text}\` has no fixed-size C layout`;
    analysis.reporter.error(node, "UNSUPPORTED", message);
  }
  return type ?? VOID;
}

function declaredName(node: FunctionNode): string | undefined {
  if (isFunctionDeclaration(node)) {
    return node.name?.text;
  }
  const { parent } = node;
  return isVariableDeclaration(parent) && isIdentifier(parent.name) ? parent.name.text : undefined;
}

function createUnit(codegen: Codegen, node: FunctionNode, role?: HandlerRole): FunctionUnit {
  const name = declaredName(node);
  const isInline = name === undefined && role !== undefined;
  return {
    node,
    cName: isInline ? role.name : uniqueName(codegen, "fn", name ?? "anonymous"),
    suspends: canSuspend(codegen.analysis, node),
    params: [...node.parameters].map((parameter, index) =>
      lowerParameter(codegen, parameter, role?.args[index]),
    ),
    returns: isInline ? VOID : returnType(codegen, node),
  };
}

/* ---- Bodies ---- */

export function createScope(codegen: Codegen, unit?: FunctionUnit): FunctionScope {
  const params = unit?.params ?? [];
  const owner = unit?.suspends === true ? "f->" : "";
  const locals = params.flatMap(({ name, type }, index) => {
    const declaration: Node | undefined = unit?.node.parameters[index];
    return declaration ? [[declaration, { code: `${owner}${name}`, type }] as const] : [];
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
    returned: [],
    breakTargets: [],
  };
}

function lowerFunctionBody(scope: FunctionScope, { node, returns }: FunctionUnit): void {
  const { body } = node;
  if (body === undefined) {
    return;
  }
  if (isBlock(body)) {
    for (const statement of body.statements) {
      lowerStatement(scope, statement);
    }
  } else if (returns.kind === "void" && scope.unit?.suspends !== true) {
    lowerEffect(scope, body);
  } else {
    lowerReturnValue(scope, body);
  }
}

function frameType(scope: FunctionScope, { cName, params, returns }: FunctionUnit): StructType {
  const awaited = [...scope.awaited].map(([name, type]): Field => ({ name, type }));
  const fields: Field[] = [
    ...params,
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
    "}",
    "return PANIO_POLL_READY;",
  ];
  return { unit, body, frame };
}

function lowerPlain({ lines, temporaries }: FunctionScope, unit: FunctionUnit): LoweredFunction {
  const { params, returns } = unit;
  const isOpen = returns.kind !== "void" && lines.at(-1)?.startsWith("return ") !== true;
  const unused = params.map(({ name }) => `(void)${name};`);
  const end = isOpen ? [`return ${zeroOf(returns)};`] : [];
  return { unit, body: [...unused, ...temporaries, ...lines, ...end] };
}

/** The C function for a TypeScript function; lowered when it is first referenced. */
export function unitOf(codegen: Codegen, node: FunctionNode, role?: HandlerRole): FunctionUnit {
  const known = codegen.units.get(node);
  if (known !== undefined) {
    return known;
  }
  const draft = createUnit(codegen, node, role);
  codegen.units.set(node, draft);
  const scope = createScope(codegen, draft);
  lowerFunctionBody(scope, draft);
  const unit = settleReturns(scope, draft);
  codegen.units.set(node, unit);
  const lower = unit.suspends ? lowerSuspending : lowerPlain;
  codegen.functions.set(node, lower(scope, unit));
  return unit;
}
