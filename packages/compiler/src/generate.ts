import type { Node } from "typescript/ast";

import { conditionReads } from "./analysis/conditions.ts";
import { isPolled } from "./analysis/usage.ts";
import { checkLimits } from "./emit/limits.ts";
import { emitProgram } from "./emit/program.ts";
import { arrayOf, createElements } from "./lower/arrays.ts";
import { createScope } from "./lower/functions.ts";
import { lowerHandlers, valueName } from "./lower/handlers.ts";
import { lowerRoutes } from "./lower/http.ts";
import { poolArrays } from "./lower/pools.ts";
import { inRegion } from "./lower/regions.ts";
import { forgetValues, settle } from "./lower/sizes.ts";
import { lowerStatement } from "./lower/statements.ts";
import { tagCode } from "./lower/unions.ts";
import { symbolName } from "./lower/values.ts";
import type {
  Codegen,
  DiagnosticCode,
  FunctionScope,
  GeneratedProgram,
  Handler,
  ProgramModel,
  Reporter,
  RouteHandler,
} from "./types.ts";

/** What to compile, and the sizes that all passes share. */
type Input = Pick<
  Codegen,
  | "analysis"
  | "model"
  | "ownership"
  | "capacities"
  | "rings"
  | "pools"
  | "elements"
  | "inferences"
  | "conditions"
  | "symbolBytes"
>;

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
  readonly routes: readonly RouteHandler[];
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
    checkedElements: new Map(),
    pointers: new Map(),
    counted: new Map(),
    flows: [],
    matches: [],
    texts: new Map(),
    flashReads: new Map(),
    headerReads: new Map(),
    symbols: new Map(),
    json: new Map(),
    watchedValues: new Map(),
    snippets: new Set(),
    labels: new Map(),
    cNames: new Set(),
  };
}

/** Arrays in `program.state` exist even if no code uses them. Those on the heap are created first. */
function lowerState(scope: FunctionScope): void {
  const { analysis, model, watched } = scope.codegen;
  for (const field of model.state.values()) {
    if (field.kind === "array" && analysis.heap?.arrays.has(field.array) !== true) {
      arrayOf(createScope(scope.codegen), field.array);
    } else if (field.kind === "array") {
      const bit = watched.get(field.name);
      createElements(scope, field.array);
      scope.lines.push(...(bit === undefined ? [] : [`g_state.${field.cName}->watch = ${bit};`]));
    }
  }
}

/** What the functions that are watched from here on give before the code behind this point runs. */
function lowerFirstValues({ codegen, lines }: FunctionScope, bootedAt: number): void {
  const checked = codegen.model.registrations.filter((registration) => !isPolled(registration));
  for (const registration of checked) {
    if (registration.kind === "value" && registration.bootedAt === bootedAt) {
      lines.push(`first_${valueName(codegen, registration)}();`);
    }
  }
}

function lowerBoot(codegen: Codegen): readonly string[] {
  const scope = createScope(codegen);
  inRegion(scope, "block", codegen.model.node, () => {
    lowerState(scope);
    const { boot } = codegen.model;
    for (const [index, statement] of boot.entries()) {
      lowerFirstValues(scope, index);
      lowerStatement(scope, statement);
    }
    lowerFirstValues(scope, boot.length);
  });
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

/** Code can ask for variants that the program never creates. */
function nameTags(codegen: Codegen): void {
  const shapes = [...codegen.analysis.project.structs.values()].flatMap(({ union }) => union ?? []);
  for (const tag of shapes.flatMap(({ variants }) => variants.flatMap(({ tags }) => tags))) {
    tagCode(codegen, tag);
  }
}

function runPass(input: Input): Pass {
  const problems: Problem[] = [];
  const analysis = { ...input.analysis, reporter: collectInto(problems) };
  const codegen = createCodegen({ ...input, analysis });
  nameTags(codegen);
  const boot = lowerBoot(codegen);
  const handlers = lowerHandlers(codegen);
  return { codegen, boot, handlers, routes: lowerRoutes(codegen), problems };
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

/** Arrays can only share their room once all sizes are known, which then takes one more pass. */
function shareRooms(input: Input): Pass {
  const pass = runPasses(input);
  const pools = poolArrays(pass.codegen);
  if (pools.size === 0) {
    return pass;
  }
  forgetValues(pass.codegen);
  return runPasses({ ...input, pools });
}

interface Emitted {
  readonly pass: Pass;
  readonly program: GeneratedProgram;
}

function emit(input: Omit<Input, "inferences" | "pools">): Emitted {
  const pass = shareRooms({ ...input, inferences: new Map(), pools: new Map() });
  const { codegen, handlers, routes, boot } = pass;
  for (const { symbols } of input.model.persist.values()) {
    for (const text of symbols.keys()) {
      symbolName(codegen, text);
    }
  }
  const usage = checkLimits(codegen, handlers);
  return { pass, program: emitProgram(codegen, { handlers, routes, boot, usage }) };
}

/** Holds the names of all symbols that the drivers have, and of most others. */
const SYMBOL_BYTES = 16;

/** Which symbols there are is only known in the end, so a longer name takes another round. */
function emitForSymbols(input: Omit<Input, "inferences" | "pools" | "symbolBytes">): Emitted {
  const emitted = emit({ ...input, symbolBytes: SYMBOL_BYTES });
  const names = [...emitted.pass.codegen.symbols.keys()];
  const symbolBytes = Math.max(0, ...names.map((name) => new TextEncoder().encode(name).length));
  return symbolBytes > SYMBOL_BYTES ? emit({ ...input, symbolBytes }) : emitted;
}

/** Turns an analyzed program into C. The result is only valid when nothing was reported. */
export function generate(
  analyzed: Omit<Input, "inferences" | "pools" | "conditions" | "symbolBytes">,
): GeneratedProgram {
  const { analysis, model, ownership } = analyzed;
  const conditions = conditionReads(analysis, model, ownership);
  const { pass, program } = emitForSymbols({ ...analyzed, conditions });
  const { problems } = pass;
  for (const { node, code, message, severity } of problems) {
    analysis.reporter[severity](node, code, message);
  }
  return program;
}
