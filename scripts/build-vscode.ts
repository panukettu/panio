/** Bundles the VS Code extension for Node: bun run build:vscode */
import { cp, rm } from "node:fs/promises";
import path from "node:path";

const EXTENSION = path.join(import.meta.dir, "../editors/vscode");
const DIST = path.join(EXTENSION, "dist");

await rm(DIST, { recursive: true, force: true });
await rm(path.join(EXTENSION, "node_modules"), { recursive: true, force: true });

const { outputs } = await Bun.build({
  entrypoints: [path.join(EXTENSION, "src/extension/index.ts")],
  outdir: DIST,
  naming: "extension.js",
  target: "node",
  format: "cjs",
  minify: true,
  external: ["vscode"],
  banner: 'const __bundleUrl=require("node:url").pathToFileURL(__filename).href;',
  define: {
    "import.meta.url": "__bundleUrl",
    "import.meta.resolve": "undefined",
  },
});
for (const { path: file, size } of outputs) {
  console.log(`${path.relative(process.cwd(), file)}  ${(size / 1024).toFixed(1)} KB`);
}
await cp(path.join(import.meta.dir, "../LICENSE"), path.join(EXTENSION, "LICENSE"));
