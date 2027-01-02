import {
  type CallExpression,
  type NewExpression,
  type Node,
  SyntaxKind,
  isAwaitExpression,
  isBinaryExpression,
  isCallExpression,
  isExpressionStatement,
  isIdentifier,
  isIterationStatement,
  isPropertyAccessExpression,
  isVariableDeclaration,
  isVoidExpression,
} from "tsrs/ast";

import { contains, enclosingFunction, isAsync, outermost, unwrap } from "../ast.ts";
import { isAsyncMethod } from "../lower/promises.ts";
import type {
  Analysis,
  ButtonDevice,
  FunctionNode,
  InDevice,
  MemberRef,
  ProgramDevice,
  ProgramModel,
  Project,
} from "../types.ts";
import { ownerFunction } from "./callbacks.ts";
import { recordProperty, resolveRef, rootOf } from "./refs.ts";
import { projectNodes } from "./resizes.ts";

interface StartMethod {
  /** Arguments for the call that a message suggests. */
  readonly args?: string;
  /** The method that tells later whether this one has succeeded. */
  readonly ask?: string;
}

interface StartRule {
  /** Methods that make the device work; one of them is enough. */
  readonly starts: Readonly<Record<string, StartMethod>>;
  /** What fails before that. A device without a list does nothing at all until it starts. */
  readonly needs?: readonly string[];
}

interface ShowRule {
  readonly draws: readonly string[];
  readonly shows: readonly [string, ...string[]];
  /** Whether `init` shows what was drawn before it. */
  readonly isShownByInit?: true;
}

interface DeviceCall {
  readonly owner: NewExpression;
  /** `flush`, or `canvas.text` for a method of a part. */
  readonly path: string;
  readonly node: Node;
  /** The device as it is written there, unless only its method or canvas has a name. */
  readonly receiver?: string;
  /** The statement that throws the `Result` of the call away. */
  readonly discardedBy?: Node;
}

interface DeviceUse {
  readonly device: ProgramDevice;
  /** `program.devices.<name>`, for places that have no name for the device. */
  readonly home: string;
  /** In source order. */
  readonly calls: readonly DeviceCall[];
}

const PANEL: StartRule = { starts: { init: {} }, needs: ["flush", "flushRegion"] };
const SENSOR: StartRule = { starts: { init: {} }, needs: ["read"] };

const START_RULES: Readonly<Partial<Record<ProgramDevice["kind"], StartRule>>> = {
  SSD1306: PANEL,
  ST7789: PANEL,
  GC9A01: PANEL,
  ST7735S: PANEL,
  ILI9341: PANEL,
  ILI9486: PANEL,
  SSD1680: PANEL,
  MAX7219: PANEL,
  BME280: SENSOR,
  MPU6050: SENSOR,
  MPU6500: SENSOR,
  MPU6886: SENSOR,
  MPU9250: SENSOR,
  MPU9255: SENSOR,
  FT6336U: SENSOR,
  ADXL345: SENSOR,
  QMC5883L: SENSOR,
  ITG3205: SENSOR,
  BMP085: SENSOR,
  // Its `read` answers without it.
  BM8563: { starts: { init: {} }, needs: [] },
  RC522: { starts: { init: {} }, needs: ["readUid"] },
  FUSB302: { starts: { init: {} }, needs: ["detectCc", "readCapabilities", "requestPdo"] },
  PCA9685: { starts: { init: {} }, needs: ["setDuty", "setPulseUs"] },
  Camera: { starts: { init: {} }, needs: ["capture", "setControl"] },
  AudioInput: { starts: { open: {} }, needs: ["read"] },
  AudioOutput: { starts: { open: {} }, needs: ["write"] },
  SdCard: {
    starts: { mount: { ask: "isMounted" } },
    needs: ["read", "readText", "write", "append", "remove", "stat", "mkdir"],
  },
  UdpSocket: { starts: { bind: { ask: "isOpen" } }, needs: ["send", "recv"] },
  BleCentral: {
    starts: { connect: { args: "[1, 2, 3, 4, 5, 6]", ask: "isConnected" } },
    needs: ["read", "write", "subscribe"],
  },
  Wifi: {
    starts: {
      connect: { args: '"..."', ask: "isConnected" },
      startAp: { args: '"..."', ask: "isApActive" },
    },
  },
  HttpServer: { starts: { start: { ask: "isRunning" } } },
  Ble: { starts: { startAdvertising: {} } },
};

/** Stand-ins for a canvas that is an argument: a picture is drawn on it, or `blit` copies it. */
const DECODED = "canvas (drawn on)";
const COPIED = "canvas (copied)";

const SHAPES = ["clear", "pixel", "line", "rect", "fillRect", "circle", "text", "blit"];
/** A canvas that another display copies does not have to be shown itself. */
const CANVAS: ShowRule = {
  draws: [...SHAPES.map((shape) => `canvas.${shape}`), DECODED],
  shows: ["flush", "flushRegion", COPIED],
};
const MATRIX: ShowRule = {
  draws: ["setRow", "setPixel", "clear"],
  shows: ["flush"],
  isShownByInit: true,
};
const PIXELS: ShowRule = { draws: ["setPixel", "setHsv", "fill", "clear"], shows: ["show"] };

const BUTTON_ALIAS = /^(?:BTN|BUTTON)/u;

function showRule(device: ProgramDevice): ShowRule | undefined {
  if (device.kind === "MAX7219") {
    return MATRIX;
  }
  if (device.kind === "NeoPixel") {
    return PIXELS;
  }
  return "canvas" in device ? CANVAS : undefined;
}

/* ---- Calls ---- */

function pathOf({ owner, name }: MemberRef): string {
  return owner.kind === "member" ? `${pathOf(owner)}.${name}` : name;
}

/** `program.devices.oled` in `program.devices.oled.canvas.clear`. */
function receiverOf(analysis: Analysis, member: Node): string | undefined {
  const target = unwrap(member);
  if (!isPropertyAccessExpression(target)) {
    return undefined;
  }
  const { expression } = target;
  return resolveRef(analysis, expression)?.kind === "instance"
    ? expression.getText().replaceAll(/\s*\n\s*/gu, "")
    : receiverOf(analysis, expression);
}

function deviceCall(analysis: Analysis, member: Node, node: Node): DeviceCall | undefined {
  const ref = resolveRef(analysis, member);
  const root = ref && rootOf(ref);
  if (ref?.kind !== "member" || root?.kind !== "instance") {
    return undefined;
  }
  const receiver = receiverOf(analysis, member);
  return { owner: root.node, path: pathOf(ref), node, ...(receiver && { receiver }) };
}

function discardingParent(node: Node): Node | undefined {
  const outer = outermost(node);
  const { parent } = outer;
  if (isExpressionStatement(parent) || isVoidExpression(parent)) {
    return parent;
  }
  if (isBinaryExpression(parent) && parent.operatorToken.kind === SyntaxKind.CommaToken) {
    return parent.left === outer ? outer : discardingParent(parent);
  }
  return undefined;
}

function discardingStatement({ facts }: Project, call: CallExpression): Node | undefined {
  const { parent } = outermost(call);
  const value = isAwaitExpression(parent) ? parent : call;
  const fact = facts.ofNode.get(value);
  const isResult = fact?.kind === "struct" && fact.role === "result";
  return isResult ? discardingParent(value) : undefined;
}

function passedCanvases(
  analysis: Analysis,
  { arguments: values }: CallExpression,
  path: string,
): readonly DeviceCall[] {
  return [...values].flatMap((value) => {
    const canvas = deviceCall(analysis, value, value);
    return canvas?.path === "canvas" ? [{ ...canvas, path }] : [];
  });
}

function callsAt(analysis: Analysis, node: CallExpression): readonly DeviceCall[] {
  const isBuiltin = resolveRef(analysis, node.expression)?.kind === "builtin";
  const canvases = passedCanvases(analysis, node, isBuiltin ? DECODED : COPIED);
  const called = deviceCall(analysis, node.expression, node);
  const discardedBy = discardingStatement(analysis.project, node);
  return called ? [{ ...called, ...(discardedBy && { discardedBy }) }, ...canvases] : canvases;
}

function programName({ node }: ProgramModel): string {
  const { parent } = outermost(node);
  return isVariableDeclaration(parent) && isIdentifier(parent.name) ? parent.name.text : "program";
}

function deviceUses(analysis: Analysis, model: ProgramModel): readonly DeviceUse[] {
  const { devices, http } = model;
  const calls = projectNodes(analysis)
    .filter(isCallExpression)
    .flatMap((node) => callsAt(analysis, node));
  const byOwner = Map.groupBy(calls, ({ owner }) => owner);
  return [...devices.values(), ...(http.server ? [http.server] : [])].map((device) => ({
    device,
    home: `${programName(model)}.devices.${device.name}`,
    calls: byOwner.get(device.node) ?? [],
  }));
}

function callsOf({ calls }: DeviceUse, paths: readonly string[]): readonly DeviceCall[] {
  return calls.filter(({ path }) => paths.includes(path));
}

/** `oled` for `program.devices.oled`, to keep messages short. */
function shortName(receiver: string): string {
  return receiver.slice(receiver.lastIndexOf(".") + 1);
}

/** A call as the program has to write it. */
function written({ kind }: ProgramDevice, receiver: string, method: string, args = ""): string {
  return `${isAsyncMethod(kind, method) ? "await " : ""}${receiver}.${method}(${args})`;
}

/** What a function that does not wait yet needs before it can make `call`. */
function asyncHint(node: Node, call: string): string {
  const home = enclosingFunction(node);
  const canWait = home !== undefined && isAsync(home);
  return canWait || !call.startsWith("await ") ? "" : ", in an `async` function";
}

/* ---- Starting ---- */

function startCalls(device: ProgramDevice, receiver: string): string {
  return Object.entries(START_RULES[device.kind]?.starts ?? {})
    .map(([method, { args }]) => `\`${written(device, receiver, method, args)}\``)
    .join(" or ");
}

function checkStarted({ reporter }: Analysis, use: DeviceUse): void {
  const { device, home } = use;
  const { starts, needs } = START_RULES[device.kind] ?? { starts: {}, needs: [] };
  if (callsOf(use, Object.keys(starts)).length > 0) {
    return;
  }
  if (needs === undefined) {
    const message = `\`${device.name}\` does nothing because it is never started; call ${startCalls(device, home)} in a task`;
    reporter.warn(device.node, "DEVICE_NOT_STARTED", message);
  }
  for (const { node, receiver = home } of callsOf(use, needs ?? []).slice(0, 1)) {
    const message = `\`${shortName(receiver)}\` is used but never started; call ${startCalls(device, receiver)} first`;
    reporter.warn(node, "DEVICE_NOT_STARTED", message);
  }
}

function isAsked(use: DeviceUse, { ask }: StartMethod): boolean {
  return ask !== undefined && callsOf(use, [ask]).length > 0;
}

function checkResults({ reporter }: Analysis, use: DeviceUse): void {
  const { device, home, calls } = use;
  const starts = START_RULES[device.kind]?.starts ?? {};
  for (const { path, discardedBy, receiver = home } of calls) {
    const start = starts[path];
    if (start && discardedBy && !isAsked(use, start)) {
      const name = shortName(receiver);
      const kept = `const _ready = ${written(device, receiver, path, start.args)};`;
      const message = `\`${name}.${path}\` can fail; check \`ok\` of its result before using \`${name}\`, or ignore it on purpose with \`${kept}\``;
      reporter.warn(discardedBy, "IGNORED_RESULT", message);
    }
  }
}

/* ---- Showing ---- */

/** Tasks written where they are registered, which run once. */
function onceTasks({ registrations }: ProgramModel): ReadonlySet<FunctionNode> {
  const tasks = registrations.filter(
    ({ kind, handler, node }) =>
      (kind === "spawn" || kind === "spawn1") && outermost(handler).parent === node,
  );
  return new Set(tasks.map(({ handler }) => handler));
}

function sharesLoop(node: Node, other: Node, task: FunctionNode): boolean {
  let current = node.parent;
  while (current !== task) {
    if (isIterationStatement(current, false) && contains(current, other)) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

/** Whether `later` can only run after `earlier`, which does not run again. */
function isBehind(
  { project }: Analysis,
  tasks: ReadonlySet<FunctionNode>,
  earlier: Node,
  later: Node,
): boolean {
  const task = ownerFunction(project, earlier);
  return (
    task !== undefined &&
    tasks.has(task) &&
    ownerFunction(project, later) === task &&
    earlier.end <= later.pos &&
    !sharesLoop(earlier, later, task)
  );
}

function checkShown(analysis: Analysis, model: ProgramModel, use: DeviceUse): void {
  const rule = showRule(use.device);
  if (rule === undefined || callsOf(use, rule.shows).length > 0) {
    return;
  }
  const tasks = onceTasks(model);
  const inits = rule.isShownByInit ? callsOf(use, ["init"]) : [];
  const drawing = callsOf(use, rule.draws).find(({ node }) =>
    inits.every((init) => isBehind(analysis, tasks, init.node, node)),
  );
  if (drawing !== undefined) {
    const { node, receiver = use.home } = drawing;
    const show = written(use.device, receiver, rule.shows[0]);
    const message = `\`${shortName(receiver)}\` never shows this drawing; call \`${show}\` after it${asyncHint(node, show)}`;
    analysis.reporter.warn(node, "NOT_SHOWN", message);
  }
}

/* ---- Inputs ---- */

function hasPullOption(analysis: Analysis, { arguments: values }: NewExpression): boolean {
  const options = values?.[1] && resolveRef(analysis, values[1]);
  return options?.kind === "record" && recordProperty(options.node, "pull", analysis) !== undefined;
}

/** The board has the resistor for a button of its own on a pad that has none. */
function isWiredButton({ board }: Project, pin: number): boolean {
  return Object.entries(board.pinAliases).some(
    ([alias, id]) => id === pin && BUTTON_ALIAS.test(alias),
  );
}

function hasPull(analysis: Analysis, device: ButtonDevice | InDevice): boolean {
  if (device.kind === "In") {
    return device.node.arguments?.[1] !== undefined;
  }
  return hasPullOption(analysis, device.node);
}

function pullAdvice(device: ButtonDevice | InDevice, noPull: boolean): string {
  if (device.kind === "In") {
    return noPull
      ? ", which has no pull resistors; pass `NONE`"
      : "; pass `HIGH` or `LOW` to enable an internal pull, or `NONE`";
  }
  return noPull
    ? ', which has no pull resistors; add `pull: "none"`'
    : '; add `pull: "up"` for a switch to ground, or `pull: "none"`';
}

function checkPull(analysis: Analysis, device: ButtonDevice | InDevice): void {
  const pin = device.pins[0]?.pin;
  const isWired = pin?.noPull === true && isWiredButton(analysis.project, pin.id);
  if (pin === undefined || isWired || hasPull(analysis, device)) {
    return;
  }
  const advice = pullAdvice(device, pin.noPull === true);
  const message = `\`${device.name}\` reads noise while nothing drives ${pin.name}${advice} if the circuit has a resistor or always drives the pin`;
  analysis.reporter.warn(device.node, "FLOATING_INPUT", message);
}

/**
 * Warns about programs that compile but do nothing on the device. Only for programs without errors:
 * code generation rejects every use of a device or its methods that `resolveRef` cannot follow.
 */
export function checkDeviceUse(analysis: Analysis, model: ProgramModel): void {
  for (const use of deviceUses(analysis, model)) {
    checkStarted(analysis, use);
    checkResults(analysis, use);
    checkShown(analysis, model, use);
    if (use.device.kind === "Button" || use.device.kind === "In") {
      checkPull(analysis, use.device);
    }
  }
}
