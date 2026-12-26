import { checkLimits } from "./emit/limits.ts";
import { emitProgram } from "./emit/program.ts";
import { createScope } from "./lower/functions.ts";
import { lowerHandlers } from "./lower/handlers.ts";
import { lowerStatement } from "./lower/statements.ts";
import type { Analysis, Codegen, GeneratedProgram, OwnershipModel, ProgramModel } from "./types.ts";

function watchedFields({ registrations }: ProgramModel): ReadonlyMap<string, number> {
  const names = registrations.flatMap((entry) =>
    entry.kind === "watch" ? [entry.field.name] : [],
  );
  return new Map([...new Set(names)].map((name, bit) => [name, bit]));
}

function createCodegen(
  analysis: Analysis,
  model: ProgramModel,
  ownership: OwnershipModel,
): Codegen {
  return {
    analysis,
    model,
    ownership,
    watched: watchedFields(model),
    units: new Map(),
    functions: new Map(),
    channels: new Map(),
    arrays: new Map(),
    texts: new Map(),
    flashReads: new Map(),
    symbols: new Map(),
    snippets: new Set(),
    cNames: new Set(),
  };
}

function lowerBoot(codegen: Codegen): readonly string[] {
  const scope = createScope(codegen);
  for (const statement of codegen.model.boot) {
    lowerStatement(scope, statement);
  }
  return [...scope.temporaries, ...scope.lines];
}

/** Turns an analyzed program into C. The result is only valid when nothing was reported. */
export function generate(
  analysis: Analysis,
  model: ProgramModel,
  ownership: OwnershipModel,
): GeneratedProgram {
  const codegen = createCodegen(analysis, model, ownership);
  const boot = lowerBoot(codegen);
  const handlers = lowerHandlers(codegen);
  const usage = checkLimits(analysis, model, handlers, codegen.symbols.size);
  return emitProgram(codegen, { handlers, boot, usage });
}
