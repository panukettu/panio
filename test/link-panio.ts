import { existsSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import path from "node:path";

/** Installs this repository as the `@0xp/panio` package of a project. */
export async function linkPanio(projectRoot: string): Promise<void> {
  const scope = path.join(projectRoot, "node_modules/@0xp");
  await mkdir(scope, { recursive: true });
  await symlink(path.join(import.meta.dir, ".."), path.join(scope, "panio"));
}

/** Installs the Preact of this repository, which only tests use, in a project. */
export async function linkPreact(projectRoot: string): Promise<void> {
  await symlink(
    path.join(import.meta.dir, "../node_modules/preact"),
    path.join(projectRoot, "node_modules/preact"),
  );
}

/** Reuse the packages found by doctor while keeping the HAL cache empty. */
export async function linkBuildPackages(source: string, cache: string): Promise<void> {
  await mkdir(cache, { recursive: true });
  for (const kind of ["sdks", "toolchains"]) {
    const root = path.resolve(source, kind);
    if (existsSync(root)) {
      await symlink(root, path.join(cache, kind), "junction");
    }
  }
}
