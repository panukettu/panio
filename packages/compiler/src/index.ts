export { generateBoardDts } from "./board-dts.ts";
export { checkProject, compileProject } from "./compile.ts";
export { solveLengths } from "./analysis/length-solver.ts";
export type {
  ArrayReport,
  ArrayStorage,
  ArrayTerm,
  CheckResult,
  CompileOutput,
  CompileResult,
  Diagnostic,
  DiagnosticCode,
  LengthOperator,
  LengthProgram,
  LengthStep,
  LengthSteps,
  LengthTest,
  MemoryBreakdownItem,
  MemoryCategory,
  MemoryReport,
  ProjectOptions,
  Severity,
} from "./types.ts";
