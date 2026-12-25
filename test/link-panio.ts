import { mkdir, symlink } from "node:fs/promises";
import path from "node:path";

/** Installs this repository as the `panio` package of a project. */
export async function linkPanio(projectRoot: string): Promise<void> {
  const modules = path.join(projectRoot, "node_modules");
  await mkdir(modules);
  await symlink(path.join(import.meta.dir, ".."), path.join(modules, "panio"));
}
