import type { Node } from "typescript/ast";
import type { Program } from "typescript/async";

import { checkComparators } from "./analysis/comparators.ts";
import { analyzeLengths } from "./analysis/lengths.ts";
import { checkPins } from "./analysis/pins.ts";
import { buildModel } from "./analysis/program.ts";
import { checkReplacements } from "./analysis/replacements.ts";
import { resizedArrays } from "./analysis/resizes.ts";
import { checkReturns } from "./analysis/results.ts";
import { checkSubset } from "./analysis/subset.ts";
import { analyzeUsage } from "./analysis/usage.ts";
import { generate } from "./generate.ts";
import { reportMemory } from "./memory.ts";
import { loadProject } from "./project.ts";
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
  MemoryReport,
  ProgramModel,
  Project,
  ProjectOptions,
  ReturnedArray,
} from "./types.ts";

interface Build {
  readonly memory: MemoryReport;
  readonly output: CompileOutput;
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

function measure(
  { project, reporter }: Analysis,
  model: ProgramModel,
  generated: GeneratedProgram,
): Build {
  const { source, header, features } = generated;
  const memory = reportMemory(project.board, generated);
  if (!memory.fits) {
    const used = kilobytes(memory.totalSramBytes);
    const message = `needs ${used} of SRAM, but ${project.board.name} has ${kilobytes(memory.sramLimitBytes)}`;
    reporter.error(model.node, "SRAM_OVERFLOW", message);
  }
  return { memory, output: { source, header, features } };
}

function createAnalysis(project: Project, reporter: DiagnosticLog): Analysis {
  const analysis = {
    project,
    reporter,
    resolving: new Set<Node>(),
    returned: new Map<FunctionNode, ReturnedArray | undefined>(),
    resized: new Set<ArraySource>(),
  };
  return { ...analysis, resized: resizedArrays(analysis) };
}

/** Everything after loading is synchronous: the type facts are already collected. */
function build(project: Project, log: DiagnosticLog): Build | undefined {
  const analysis = createAnalysis(project, log);
  checkSubset(analysis);
  checkReturns(analysis);
  checkComparators(analysis);
  const model = buildModel(analysis);
  if (model === undefined) {
    return undefined;
  }
  checkPins(analysis, [...model.devices.values()]);
  const ownership = analyzeUsage(analysis, model);
  checkReplacements(analysis, model);
  const capacities = hasErrors(log.diagnostics) ? undefined : analyzeLengths(analysis, model);
  return capacities === undefined || hasErrors(log.diagnostics)
    ? undefined
    : measure(analysis, model, generate({ analysis, model, ownership, capacities }));
}

/** Typechecks, validates and compiles a project to C11. */
export async function compileProject(options: ProjectOptions): Promise<CompileResult> {
  return withSession(options, async (session) => {
    const log = createLog(options.projectRoot);
    const project = await loadProject(session, options, log);
    await logTypeErrors(session.program, project, log);
    const result = build(project, log);
    const diagnostics = log.diagnostics.toSorted(byPosition);
    const isComplete =
      !hasErrors(diagnostics) || diagnostics.some(({ code }) => code === "SRAM_OVERFLOW");
    return {
      diagnostics,
      ...(result && isComplete && { memory: result.memory }),
      ...(result && !hasErrors(diagnostics) && { output: result.output }),
    };
  });
}

/** Like `compileProject`, for callers that only need diagnostics and the SRAM estimate. */
export async function checkProject(options: ProjectOptions): Promise<CheckResult> {
  const { output: _, ...result } = await compileProject(options);
  return result;
}
