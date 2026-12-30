import path from "node:path";

import { type Node, isCallExpression, isNewExpression } from "typescript/ast";
import type { Program } from "typescript/async";

import { applicationFlashBytes } from "#boards";

import {
  checkBorrowed,
  escapingTexts,
  holdsReadText,
  isTextJson,
  readsRequest,
  receivesMessage,
  watchedTexts,
} from "./analysis/borrowed.ts";
import { checkComparators } from "./analysis/comparators.ts";
import { checkConditions } from "./analysis/conditions.ts";
import { checkConstants } from "./analysis/constant-misuse.ts";
import { checkDeviceUse } from "./analysis/device-use.ts";
import { checkHalDevices } from "./analysis/hal-devices.ts";
import { checkHeld } from "./analysis/held.ts";
import { checkInitialState, initialStates } from "./analysis/initial-state.ts";
import { checkJson } from "./analysis/json.ts";
import { analyzeLengths } from "./analysis/lengths.ts";
import { checkPins } from "./analysis/pins.ts";
import {
  checkWatched,
  createPlan,
  elementClasses,
  observedSources,
  planPointers,
  planResized,
  planSize,
  pointerFlows,
} from "./analysis/pointers.ts";
import { buildModel } from "./analysis/program.ts";
import { checkPwm } from "./analysis/pwm.ts";
import { passesPayload } from "./analysis/radios.ts";
import { resolveRef } from "./analysis/refs.ts";
import { checkReplacements } from "./analysis/replacements.ts";
import { passedArrays, projectNodes, resizedArrays } from "./analysis/resizes.ts";
import { checkReturns } from "./analysis/results.ts";
import { ringArrays } from "./analysis/rings.ts";
import { checkScheduling } from "./analysis/scheduling.ts";
import { checkSignalDevices } from "./analysis/signal-devices.ts";
import { checkStateGroups } from "./analysis/state-groups.ts";
import { checkSubset } from "./analysis/subset.ts";
import { constantTables } from "./analysis/tables.ts";
import { buildsText, checkTexts, isFileText, isReadLine } from "./analysis/texts.ts";
import { listDevice } from "./analysis/transfers.ts";
import { analyzeUsage, bindArrays } from "./analysis/usage.ts";
import { SLICE, TEXT, VIEW } from "./ctypes.ts";
import { generate } from "./generate.ts";
import { reportMemory } from "./memory.ts";
import { canonical, loadProject, withTexts } from "./project.ts";
import { reportProgram } from "./report.ts";
import { type DiagnosticLog, createLog, fromTypeScript, hasErrors } from "./reporter.ts";
import { withSession } from "./session.ts";
import type {
  Analysis,
  ArraySource,
  CheckResult,
  CompileOutput,
  CompileResult,
  Diagnostic,
  FunctionNode,
  GeneratedProgram,
  HeapPlan,
  ProgramModel,
  Project,
  ProjectOptions,
  ReturnedArray,
  Session,
} from "./types.ts";

interface Build {
  readonly reports: Pick<CheckResult, "memory" | "report">;
  readonly output: CompileOutput;
  readonly labels: GeneratedProgram["labels"];
}

async function logTypeErrors(
  program: Program,
  { root, modules }: Project,
  log: DiagnosticLog,
): Promise<void> {
  const files = [...modules.keys()];
  const groups = await Promise.all([
    program.getProgramDiagnostics(),
    program.getGlobalDiagnostics(),
    program.getSyntacticDiagnostics(files),
    program.getSemanticDiagnostics(files),
  ]);
  for (const diagnostic of groups.flat()) {
    log.add(fromTypeScript(root, diagnostic));
  }
}

function kilobytes(bytes: number): string {
  return bytes < 10_000 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function byPosition(a: Diagnostic, b: Diagnostic): number {
  return a.file.localeCompare(b.file) || a.line - b.line || a.col - b.col;
}

function checkFlash(
  { project: { board }, reporter }: Analysis,
  model: ProgramModel,
  used = 0,
): void {
  const limit = applicationFlashBytes(board, model.persist.size > 0);
  if (used <= limit) {
    return;
  }
  const size = `${kilobytes(used)}, but ${board.name} has ${kilobytes(limit)} of flash for the app`;
  if (model.http.assets.every(({ bytes }) => bytes !== undefined)) {
    reporter.error(model.node, "FLASH_OVERFLOW", `the static files need ${size}`);
  } else {
    const message = `the static files are ${size}; a build compresses them first`;
    reporter.warn(model.node, "FLASH_OVERFLOW", message);
  }
}

function measure(analysis: Analysis, model: ProgramModel, generated: GeneratedProgram): Build {
  const { project, reporter } = analysis;
  const { source, header, features, outline } = generated;
  const memory = reportMemory(project.board, generated);
  if (!memory.fits) {
    const used = kilobytes(memory.totalSramBytes);
    const message = `needs ${used} of SRAM, but ${project.board.name} has ${kilobytes(memory.sramLimitBytes)}`;
    reporter.error(model.node, "SRAM_OVERFLOW", message);
  }
  checkFlash(analysis, model, outline.http?.assetBytes);
  return {
    reports: { memory, report: reportProgram(outline, memory) },
    output: { source, header, features },
    labels: generated.labels,
  };
}

function emptyAnalysis(project: Project, reporter: DiagnosticLog, heap?: HeapPlan): Analysis {
  return {
    project,
    reporter,
    ...(heap && { heap }),
    resolving: new Set<Node>(),
    returned: new Map<FunctionNode, ReturnedArray | undefined>(),
    resized: new Set<ArraySource>(),
    flows: [],
    bindings: new Map(),
    observed: new Set(),
    initialStates: new Set(),
    getsPayloads: false,
    readsLists: false,
    tables: new Set(),
  };
}

/** Before anything is known about the arrays of the program but whether devices give it any. */
function baseAnalysis(project: Project, reporter: DiagnosticLog, heap?: HeapPlan): Analysis {
  const empty = emptyAnalysis(project, reporter, heap);
  const nodes = projectNodes(empty);
  const readsLists = nodes.some((node) => listDevice(empty, node) !== undefined);
  const tables = constantTables(empty, nodes);
  const found = { readsLists, tables, initialStates: initialStates(empty) };
  return { ...emptyAnalysis(project, reporter, heap), ...found };
}

function createAnalysis(project: Project, reporter: DiagnosticLog, heap?: HeapPlan): Analysis {
  const base = baseAnalysis(project, reporter, heap);
  const nodes = projectNodes(base);
  const getsPayloads = nodes.filter(isCallExpression).some((node) => passesPayload(base, node));
  const flows = pointerFlows(base, nodes);
  const passed = [
    ...passedArrays(base, nodes).flatMap((arrays) => [...arrays]),
    ...flows.map(({ to, from }) => [to, from] as const),
  ];
  const observed = observedSources(base, nodes, passed);
  const named = { ...base, flows, bindings: bindArrays(passed), observed, getsPayloads };
  planPointers(named, nodes);
  const analysis = { ...named, resized: resizedArrays(named) };
  planResized(analysis);
  return analysis;
}

/** Everything that code generation starts from. */
type Analyzed = Parameters<typeof generate>[0];

/** Finds the sizes of all arrays, once it is known which ones are on the heap. */
function measureArrays(
  analysis: Analysis,
  log: DiagnosticLog,
  model: ProgramModel,
): Pick<Analyzed, "capacities" | "elements"> | undefined {
  const elements = elementClasses(analysis);
  checkWatched(analysis, model);
  const capacities = hasErrors(log.diagnostics) ? undefined : analyzeLengths(analysis, model);
  return capacities && { capacities, elements };
}

/** Whether everything that the program keeps has a size, and a place that lasts long enough. */
function hasRoom(analysis: Analysis): boolean {
  const nodes = projectNodes(analysis);
  return [checkHeld, checkTexts, checkJson, checkBorrowed]
    .map((check) => check(analysis, nodes))
    .every(Boolean);
}

/** State that is used in a wrong way is one mistake, for which the other checks would report more. */
function usesState(analysis: Analysis): boolean {
  return [checkInitialState, checkStateGroups].map((check) => check(analysis)).every(Boolean);
}

function canStore(analysis: Analysis, { diagnostics }: DiagnosticLog): boolean {
  return (hasErrors(diagnostics) || usesState(analysis)) && hasRoom(analysis);
}

function checkedModel(analysis: Analysis): ProgramModel | undefined {
  checkReturns(analysis);
  checkComparators(analysis);
  return buildModel(analysis);
}

function checkWiring(analysis: Analysis, model: ProgramModel): void {
  const devices = [...model.devices.values()];
  checkPins(analysis, devices);
  checkPwm(analysis, devices);
  checkHalDevices(analysis, devices);
  checkSignalDevices(analysis, devices);
  checkConstants(analysis);
  checkConditions(analysis, model);
}

/** The result is only valid if `isSettled` still holds at the end. */
function analyze(
  analysis: Analysis,
  log: DiagnosticLog,
  isSettled: () => boolean,
): Analyzed | undefined {
  checkSubset(analysis);
  const model = canStore(analysis, log) ? checkedModel(analysis) : undefined;
  if (model === undefined) {
    return undefined;
  }
  checkWiring(analysis, model);
  const ownership = analyzeUsage(analysis, model);
  checkReplacements(analysis, model);
  if (!hasErrors(log.diagnostics)) {
    checkScheduling(analysis, model);
  }
  const sizes = isSettled() ? measureArrays(analysis, log, model) : undefined;
  const rings = ringArrays(analysis, ownership);
  return sizes && { analysis, model, ownership, rings, ...sizes };
}

/** The last analysis, and what it reported. */
interface Settled {
  readonly log: DiagnosticLog;
  readonly analyzed: Analyzed | undefined;
}

/** What goes on the heap changes what names stand for, so the analysis starts over when it does. */
function settle(
  project: Project,
  { projectRoot, heapBytes }: ProjectOptions,
  known: readonly Diagnostic[],
): Settled {
  const heap = heapBytes === undefined ? undefined : createPlan(heapBytes);
  for (;;) {
    const log = createLog(projectRoot);
    for (const diagnostic of known) {
      log.add(diagnostic);
    }
    const size = planSize(heap);
    const isSettled = (): boolean => planSize(heap) === size;
    const analysis = createAnalysis(project, log, heap);
    const analyzed = isSettled() ? analyze(analysis, log, isSettled) : undefined;
    if (isSettled()) {
      return { log, analyzed };
    }
  }
}

function isServer(analysis: Analysis, node: Node): boolean {
  const ref = isNewExpression(node) ? resolveRef(analysis, node) : undefined;
  return ref?.kind === "instance" && ref.className === "HttpServer";
}

/** Whether the program keeps strings that it does not have from the start, if it has a heap. */
function keepsTexts(analysis: Analysis, nodes: readonly Node[]): boolean {
  return (
    nodes.some(
      (node) =>
        buildsText(analysis, node) ||
        isFileText(analysis, node) ||
        isTextJson(analysis, node) ||
        receivesMessage(analysis, node),
    ) ||
    escapingTexts(analysis, nodes).length > 0 ||
    holdsReadText(analysis, nodes) ||
    watchedTexts(analysis, nodes).length > 0
  );
}

/**
 * Programs that never build and keep a string do not pay for its length and its owner. On an AVR,
 * literals are in flash, so strings must tell where they are once one arrives in RAM. The texts of a
 * request have no NUL at their end.
 */
async function loadTexts(
  session: Session,
  project: Project,
  { board, projectRoot, heapBytes }: ProjectOptions,
): Promise<Project> {
  const analysis = createAnalysis(project, createLog(projectRoot));
  const nodes = projectNodes(analysis);
  if (heapBytes !== undefined && keepsTexts(analysis, nodes)) {
    return withTexts(session, project, TEXT);
  }
  if (nodes.some((node) => isServer(analysis, node)) && readsRequest(analysis, nodes)) {
    return withTexts(session, project, SLICE);
  }
  const isReceived = board.hal === "avr" && nodes.some((node) => isReadLine(analysis, node));
  return isReceived ? withTexts(session, project, VIEW) : project;
}

/** Everything after loading is synchronous: the type facts are already collected. */
function build({ log, analyzed }: Settled): Build | undefined {
  if (analyzed === undefined || hasErrors(log.diagnostics)) {
    return undefined;
  }
  const { analysis, model } = analyzed;
  const built = measure(analysis, model, generate(analyzed));
  if (!hasErrors(log.diagnostics)) {
    checkDeviceUse(analysis, model);
  }
  return built;
}

/** Problems of a program that is complete, but too big for its board. */
const OVERFLOWS = new Set<Diagnostic["code"]>(["SRAM_OVERFLOW", "FLASH_OVERFLOW"]);

/** Typechecks, validates and compiles a project to C11. */
export async function compileProject(given: ProjectOptions): Promise<CompileResult> {
  const options = { ...given, projectRoot: canonical(path.resolve(given.projectRoot)) };
  return withSession(options, async (session) => {
    const log = createLog(options.projectRoot);
    const loaded = await loadProject(session, options, log);
    await logTypeErrors(session.program, loaded, log);
    const project = await loadTexts(session, loaded, options);
    const settled = settle(project, options, log.diagnostics);
    const result = build(settled);
    const diagnostics = settled.log.diagnostics.toSorted(byPosition);
    const isComplete = diagnostics.every(
      ({ severity, code }) => severity !== "error" || OVERFLOWS.has(code),
    );
    const checks = { diagnostics, ...(result && isComplete && result.reports) };
    return result && !hasErrors(diagnostics)
      ? { ...checks, output: result.output, labels: result.labels }
      : checks;
  });
}

/** Like `compileProject`, for callers that only need diagnostics and the SRAM estimate. */
export async function checkProject(options: ProjectOptions): Promise<CheckResult> {
  const { output: _, labels: _labels, ...result } = await compileProject(options);
  return result;
}
