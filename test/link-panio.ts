import { existsSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..");

/** Installs what every project has: this repository as `@0xp/panio`, and the types of Bun. */
export async function linkPanio(projectRoot: string): Promise<void> {
  const modules = path.join(projectRoot, "node_modules");
  await mkdir(path.join(modules, "@0xp"), { recursive: true });
  await symlink(ROOT, path.join(modules, "@0xp/panio"));
  await mkdir(path.join(modules, "@types"), { recursive: true });
  await symlink(path.join(ROOT, "node_modules/@types/bun"), path.join(modules, "@types/bun"));
}

/** Installs the Preact of this repository, which only tests use, in a project. */
export async function linkPreact(projectRoot: string): Promise<void> {
  await symlink(
    path.join(ROOT, "node_modules/preact"),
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
