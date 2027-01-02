import path from "node:path";

import {
  type CallExpression,
  type NewExpression,
  type Node,
  type ObjectLiteralExpression,
  type Statement,
  SyntaxKind,
  type VariableDeclaration,
  isBlock,
  isCallExpression,
  isComputedPropertyName,
  isExpressionStatement,
  isNewExpression,
  isObjectLiteralExpression,
  isReturnStatement,
  isVariableStatement,
} from "tsrs/ast";

import { descendants, isArrayNode, unwrap } from "../ast.ts";
import { F32, I32, STRING, cIdentifier, claimName, isIntName, isSlice } from "../ctypes.ts";
import type {
  Analysis,
  ButtonEvent,
  CheckedRegistration,
  Constant,
  Device,
  EdgeEvent,
  EventOrigin,
  FunctionNode,
  LinkEvent,
  Module,
  ProgramDevice,
  ProgramModel,
  Project,
  Ref,
  Registration,
  RegistrationBase,
  ScalarType,
  StateField,
  StateFieldBase,
  TypeFact,
} from "../types.ts";
import { arraySource, isConstantArray } from "./arrays.ts";
import { evaluate, isFloatConstant, isStaticVariable } from "./constants.ts";
import { buildDevice } from "./devices.ts";
import { persistedFields, saveDelay } from "./persist.ts";
import { boundChar, checkSingleRadios, checkSockets } from "./radios.ts";
import {
  type Entry,
  configValue,
  entryOf,
  programConfig,
  propertyKey,
  isUndefinedName,
  recordProperty,
  resolveInstance,
  resolveRef,
  statePath,
} from "./refs.ts";
import { buildRoutes } from "./routes.ts";
import { fieldSource, returnsPromise } from "./usage.ts";

type Draft = Omit<ProgramModel, "registrations" | "boot">;
/** What a registration can refer to, and the module-level statements before it. */
type Registering = Omit<ProgramModel, "registrations">;
type Registrar = (
  analysis: Analysis,
  model: Registering,
  call: CallExpression,
  handler: FunctionNode,
) => Registration | undefined;

const MAX_MS = 2_147_483_647;
const DEFAULT_PAUSE_MS = 100;
const BUTTON_EVENTS: readonly ButtonEvent[] = ["press", "release", "change", "longPress"];
const EDGE_EVENTS: readonly EdgeEvent[] = ["change", "rise", "fall"];
const LINK_EVENTS: readonly LinkEvent[] = ["connected", "disconnected"];

/** Statements that only declare things and produce no init code. */
const DECLARATIONS = new Set([
  SyntaxKind.ImportDeclaration,
  SyntaxKind.ExportDeclaration,
  SyntaxKind.InterfaceDeclaration,
  SyntaxKind.TypeAliasDeclaration,
  SyntaxKind.EnumDeclaration,
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.EmptyStatement,
]);

export function reportDuration({ reporter }: Analysis, node: Node): undefined {
  reporter.error(node, "DURATION_RANGE", `durations must be in 1..${MAX_MS} ms`);
}

/**
 * Milliseconds rounded up, or `undefined` after reporting an out-of-range duration. Zero is for the
 * callers to check: a UDP socket takes it, but nothing can wait for it.
 */
export function wholeMs(analysis: Analysis, node: Node, us: number): number | undefined {
  const ms = Math.ceil(us / 1000);
  return us === 0 || (us >= 1000 && ms <= MAX_MS) ? ms : reportDuration(analysis, node);
}

/* ---- State ---- */

const STATE_SCALARS: ReadonlySet<string> = new Set([
  "bool",
  "f32",
  "symbol",
  "string",
  "text",
  "view",
]);

/** The program never keeps a text of a request, so its strings end with a NUL. */
function storedScalar(type: ScalarType): ScalarType | undefined {
  if (isSlice(type)) {
    return STRING;
  }
  return isIntName(type.name) || STATE_SCALARS.has(type.name) ? type : undefined;
}

function stateType(
  fact: TypeFact | undefined,
  initial: Constant,
  isFloat: boolean,
): ScalarType | undefined {
  if (fact?.kind === "number") {
    return isFloat || !Number.isInteger(initial) ? F32 : I32;
  }
  return fact?.kind === "scalar" ? storedScalar(fact) : undefined;
}

function buildStateField(
  analysis: Analysis,
  name: string,
  entry: Entry,
  root: string,
): StateField | undefined {
  const base = { root, name, cName: cIdentifier(name.replaceAll(".", "_")), node: entry.node };
  const created = unwrap(entry.value);
  return isArrayNode(created)
    ? { ...base, kind: "array", array: created }
    : buildStateScalar(analysis, base, entry);
}

function stateEntry(analysis: Analysis, property: Node): readonly [Entry, string] | undefined {
  const entry = entryOf(property);
  const key = entry && propertyKey(entry.name, analysis);
  if (entry !== undefined && key !== undefined) {
    return [entry, key];
  }
  if (entry === undefined || !isComputedPropertyName(entry.name)) {
    analysis.reporter.error(property, "STATE_TYPE", "state fields must be listed individually");
  }
  return undefined;
}

/** The field that `property` is, or all fields of a group. */
function buildStateFields(
  analysis: Analysis,
  property: Node,
  group?: string,
  root?: string,
): readonly StateField[] {
  const found = stateEntry(analysis, property);
  if (found === undefined) {
    return [];
  }
  const [entry, key] = found;
  const name = statePath(group, key);
  const created = unwrap(entry.value);
  if (isObjectLiteralExpression(created)) {
    return created.properties.flatMap((member) =>
      buildStateFields(analysis, member, name, root ?? key),
    );
  }
  const field = buildStateField(analysis, name, entry, root ?? key);
  return field ? [field] : [];
}

function reportInitial(analysis: Analysis, value: Node): void {
  const { reporter } = analysis;
  const kind = resolveRef(analysis, value)?.kind;
  if (kind === "array" || kind === "record") {
    const created = kind === "array" ? "array" : "object";
    const message = `write the ${created} here; a variable would be a second name for the same ${created}`;
    reporter.error(value, "STATE_TYPE", message);
  } else {
    reporter.error(value, "NOT_CONSTANT", "initial state must be a compile-time constant");
  }
}

function buildStateScalar(
  analysis: Analysis,
  base: StateFieldBase,
  { name, value }: Entry,
): StateField | undefined {
  const { project, reporter } = analysis;
  const initial = evaluate(analysis, value);
  if (initial === undefined) {
    reportInitial(analysis, value);
    return undefined;
  }
  const type = stateType(project.facts.ofNode.get(name), initial, isFloatConstant(analysis, value));
  if (type === undefined) {
    const message = "state fields must be booleans, numbers, strings or arrays";
    reporter.error(base.node, "STATE_TYPE", message);
  }
  return type && { ...base, kind: "scalar", type, initial };
}

/** The object with the initial state. Without the error, a program would silently have no state. */
function stateLiteral(
  analysis: Analysis,
  program: NewExpression,
): ObjectLiteralExpression | undefined {
  const value = configValue(analysis, program, "state");
  const literal = programConfig(analysis, program, "state");
  if (value !== undefined && literal === undefined) {
    const message = "the initial state must be an object literal, or a `const` that holds one";
    analysis.reporter.error(value, "STATE_TYPE", message);
  }
  return literal;
}

function buildState(
  analysis: Analysis,
  program: NewExpression,
): Pick<ProgramModel, "state" | "persist" | "saveDelay"> {
  const properties = stateLiteral(analysis, program)?.properties ?? [];
  const fields = new Map<string, StateField>();
  const cNames = new Set<string>();
  for (const field of properties.flatMap((property) => buildStateFields(analysis, property))) {
    if (fields.has(field.name)) {
      const message = `another state field is called \`${field.name}\` too`;
      analysis.reporter.error(field.node, "STATE_TYPE", message);
    }
    fields.set(field.name, { ...field, cName: claimName(cNames, field.cName) });
  }
  return {
    state: fields,
    persist: persistedFields(analysis, program, fields),
    saveDelay: saveDelay(analysis, program),
  };
}

/* ---- Devices ---- */

function buildDeviceEntry(analysis: Analysis, property: Node): ProgramDevice | undefined {
  const entry = entryOf(property);
  const name = entry && propertyKey(entry.name, analysis);
  const ref = entry && resolveRef(analysis, entry.value);
  if (name === undefined || ref?.kind !== "instance") {
    const message = "devices must be listed as `name: new Device(...)`";
    analysis.reporter.error(property, "PROGRAM_SHAPE", message);
    return undefined;
  }
  return buildDevice(analysis, name, ref.className, ref.node);
}

function buildDevices(analysis: Analysis, node: NewExpression): Pick<Draft, "devices" | "http"> {
  const literal = programConfig(analysis, node, "devices");
  const devices = (literal?.properties ?? [])
    .map((property) => buildDeviceEntry(analysis, property))
    .filter((device) => device !== undefined);
  checkSingleRadios(analysis, devices);
  checkSockets(analysis, devices);
  const server = devices.find((device) => device.kind === "HttpServer");
  const drivers = devices.filter((device) => device.kind !== "HttpServer");
  return {
    devices: new Map(drivers.map((device) => [device.node, device])),
    http: buildRoutes(analysis, node, server),
  };
}

/* ---- Registrations ---- */

function linkOrigin(device: Device, name: string): EventOrigin | undefined {
  const event = LINK_EVENTS.find((candidate) => candidate === name);
  const hasLink = device.kind === "Wifi" || device.kind === "Ble";
  return event && hasLink ? { kind: "link", device, event } : undefined;
}

function deviceEvent(device: Device, name: string): EventOrigin | undefined {
  switch (device.kind) {
    case "Button": {
      const event = BUTTON_EVENTS.find((candidate) => candidate === name);
      return event && { kind: "button", device, event };
    }
    case "In": {
      const event = EDGE_EVENTS.find((candidate) => candidate === name);
      return event && { kind: "edge", device, event };
    }
    case "RotaryEncoder": {
      return name === "turn" ? { kind: "turn", device, event: name } : undefined;
    }
    default: {
      return linkOrigin(device, name);
    }
  }
}

function eventOrigin({ devices }: Draft, ref: Ref | undefined): EventOrigin | undefined {
  if (ref?.kind !== "member") {
    return undefined;
  }
  const { owner, name } = ref;
  const written = name === "write" ? boundChar(devices, owner) : undefined;
  if (written !== undefined) {
    return { kind: "write", ...written };
  }
  const device = owner.kind === "instance" ? devices.get(owner.node) : undefined;
  return device && deviceEvent(device, name);
}

function registerOn(
  analysis: Analysis,
  model: Draft,
  call: CallExpression,
  handler: FunctionNode,
): Registration | undefined {
  const [source] = call.arguments;
  const origin = source && eventOrigin(model, resolveRef(analysis, source));
  if (origin === undefined) {
    const message = "the event must be written as `program.devices.<device>.<event>`";
    analysis.reporter.error(source ?? call, "PROGRAM_SHAPE", message);
    return undefined;
  }
  if (origin.kind === "write" && !origin.char.write) {
    const message = `the central cannot write \`${origin.char.name}\`; give it \`write: true\``;
    analysis.reporter.error(source ?? call, "DEVICE_OPTION", message);
  }
  return { kind: "on", origin, handler, node: call };
}

function intervalMs(analysis: Analysis, interval: Node): number | undefined {
  const value = evaluate(analysis, interval);
  if (typeof value !== "object" || value.kind !== "duration") {
    const message = "the interval must be a compile-time constant such as `ms(500)`";
    analysis.reporter.error(interval, "NOT_CONSTANT", message);
    return undefined;
  }
  const { us } = value;
  return us === 0 ? reportDuration(analysis, interval) : wholeMs(analysis, interval, us);
}

function registerEvery(
  analysis: Analysis,
  _: Draft,
  call: CallExpression,
  handler: FunctionNode,
): Registration | undefined {
  const [interval = call] = call.arguments;
  const periodMs = intervalMs(analysis, interval);
  return periodMs === undefined ? undefined : { kind: "every", periodMs, handler, node: call };
}

/** The `interval` of the options for an async function. */
function pauseMs(analysis: Analysis, options: Node): number | undefined {
  if (isUndefinedName(analysis, options)) {
    return DEFAULT_PAUSE_MS;
  }
  const record = resolveRef(analysis, options);
  const isListed =
    record?.kind === "record" &&
    record.node.properties.every((property) =>
      propertyKey(entryOf(property)?.name ?? property, analysis),
    );
  if (!isListed) {
    const message = "write the options in place: `{ interval: ms(20) }`";
    analysis.reporter.error(options, "PROGRAM_SHAPE", message);
    return undefined;
  }
  const interval = recordProperty(record.node, "interval", analysis);
  return interval ? intervalMs(analysis, interval) : DEFAULT_PAUSE_MS;
}

/** Tells the functions apart that a `watch` or `when` runs as a task; `undefined` after an error. */
function checkedBase(
  analysis: Analysis,
  { node, handler }: RegistrationBase,
  checked: FunctionNode,
): CheckedRegistration | undefined {
  const options = node.arguments.at(2);
  if (returnsPromise(analysis, checked)) {
    const pause = options === undefined ? DEFAULT_PAUSE_MS : pauseMs(analysis, options);
    return pause === undefined ? undefined : { node, handler, pauseMs: pause };
  }
  if (options !== undefined) {
    const message =
      "only an async function has an `interval`; this one is checked after every change";
    analysis.reporter.error(options, "PROGRAM_SHAPE", message);
    return undefined;
  }
  return { node, handler };
}

function needsNoArguments(
  { reporter }: Analysis,
  argument: Node,
  { parameters }: FunctionNode,
  subject: string,
): boolean {
  if (parameters.length > 0) {
    const message = `nothing passes arguments to ${subject}; call the function in one without parameters: \`() => isReady(3)\``;
    reporter.error(argument, "CONDITION", message);
  }
  return parameters.length === 0;
}

/** The state field that is all that a function gives. */
function returnedField(
  analysis: Analysis,
  { state }: Registering,
  { body }: FunctionNode,
): StateField | undefined {
  const only = body && isBlock(body) ? body.statements[0] : body;
  const value = only && isReturnStatement(only) ? only.expression : only;
  const ref = value && resolveRef(analysis, value);
  if (ref?.kind === "stateField") {
    return state.get(ref.name);
  }
  const array = arraySource(ref);
  return [...state.values()].find(
    (field) => field.kind === "array" && fieldSource(analysis, field.array) === array,
  );
}

function givesValue({ project }: Analysis, read: FunctionNode): boolean {
  const returns = project.facts.ofFunction.get(read)?.returns;
  return (
    returns?.kind === "number" ||
    (returns?.kind === "scalar" && storedScalar(returns) !== undefined)
  );
}

function valueAdvice(field: StateField | undefined): string {
  if (field === undefined) {
    return "a watched function gives a boolean, a number or a string";
  }
  const advice = field.name.includes(".")
    ? "move it out of its object to watch it by its name, or watch a value of it, such as its length"
    : `watch it by its name: \`program.watch("${field.name}", ...)\``;
  return `an array is the same before and after a change; ${advice}`;
}

function watchFunction(
  analysis: Analysis,
  model: Registering,
  given: RegistrationBase,
  read: FunctionNode,
): Registration | undefined {
  const field = returnedField(analysis, model, read);
  if (!givesValue(analysis, read)) {
    analysis.reporter.error(given.node, "PROGRAM_SHAPE", valueAdvice(field));
    return undefined;
  }
  const base = checkedBase(analysis, given, read);
  if (base === undefined) {
    return undefined;
  }
  const registration = { ...base, kind: "value", read, bootedAt: model.boot.length } as const;
  const isChecked = base.pauseMs === undefined;
  return isChecked && field?.kind === "scalar" ? { ...registration, field } : registration;
}

function registerWatch(
  analysis: Analysis,
  model: Registering,
  call: CallExpression,
  handler: FunctionNode,
): Registration | undefined {
  const [watched = call] = call.arguments;
  const ref = resolveRef(analysis, watched);
  if (ref?.kind === "function") {
    return needsNoArguments(analysis, watched, ref.node, "a watched function")
      ? watchFunction(analysis, model, { handler, node: call }, ref.node)
      : undefined;
  }
  const name = evaluate(analysis, watched);
  const field = typeof name === "string" ? model.state.get(name) : undefined;
  if (field === undefined) {
    const owner = typeof name === "string" ? name : "<field>";
    const message = `the watched key must be the name of a state field with a value or an array, written as a literal; watch what is in an object with a function: \`program.watch(() => program.state.${owner}.<name>, ...)\``;
    analysis.reporter.error(watched, "PROGRAM_SHAPE", message);
    return undefined;
  }
  return { kind: "watch", field, handler, node: call };
}

function registerWhen(
  analysis: Analysis,
  _: Draft,
  call: CallExpression,
  handler: FunctionNode,
): Registration | undefined {
  const [argument = call] = call.arguments;
  const condition = resolveRef(analysis, argument);
  if (condition?.kind !== "function") {
    const message = "conditions must be function literals or names of declared functions";
    analysis.reporter.error(argument, "PROGRAM_SHAPE", message);
    return undefined;
  }
  if (!needsNoArguments(analysis, argument, condition.node, "a condition")) {
    return undefined;
  }
  const base = checkedBase(analysis, { handler, node: call }, condition.node);
  return base && { ...base, kind: "when", condition: condition.node };
}

function registerSpawn1(
  { project, reporter }: Analysis,
  _: Draft,
  call: CallExpression,
  handler: FunctionNode,
): Registration | undefined {
  if (project.board.cores === 1) {
    const message = `\`spawn1\` needs a second core, but ${project.board.name} has one; use \`spawn\``;
    reporter.error(call, "SINGLE_CORE", message);
    return undefined;
  }
  return { kind: "spawn1", handler, node: call };
}

const REGISTRARS: Readonly<Record<string, Registrar>> = {
  on: registerOn,
  every: registerEvery,
  watch: registerWatch,
  when: registerWhen,
  spawn: (_analysis, _model, call, handler) => ({ kind: "spawn", handler, node: call }),
  spawn1: registerSpawn1,
};

/** The method of the program that a call refers to, e.g. `until` for `program.until(...)`. */
export function programMethod(analysis: Analysis, node: CallExpression): string | undefined {
  const callee = resolveRef(analysis, node.expression);
  const isProgram =
    callee?.kind === "member" &&
    callee.owner.kind === "instance" &&
    callee.owner.className === "Program";
  return isProgram ? callee.name : undefined;
}

/** The registration method a call refers to, e.g. `spawn` for `program.spawn(...)`. */
export function registrationMethod(analysis: Analysis, node: CallExpression): string | undefined {
  const method = programMethod(analysis, node);
  return method !== undefined && Object.hasOwn(REGISTRARS, method) ? method : undefined;
}

function buildRegistration(
  analysis: Analysis,
  model: Registering,
  method: string,
  call: CallExpression,
): Registration | undefined {
  const argument = call.arguments[method.startsWith("spawn") ? 0 : 1];
  const handler = argument && resolveRef(analysis, argument);
  if (handler?.kind !== "function") {
    const message = "handlers must be function literals or names of declared functions";
    analysis.reporter.error(argument ?? call, "PROGRAM_SHAPE", message);
    return undefined;
  }
  return REGISTRARS[method]?.(analysis, model, call, handler.node);
}

/* ---- Module-level statements ---- */

/** Whether the declaration creates an array that is not complete before the program starts. */
function createsArray(analysis: Analysis, { initializer }: VariableDeclaration): boolean {
  const created = initializer && unwrap(initializer);
  return created !== undefined && isArrayNode(created) && !isConstantArray(analysis, created);
}

function needsBootCode(analysis: Analysis, statement: Statement): boolean {
  const isObject =
    isExpressionStatement(statement) &&
    resolveRef(analysis, statement.expression)?.kind === "instance";
  if (DECLARATIONS.has(statement.kind) || isObject) {
    return false;
  }
  return (
    !isVariableStatement(statement) ||
    statement.declarationList.declarations.some(
      (declaration) =>
        !isStaticVariable(analysis, declaration) || createsArray(analysis, declaration),
    )
  );
}

function registrationCall(statement: Statement): CallExpression | undefined {
  const expression = isExpressionStatement(statement) ? unwrap(statement.expression) : undefined;
  return expression && isCallExpression(expression) ? expression : undefined;
}

function activeModules({ entry, modules, routeRoot }: Project, { http }: Draft): Module[] {
  const routes = http.routes.map(({ file }) =>
    path.resolve(routeRoot, file).replaceAll(path.sep, "/"),
  );
  const active = new Set([entry, ...routes]);
  for (const name of active) {
    for (const target of modules.get(name)?.imports.values() ?? []) {
      active.add(target);
    }
  }
  return [...modules.values()].filter((module) => active.has(module.path));
}

function buildStatements(
  analysis: Analysis,
  model: Draft,
): Pick<ProgramModel, "registrations" | "boot"> {
  const registrations: Registration[] = [];
  const boot: Node[] = [];
  const modules = activeModules(analysis.project, model);
  for (const statement of modules.flatMap(({ file }) => [...file.statements])) {
    const call = registrationCall(statement);
    const method = call && registrationMethod(analysis, call);
    if (call !== undefined && method !== undefined) {
      const registration = buildRegistration(analysis, { ...model, boot }, method, call);
      registrations.push(...(registration ? [registration] : []));
    } else if (needsBootCode(analysis, statement)) {
      boot.push(statement);
    }
  }
  return { registrations, boot };
}

/* ---- Program ---- */

export function findPrograms(analysis: Analysis): readonly NewExpression[] {
  return [...analysis.project.modules.values()]
    .flatMap(({ file }) => descendants(file))
    .filter(isNewExpression)
    .filter((node) => resolveInstance(analysis, node, "Program") !== undefined);
}

function checkBoardArgument(analysis: Analysis, program: NewExpression): void {
  const [board] = program.arguments ?? [];
  if (board === undefined || resolveRef(analysis, board)?.kind !== "board") {
    const message = "the first argument must be `board` from `@0xp/panio/board`";
    analysis.reporter.error(program, "PROGRAM_SHAPE", message);
  }
}

/** Collects the single `new Program(...)`, its state, devices and registrations. */
export function buildModel(analysis: Analysis): ProgramModel | undefined {
  const [node, ...extra] = findPrograms(analysis);
  for (const duplicate of extra) {
    analysis.reporter.error(duplicate, "PROGRAM_SHAPE", "a project has exactly one `Program`");
  }
  const entry = analysis.project.modules.get(analysis.project.entry);
  if (node === undefined) {
    if (entry !== undefined) {
      const message = "no `new Program(board, { ... })` found";
      analysis.reporter.error(entry.file, "PROGRAM_SHAPE", message);
    }
    return undefined;
  }
  checkBoardArgument(analysis, node);
  const model: Draft = {
    node,
    ...buildState(analysis, node),
    ...buildDevices(analysis, node),
  };
  return { ...model, ...buildStatements(analysis, model) };
}
