import { type CallExpression, type Node, isArrowFunction, isBlock } from "tsrs/ast";

import { recordProperty, resolveRef } from "../analysis/refs.ts";
import { unwrap } from "../ast.ts";
import { BOOL, VOID, resultOf } from "../ctypes.ts";
import type { Expr, FunctionScope } from "../types.ts";
import { DONE, suspensionPoint } from "./await.ts";
import { lowerWait } from "./durations.ts";
import { lowerCondition } from "./expressions.ts";
import { testInRegion } from "./regions.ts";
import { INVALID, symbolName, temporary } from "./values.ts";

/** What a call of `until` waits for. */
interface Wait {
  readonly condition: Node;
  readonly timeout: Node | undefined;
}

function reject({ codegen }: FunctionScope, call: CallExpression, message: string): undefined {
  codegen.analysis.reporter.error(call, "CONDITION", message);
}

function timeoutOf({ codegen }: FunctionScope, options: Node | undefined): Node | undefined {
  const { analysis } = codegen;
  const record = options && resolveRef(analysis, options);
  return record?.kind === "record" ? recordProperty(record.node, "timeout", analysis) : undefined;
}

/** The condition, which is checked where it is written. */
function conditionAt(scope: FunctionScope, call: CallExpression): Node | undefined {
  const [first] = call.arguments;
  const test = first && unwrap(first);
  if (test === undefined || !isArrowFunction(test) || isBlock(test.body)) {
    const message =
      "write the condition in place, as one expression: `program.until(() => state.go)`";
    return reject(scope, call, message);
  }
  if (test.parameters.length > 0) {
    const message = "nothing passes arguments to a condition; leave its parameters out";
    return reject(scope, call, message);
  }
  return scope.codegen.analysis.project.facts.conditions.has(test)
    ? test.body
    : reject(scope, call, "call it as `program.until(...)`, not by another name");
}

function waitAt(scope: FunctionScope, call: CallExpression): Wait | undefined {
  const [, options] = call.arguments;
  const condition = conditionAt(scope, call);
  if (condition === undefined) {
    return undefined;
  }
  const timeout = timeoutOf(scope, options);
  return options !== undefined && timeout === undefined
    ? reject(scope, call, "write the options in place: `{ timeout: ms(500) }`")
    : { condition, timeout };
}

/** Waits until the condition holds. Without a time limit there is no result. */
export function awaitUntil(scope: FunctionScope, call: CallExpression): Expr {
  const wait = waitAt(scope, call);
  if (wait === undefined) {
    return INVALID;
  }
  const { condition, timeout } = wait;
  if (timeout !== undefined) {
    const limit = lowerWait(scope, timeout);
    scope.lines.push(`panio_rt_sleep_ms(ctx->rt, ctx->task_id, ${limit});`);
  }
  scope.lines.push("panio_rt_wait(ctx);");
  const resume = suspensionPoint(scope, call);
  scope.lines.push("return PANIO_POLL_PENDING;", resume);
  const isMet = testInRegion(scope, condition, () => lowerCondition(scope, condition));
  return timeout === undefined ? waitForever(scope, isMet) : waitInTime(scope, isMet);
}

function waitForever(scope: FunctionScope, isMet: string): Expr {
  scope.lines.push(`if (!panio_rt_until(ctx, ${isMet})) return PANIO_POLL_PENDING;`);
  return DONE;
}

function waitInTime(scope: FunctionScope, isMet: string): Expr {
  const { codegen } = scope;
  const inTime = temporary(scope, "in_time", BOOL);
  const type = resultOf(codegen.analysis.project.structs, VOID);
  const error = symbolName(codegen, "timeout");
  scope.lines.push(
    `if (!panio_rt_until_due(ctx, ${isMet}, &${inTime})) return PANIO_POLL_PENDING;`,
  );
  return { code: `(${type.name}){.ok = ${inTime}, .error = ${error}}`, type };
}
