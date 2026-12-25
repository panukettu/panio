import { mkdir, symlink } from "node:fs/promises";
import path from "node:path";

/** Installs this repository as the `@0xp/panio` package of a project. */
export async function linkPanio(projectRoot: string): Promise<void> {
  const scope = path.join(projectRoot, "node_modules/@0xp");
  await mkdir(scope, { recursive: true });
  await symlink(path.join(import.meta.dir, ".."), path.join(scope, "panio"));
}
