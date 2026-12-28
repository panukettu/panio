import type { CallExpression, Node, ParameterDeclaration } from "typescript/ast";

import { arraySource } from "../analysis/arrays.ts";
import { arrayCallAt } from "../analysis/callbacks.ts";
import { evaluate, isPure } from "../analysis/constants.ts";
import { isHeldRead } from "../analysis/held.ts";
import { registrationMethod } from "../analysis/program.ts";
import { boundChar } from "../analysis/radios.ts";
import { resolveRef } from "../analysis/refs.ts";
import { returnedArray } from "../analysis/results.ts";
import { unwrap } from "../ast.ts";
import {
  BOOL,
  DURATION,
  F32,
  I32,
  U16,
  U32,
  U8,
  VOID,
  intOf,
  intRange,
  isIntName,
  isNumeric,
  isScalar,
  spell,
  valueType,
  headerElement,
  arrayPointer,
} from "../ctypes.ts";
import type {
  Codegen,
  ArrayView,
  CType,
  Captured,
  ChannelInstance,
  Expr,
  FunctionNode,
  FunctionScope,
  FunctionUnit,
  InstanceRef,
  IntName,
  MemberRef,
  Ref,
  ScalarType,
  SizedIntName,
  StructType,
} from "../types.ts";
import { restart, slotOf } from "./arrays.ts";
import { channelLength, channelOf, receivedType } from "./channels.ts";
import { lowerCanvasCall, lowerDeviceCall } from "./devices.ts";
import {
  arrayArgument,
  arrayView,
  connectArrays,
  passArray,
  pointerOf,
  rewind,
} from "./elements.ts";
import { lowerAs, lowerExpression } from "./expressions.ts";
import { unitOf } from "./functions.ts";
import { lowerDeepSleep, lowerJpeg, lowerWakeReason } from "./hal-builtins.ts";
import { connectionArgument, connectionCall, isLookup } from "./http.ts";
import { ownValue } from "./managed.ts";
import { lowerMath } from "./math.ts";
import { returnsOptional, lowerArrayCall } from "./methods.ts";
import { commonNumber } from "./numbers.ts";
import { lowerPresent } from "./optionals.ts";
import { checkOperandOrder } from "./order.ts";
import { isPromiseCall } from "./promises.ts";
import { lowerCharCall } from "./radios.ts";
import { lowerLog } from "./text.ts";
import { INVALID, capture, cast, coerce, fail, floatLiteral, temporary, use } from "./values.ts";

type BuiltinCall = (scope: FunctionScope, node: CallExpression, args: readonly Node[]) => Expr;

/* ---- Builtins ---- */

/** Whole milliseconds, rounded up, in `count` units of `unitUs` microseconds. */
function toMs(codegen: Codegen, count: string, unitUs: number): string {
  if (unitUs < 1000) {
    return `${use(codegen, "panio_us_to_ms")}(${count})`;
  }
  return unitUs === 1000 ? count : `(${count} * ${unitUs / 1000}u)`;
}

function lowerDuration(unitUs: number): BuiltinCall {
  return (scope, node, [argument = node]) => {
    const count = lowerExpression(scope, argument);
    if (!isNumeric(count.type)) {
      return fail(scope, argument, "a duration needs a number");
    }
    if (isScalar(count.type, "f32")) {
      const ceil = use(scope.codegen, "panio_ceil_i32");
      const ms = { code: `${ceil}(${count.code} * ${floatLiteral(unitUs / 1000)})`, type: I32 };
      return { code: saturate(scope, ms, "u32"), type: DURATION };
    }
    return { code: toMs(scope.codegen, saturate(scope, count, "u32"), unitUs), type: DURATION };
  };
}

type Saturation = (scope: FunctionScope, value: Expr, target: SizedIntName) => string;

const saturateUnsigned: Saturation = ({ codegen }, value, target) => {
  const [, max] = intRange(target);
  return `(${spellInt(target)})${use(codegen, "panio_min_u32")}(${value.code}, UINT32_C(${max}))`;
};

const saturateWide: Saturation = ({ codegen }, value, target) => {
  const [min, max] = intRange(target);
  const clamp = use(codegen, "panio_clamp_i64");
  return `(${spellInt(target)})${clamp}(${value.code}, INT64_C(${min}), INT64_C(${max}))`;
};

const saturateSigned: Saturation = ({ codegen }, value, target) => {
  const whole = isScalar(value.type, "f32")
    ? `${use(codegen, "panio_trunc_i32")}(${value.code})`
    : cast(value, I32);
  if (target === "i32") {
    return whole;
  }
  if (target === "u32") {
    return `(uint32_t)${use(codegen, "panio_max_i32")}(${whole}, 0)`;
  }
  const [min, max] = intRange(target);
  return `(${spellInt(target)})${use(codegen, "panio_clamp_i32")}(${whole}, ${min}, ${max})`;
};

const SATURATIONS: Partial<Record<IntName, Saturation>> = {
  u32: saturateUnsigned,
  i33: saturateWide,
  i64: saturateWide,
};

/** The nearest value that `target` holds. */
export function saturate(scope: FunctionScope, value: Expr, target: SizedIntName): string {
  const name = intOf(value.type);
  if (name === target) {
    return value.code;
  }
  const lower = (name && SATURATIONS[name]) ?? saturateSigned;
  return lower(scope, value, target);
}

function spellInt(name: SizedIntName): string {
  return spell({ kind: "scalar", name });
}

function lowerSaturation(target: SizedIntName): BuiltinCall {
  return (scope, node, [argument = node]) => {
    const value = lowerExpression(scope, argument);
    const type: CType = { kind: "scalar", name: target };
    if (!isNumeric(value.type)) {
      return fail(scope, argument, "only numbers can be converted");
    }
    if (target === "u32" && isScalar(value.type, "f32")) {
      return { code: `${use(scope.codegen, "panio_trunc_u32")}(${value.code})`, type };
    }
    return { code: saturate(scope, value, target), type };
  };
}

function lowerResultTest(isOk: boolean): BuiltinCall {
  return (scope, node, [argument = node]) => {
    const { code, type } = lowerExpression(scope, argument);
    return type.kind === "struct" && type.role === "result"
      ? { code: `${isOk ? "" : "!"}${code}.ok`, type: BOOL }
      : fail(scope, argument, "expected a `Result`");
  };
}

function lowerRgb565(scope: FunctionScope, node: CallExpression, args: readonly Node[]): Expr {
  checkOperandOrder(scope, node, args);
  const channels = args.map((argument) => lowerAs(scope, argument, U8));
  return { code: `${use(scope.codegen, "panio_rgb565")}(${channels.join(", ")})`, type: U16 };
}

/** Fractions such as `0.1 + 0.2` and `0.3` can be the same `f32`. */
function checkLimits(
  { codegen }: FunctionScope,
  node: Node,
  type: ScalarType,
  [, low, high]: readonly Expr[],
): void {
  const [min, max] = [low?.constant, high?.constant];
  if (typeof min !== "number" || typeof max !== "number") {
    return;
  }
  const isSwapped = type.name === "f32" ? Math.fround(min) > Math.fround(max) : min > max;
  if (isSwapped) {
    const message = `\`clamp\` takes the minimum before the maximum, but ${min} is larger than ${max}`;
    codegen.analysis.reporter.error(node, "NUMBER_RANGE", message);
  }
}

function lowerClamp(scope: FunctionScope, node: CallExpression, args: readonly Node[]): Expr {
  checkOperandOrder(scope, node, args);
  const values = args.map((argument) => lowerExpression(scope, argument));
  if (!values.every(({ type }) => isNumeric(type))) {
    return fail(scope, node, "only numbers can be clamped");
  }
  const type = commonNumber(values);
  checkLimits(scope, args[1] ?? node, type, values);
  const helper = use(scope.codegen, `panio_clamp_${type.name === "i33" ? "i64" : type.name}`);
  return { code: `${helper}(${values.map((value) => cast(value, type)).join(", ")})`, type };
}

function lowerMapRange(scope: FunctionScope, node: CallExpression, args: readonly Node[]): Expr {
  checkOperandOrder(scope, node, args);
  const values = args.map((argument) => lowerAs(scope, argument, F32));
  return { code: `${use(scope.codegen, "panio_map_range")}(${values.join(", ")})`, type: F32 };
}

function untypedResult(scope: FunctionScope, node: CallExpression): Expr {
  return fail(scope, node, "declare the type of this `Result`, e.g. as the return type");
}

const BUILTINS: Readonly<Record<string, BuiltinCall>> = {
  log: lowerLog,
  now: () => ({ code: "panio_hal_now_ms()", type: U32 }),
  nowUs: () => ({ code: "panio_hal_now_us()", type: U32 }),
  clamp: lowerClamp,
  mapRange: lowerMapRange,
  us: lowerDuration(1),
  ms: lowerDuration(1000),
  sec: lowerDuration(1_000_000),
  isOk: lowerResultTest(true),
  isErr: lowerResultTest(false),
  rgb565: lowerRgb565,
  wakeReason: lowerWakeReason,
  deepSleep: lowerDeepSleep,
  decodeJpegToCanvas: lowerJpeg,
  ok: untypedResult,
  err: untypedResult,
  asF32: (scope, node, [argument = node]) => {
    const value = lowerExpression(scope, argument);
    return isNumeric(value.type)
      ? { code: cast(value, F32), type: F32 }
      : fail(scope, argument, "only numbers can be converted");
  },
};

function builtinCall(name: string): BuiltinCall | undefined {
  const integer = name.slice(2).toLowerCase();
  if (name.startsWith("as") && isIntName(integer)) {
    return lowerSaturation(integer);
  }
  return Object.hasOwn(BUILTINS, name) ? BUILTINS[name] : undefined;
}

const RESULT_FIELDS: Readonly<Record<string, string>> = { ok: "value", err: "error" };

/** `ok(...)` and `err(...)` where the `Result` type is known. */
export function lowerResultCall(
  scope: FunctionScope,
  node: CallExpression,
  type: StructType,
): string | undefined {
  const callee = resolveRef(scope.codegen.analysis, node.expression);
  const [argument] = node.arguments;
  const name = callee?.kind === "builtin" ? RESULT_FIELDS[callee.name] : undefined;
  if (name === undefined || type.role !== "result" || argument === undefined) {
    return undefined;
  }
  const field = type.fields.find((candidate) => candidate.name === name);
  const value = field ? `, .${name} = ${lowerAs(scope, argument, field.type)}` : "";
  return `(${type.name}){.ok = ${name === "value"}${value}}`;
}

/* ---- User functions ---- */

/** What a parameter gets: an argument, or else its default value. */
interface Argument {
  readonly parameter: ParameterDeclaration;
  readonly node: Node | undefined;
  /** Set for a plain number next to an array, which decides what copy of the function is called. */
  readonly number?: Captured<Expr>;
  /** Set for an array out of another value, whose type decides the same. */
  readonly array?: Captured<ArrayView | undefined>;
}

/** The copy of a function for one call, and the C code of everything that it gets. */
export interface PreparedCall {
  readonly unit: FunctionUnit;
  readonly args: readonly string[];
}

function argumentsOf(
  scope: FunctionScope,
  call: CallExpression,
  callee: FunctionNode,
): readonly Argument[] {
  const { analysis } = scope.codegen;
  const { ofNode } = analysis.project.facts;
  const { parameters } = callee;
  const hasArray =
    returnedArray(analysis, callee)?.kind === "new" ||
    parameters.some(({ name }) => ofNode.get(name)?.kind === "sequence");
  return parameters.map((parameter, index) => {
    const node = call.arguments[index] ?? parameter.initializer;
    if (node === undefined) {
      return { parameter, node };
    }
    if (isHeldRead(analysis, unwrap(node))) {
      return { parameter, node, array: capture(scope, () => arrayView(scope, node)) };
    }
    return hasArray && ofNode.get(parameter.name)?.kind === "number"
      ? { parameter, node, number: capture(scope, () => lowerExpression(scope, node)) }
      : { parameter, node };
  });
}

/** Integers share one copy; a fraction in it would turn the arrays of all its callers into `f32`. */
function specializingType(
  scope: FunctionScope,
  { parameter, node, number, array }: Argument,
): CType | undefined {
  if (array !== undefined) {
    return array.value && arrayPointer(array.value.element);
  }
  if (number !== undefined) {
    return isScalar(number.value.type, "f32") ? F32 : undefined;
  }
  return node && arrayArgument(scope, parameter, node);
}

/** Whether a missing argument stands for a value that the caller has to compute. */
function computesDefault(
  { codegen }: FunctionScope,
  call: CallExpression,
  { parameters }: FunctionNode,
): boolean {
  return parameters
    .slice(call.arguments.length)
    .some(
      ({ initializer }) =>
        initializer !== undefined && evaluate(codegen.analysis, initializer) === undefined,
    );
}

function lowerArgument(
  scope: FunctionScope,
  { parameter, node, number, array: held }: Argument,
  { arrayParams }: FunctionUnit,
  type: CType,
): string {
  scope.lines.push(...(held?.setup ?? []));
  if (node === undefined) {
    return `(${spell(type)}){.some = false}`;
  }
  const array = arrayParams.get(parameter);
  if (array !== undefined) {
    return passArray(scope, node, array, held?.value);
  }
  if (number === undefined) {
    return lowerAs(scope, node, type);
  }
  scope.lines.push(...number.setup);
  return coerce(scope, node, number.value, type);
}

/** Whether an argument needs statements for its array, which run before the call. */
function runsArray({ codegen: { analysis } }: FunctionScope, node: Node): boolean {
  return arraySource(resolveRef(analysis, node)) !== undefined && !isPure(analysis, node);
}

/** Evaluates an argument before those that need statements. */
function storeArgument(
  scope: FunctionScope,
  { node }: Argument,
  type: CType,
  code: string,
): string {
  const isConstant = node === undefined || evaluate(scope.codegen.analysis, node) !== undefined;
  if (isConstant || type.kind === "pointer") {
    return code;
  }
  const name = temporary(scope, "argument", valueType(type));
  scope.lines.push(`${name} = ${code};`);
  return name;
}

/** Prepares the room for a result, whose length the function that fills it sets itself. */
function prepareSlot(scope: FunctionScope, call: CallExpression, slot: ArrayView): void {
  if (slot.storage === "frame" || (slot.storage === "param" && slot.isSlot)) {
    restart(scope, call, slot);
  } else {
    scope.lines.push(...rewind(slot));
  }
}

/** The room for the array that a call results in, if it is a new one. */
function resultSlot(
  scope: FunctionScope,
  call: CallExpression,
  node: FunctionNode,
): ArrayView | undefined {
  const isNew = returnedArray(scope.codegen.analysis, node)?.kind === "new";
  const slot = isNew ? slotOf(scope, call) : undefined;
  if (slot !== undefined) {
    prepareSlot(scope, call, slot);
  }
  return slot;
}

/** Passes the room for the result, which has to hold what the function puts there. */
function passSlot(scope: FunctionScope, { out }: FunctionUnit, slot: ArrayView): string {
  if (out !== undefined) {
    connectArrays(scope, slot, out.array);
  }
  return pointerOf(slot);
}

export function prepareCall(
  scope: FunctionScope,
  call: CallExpression,
  node: FunctionNode,
): PreparedCall {
  const runsArrays = call.arguments.some((argument) => runsArray(scope, argument));
  if (!runsArrays) {
    checkOperandOrder(scope, call, [...call.arguments]);
  }
  const slot = resultSlot(scope, call, node);
  const values = argumentsOf(scope, call, node);
  const args = values.map((value) => specializingType(scope, value));
  const unit = unitOf(scope.codegen, node, { args, ...(slot && { out: slot.element }) });
  const isStored = runsArrays || computesDefault(scope, call, node);
  const codes = values.flatMap((value, index) => {
    const type = unit.params[index]?.type ?? VOID;
    if (type.kind === "void") {
      return [];
    }
    const code = lowerArgument(scope, value, unit, type);
    return [isStored ? storeArgument(scope, value, type, code) : code];
  });
  const room = slot === undefined ? [] : [passSlot(scope, unit, slot)];
  return { unit, args: [...connectionArgument(scope, call, unit), ...codes, ...room] };
}

export function callFunction({ unit, args }: PreparedCall): Expr {
  return { code: `${unit.cName}(${args.join(", ")})`, type: valueType(unit.returns) };
}

/** What a call gives belongs to the statement around it; arrays get a variable of their own. */
export function calledValue(scope: FunctionScope, value: Expr): Expr {
  return headerElement(value.type) === undefined ? ownValue(scope, value) : value;
}

/* ---- Channels ---- */

function lowerSend(
  scope: FunctionScope,
  call: CallExpression,
  { cName, element }: ChannelInstance,
): Expr {
  const [argument = call] = call.arguments;
  const value = lowerAs(scope, argument, element);
  return { code: `${cName}_try_send(&${cName}, NULL, ${value})`, type: BOOL };
}

function lowerChannelCall(
  scope: FunctionScope,
  call: CallExpression,
  { node }: InstanceRef,
  name: string,
): Expr {
  const channel = channelOf(scope.codegen, node);
  if (channel === undefined) {
    return INVALID;
  }
  const { cName, capacity } = channel;
  switch (name) {
    case "trySend": {
      return lowerSend(scope, call, channel);
    }
    case "tryRecv": {
      return { code: `${cName}_take(&${cName})`, type: receivedType(scope.codegen, channel) };
    }
    case "isFull": {
      return { code: `(${channelLength(channel).code} >= ${capacity})`, type: BOOL };
    }
    case "isEmpty": {
      return { code: `(${channelLength(channel).code} == 0)`, type: BOOL };
    }
    default: {
      return fail(scope, call, `\`Channel.${name}\` is not available on the device`);
    }
  }
}

/* ---- Dispatch ---- */

/** Calls on a part of a device: its `canvas`, or one of its `chars`. */
function lowerPartCall(
  scope: FunctionScope,
  call: CallExpression,
  part: MemberRef,
  name: string,
): Expr | undefined {
  const char = boundChar(scope.codegen.model.devices, part);
  if (char !== undefined) {
    return lowerCharCall(scope, call, char, name);
  }
  return part.name === "canvas" && part.owner.kind === "instance"
    ? lowerCanvasCall(scope, call, part.owner, name)
    : undefined;
}

function lowerMemberCall(
  scope: FunctionScope,
  call: CallExpression,
  { owner, name }: MemberRef,
): Expr {
  if (owner.kind === "global" && owner.name === "Math") {
    return lowerMath(scope, call, name);
  }
  if (owner.kind === "instance") {
    return owner.className === "Channel"
      ? lowerChannelCall(scope, call, owner, name)
      : lowerDeviceCall(scope, call, owner, name);
  }
  const lowered = owner.kind === "member" ? lowerPartCall(scope, call, owner, name) : undefined;
  return (
    lowered ?? fail(scope, call, `\`${call.expression.getText()}\` cannot be called on the device`)
  );
}

function rejectedCall(scope: FunctionScope, node: CallExpression): Expr | undefined {
  const { analysis } = scope.codegen;
  if (registrationMethod(analysis, node) !== undefined) {
    const message = "register tasks and handlers at module level, not inside functions";
    analysis.reporter.error(node, "PROGRAM_SHAPE", message);
    return INVALID;
  }
  if (isPromiseCall(analysis, node)) {
    const message = "this call returns a promise; `await` it or start it with `program.spawn`";
    analysis.reporter.error(node, "FLOATING_PROMISE", message);
    return INVALID;
  }
  return undefined;
}

function lowerCallee(scope: FunctionScope, node: CallExpression, callee: Ref): Expr | undefined {
  switch (callee.kind) {
    case "function": {
      return calledValue(scope, callFunction(prepareCall(scope, node, callee.node)));
    }
    case "member": {
      return lowerMemberCall(scope, node, callee);
    }
    case "builtin": {
      return builtinCall(callee.name)?.(scope, node, [...node.arguments]);
    }
    default: {
      return undefined;
    }
  }
}

export function lowerCall(scope: FunctionScope, node: CallExpression): Expr {
  const rejected = rejectedCall(scope, node);
  if (rejected !== undefined) {
    return rejected;
  }
  const request = isLookup(scope.codegen.analysis, node)
    ? lowerPresent(scope, node)
    : connectionCall(scope, node);
  if (request !== undefined) {
    return request;
  }
  const array = arrayCallAt(scope.codegen.analysis.project, node);
  if (array !== undefined) {
    return returnsOptional(scope, node)
      ? lowerPresent(scope, node)
      : lowerArrayCall(scope, node, array.method);
  }
  const callee = resolveRef(scope.codegen.analysis, node.expression);
  const lowered = callee && lowerCallee(scope, node, callee);
  return (
    lowered ?? fail(scope, node, `\`${node.expression.getText()}\` cannot be called on the device`)
  );
}
