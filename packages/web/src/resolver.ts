import { existsSync } from "node:fs";
import path from "node:path";

/** Where the bundles of a project have looked. */
interface Seen {
  readonly folders: Set<string>;
  readonly packages: Set<string>;
}

const PACKAGE = /^(?:@[^/]+\/)?[^./@][^/]*/u;
const projects = new Map<string, Seen>();

function addFolders(folders: Set<string>, directory: string): void {
  if (!folders.has(directory)) {
    folders.add(directory);
    addFolders(folders, path.dirname(directory));
  }
}

function addPackage({ packages }: Seen, specifier: string): void {
  const [name] = PACKAGE.exec(specifier) ?? [];
  if (name !== undefined) {
    packages.add(name);
  }
}

function seenIn(projectRoot: string): Seen {
  const seen = projects.get(projectRoot) ?? { folders: new Set(), packages: new Set() };
  projects.set(projectRoot, seen);
  addFolders(seen.folders, projectRoot);
  return seen;
}

/** Packages can be links, whose own place is not above the files behind them. */
function withPackages(folder: string, { packages }: Seen): readonly string[] {
  const modules = path.join(folder, "node_modules");
  return existsSync(modules)
    ? [folder, modules, ...Array.from(packages, (name) => path.join(modules, name))]
    : [folder];
}

/** Bun remembers what a folder holds until its runtime has looked for a missing file there. */
function forget(directory: string): void {
  try {
    Bun.resolveSync(path.join(directory, ".missing"), path.parse(directory).root);
  } catch {
    /* There is no such file. */
  }
}

function forgetAll(seen: Seen): void {
  const folders = new Set([...seen.folders].flatMap((folder) => withPackages(folder, seen)));
  for (const folder of folders) {
    forget(folder);
  }
}

/** Bun only tells what it has read if all of it was fine. */
function noteInputs(seen: Seen, { metafile }: Bun.BuildOutput): void {
  for (const [file, { imports }] of Object.entries(metafile?.inputs ?? {})) {
    addFolders(seen.folders, path.dirname(file));
    for (const { original = "" } of imports) {
      addPackage(seen, original);
    }
  }
}

/** Costs errors their position, so it is not for a bundle whose errors anyone reads. */
function watcher(seen: Seen): Bun.BunPlugin {
  return {
    name: "panio-watcher",
    setup: (build) => {
      build.onLoad({ filter: /./u }, ({ path: file }) => {
        addFolders(seen.folders, path.dirname(file));
        return undefined;
      });
      build.onResolve({ filter: PACKAGE }, ({ path: specifier }) => {
        addPackage(seen, specifier);
        return undefined;
      });
    },
  };
}

/** Bundles with the packages and configs as they are now, also if this process has read them. */
export async function buildFresh(
  projectRoot: string,
  config: Bun.BuildConfig,
): Promise<Bun.BuildOutput> {
  const seen = seenIn(projectRoot);
  forgetAll(seen);
  const output = await Bun.build({ ...config, metafile: true, absPaths: ["metafile"] });
  if (output.success) {
    noteInputs(seen, output);
  } else {
    await Bun.build({ ...config, plugins: [watcher(seen)] });
  }
  return output;
}
