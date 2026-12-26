import type { Node } from "typescript/ast";

import { checkLimits } from "./emit/limits.ts";
import { emitProgram } from "./emit/program.ts";
import { arrayOf } from "./lower/arrays.ts";
import { createScope } from "./lower/functions.ts";
import { lowerHandlers } from "./lower/handlers.ts";
import { forgetValues, settle } from "./lower/sizes.ts";
import { lowerStatement } from "./lower/statements.ts";
import type {
  Analysis,
  Codegen,
  DiagnosticCode,
  GeneratedProgram,
  Handler,
  OwnershipModel,
  ProgramModel,
  Reporter,
} from "./types.ts";

/** What to compile, and the sizes that all passes share. */
type Input = Pick<Codegen, "analysis" | "model" | "ownership" | "inferences">;

interface Problem {
  readonly node: Node;
  readonly code: DiagnosticCode;
  readonly message: string;
  readonly severity: "error" | "warn";
}

/** The result of lowering the whole program once. */
interface Pass {
  readonly codegen: Codegen;
  readonly boot: readonly string[];
  readonly handlers: readonly Handler[];
  readonly problems: readonly Problem[];
}

function watchedFields({ registrations }: ProgramModel): ReadonlyMap<string, number> {
  const names = registrations.flatMap((entry) =>
    entry.kind === "watch" ? [entry.field.name] : [],
  );
  return new Map([...new Set(names)].map((name, bit) => [name, bit]));
}

function createCodegen(input: Input): Codegen {
  return {
    ...input,
    watched: watchedFields(input.model),
    units: new Map(),
    functions: new Map(),
    channels: new Map(),
    arrays: new Map(),
    flows: [],
    texts: new Map(),
    flashReads: new Map(),
    headerReads: new Map(),
    symbols: new Map(),
    snippets: new Set(),
    cNames: new Set(),
  };
}

/** Arrays in `program.state` exist even if no code uses them. */
function lowerState(codegen: Codegen): void {
  for (const field of codegen.model.state.values()) {
    if (field.kind === "array") {
      arrayOf(createScope(codegen), field.array);
    }
  }
}

function lowerBoot(codegen: Codegen): readonly string[] {
  const scope = createScope(codegen);
  for (const statement of codegen.model.boot) {
    lowerStatement(scope, statement);
  }
  return [...scope.temporaries, ...scope.lines];
}

function collectInto(problems: Problem[]): Reporter {
  return {
    error: (node, code, message) => {
      problems.push({ node, code, message, severity: "error" });
    },
    warn: (node, code, message) => {
      problems.push({ node, code, message, severity: "warn" });
    },
  };
}

function runPass(input: Input): Pass {
  const problems: Problem[] = [];
  const analysis = { ...input.analysis, reporter: collectInto(problems) };
  const codegen = createCodegen({ ...input, analysis });
  lowerState(codegen);
  const boot = lowerBoot(codegen);
  return { codegen, boot, handlers: lowerHandlers(codegen), problems };
}

/**
 * The size of a plain number follows from everything that is stored in it, which can depend on other
 * sizes. So the program is lowered until no size changes; only the last pass counts.
 */
function runPasses(input: Input): Pass {
  let pass = runPass(input);
  while (!settle(pass.codegen)) {
    forgetValues(pass.codegen);
    pass = runPass(input);
  }
  return pass;
}

/** Turns an analyzed program into C. The result is only valid when nothing was reported. */
export function generate(
  analysis: Analysis,
  model: ProgramModel,
  ownership: OwnershipModel,
): GeneratedProgram {
  const pass = runPasses({ analysis, model, ownership, inferences: new Map() });
  const { codegen, handlers, boot, problems } = pass;
  const usage = checkLimits(codegen.analysis, model, handlers, codegen.symbols.size);
  const program = emitProgram(codegen, { handlers, boot, usage });
  for (const { node, code, message, severity } of problems) {
    analysis.reporter[severity](node, code, message);
  }
  return program;
}
