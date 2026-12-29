import { existsSync } from "node:fs";
import path from "node:path";

import { type API, JsxEmit, type Program, type Diagnostic as TsDiagnostic } from "typescript/async";

import { canonical } from "./project.ts";
import { fromTypeScript } from "./reporter.ts";
import { COMPILER_OPTIONS, sourceLayer, virtualSources, withCompiler } from "./session.ts";
import type { Diagnostic, WebTypesOptions } from "./types.ts";

/** For pages without a `tsconfig.json`. The same as `@0xp/panio/tsconfig.web.json`, also below. */
const PAGE_OPTIONS = {
  ...COMPILER_OPTIONS,
  lib: [...COMPILER_OPTIONS.lib, "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
  customConditions: [],
  jsx: JsxEmit.ReactJSX,
  allowJs: true,
  /** Bun finds the files of imports like `"./style.css"`, which have no types. */
  noUncheckedSideEffectImports: false,
};

/** Imports of these give a page their URL, or their text. */
const ASSETS = "avif gif ico jpeg jpg mp3 mp4 otf png svg ttf txt wav webm webp woff woff2".split(
  " ",
);
const ASSET_TYPES = [
  ...ASSETS.map((extension) => [`*.${extension}`, "string"]),
  ["*.module.css", "Readonly<Record<string, string>>"],
]
  .map(([name, type]) => `declare module "${name}" { const value: ${type}; export default value; }`)
  .join("\n");

/** "JSX element implicitly has type 'any'", for each element if the types of JSX are missing. */
const UNTYPED_ELEMENT = 7026;

interface Pages {
  readonly root: string;
  /** Exists on disk or unsaved. */
  readonly config: string | undefined;
  readonly layer: ReturnType<typeof virtualSources>;
}

function locatePages(options: WebTypesOptions): Pages {
  const root = canonical(path.resolve(options.projectRoot));
  const layer = virtualSources({ ...options, projectRoot: root }, new Map());
  const config = path.join(canonical(path.join(root, options.directory)), "tsconfig.json");
  const isThere = layer.files.has(config) || existsSync(config);
  return { root, config: isThere ? config : undefined, layer };
}

async function configuredProgram(api: API, { layer }: Pages, config: string): Promise<Program> {
  const snapshot = await api.createSnapshot({
    fileSystem: sourceLayer(layer),
    openProjects: [config],
  });
  const project = snapshot.getConfiguredProject(config);
  if (project === undefined) {
    throw new Error(`TypeScript did not open ${config}`);
  }
  return project.program;
}

async function defaultProgram(
  api: API,
  { root, layer }: Pages,
  { scripts }: WebTypesOptions,
): Promise<Program> {
  const assets = path.join(root, ".panio/assets.d.ts");
  const files = new Map([...layer.files, [assets, ASSET_TYPES]]);
  const rootFiles = [...scripts.map((file) => canonical(path.join(root, file))), assets];
  const snapshot = await api.createSnapshot({
    fileSystem: sourceLayer({ ...layer, files }),
    createPrograms: [{ rootFiles, compilerOptions: PAGE_OPTIONS }],
  });
  return snapshot.operation.createdPrograms[0];
}

/** Like `tsc`, reports what is wrong with the config or the syntax before the errors it causes. */
async function findErrors(program: Program): Promise<readonly TsDiagnostic[]> {
  const [config, options, syntax, global, semantic] = await Promise.all([
    program.getConfigFileParsingDiagnostics(),
    program.getProgramDiagnostics(),
    program.getSyntacticDiagnostics(),
    program.getGlobalDiagnostics(),
    program.getSemanticDiagnostics(),
  ]);
  const stages = [[...config, ...options], syntax, [...global, ...semantic]];
  return (
    stages
      .map((errors) => errors.filter(({ fileName }) => !fileName?.includes("/node_modules/")))
      .find((errors) => errors.length > 0) ?? []
  );
}

/** Typechecks the scripts of the pages in a process of its own; there is none without scripts. */
export async function checkWebTypes(options: WebTypesOptions): Promise<readonly Diagnostic[]> {
  if (options.scripts.length === 0) {
    return [];
  }
  const pages = locatePages(options);
  const { root, config } = pages;
  const errors = await withCompiler(root, async (api) =>
    findErrors(
      await (config ? configuredProgram(api, pages, config) : defaultProgram(api, pages, options)),
    ),
  );
  const firstUntyped = errors.find(({ code }) => code === UNTYPED_ELEMENT);
  return errors
    .filter((error) => error.code !== UNTYPED_ELEMENT || error === firstUntyped)
    .map((error) => ({
      ...fromTypeScript(root, error),
      ...(error.fileName === undefined && config && { file: path.relative(root, config) }),
    }));
}
