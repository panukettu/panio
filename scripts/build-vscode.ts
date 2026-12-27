/** Bundles the VS Code extension and its tsserver plugin: bun run build:vscode */
import { cp } from "node:fs/promises";
import path from "node:path";

const EXTENSION = path.join(import.meta.dir, "../editors/vscode");
const DIST = path.join(EXTENSION, "dist");

interface Bundle {
  readonly name: string;
  readonly entry: string;
  readonly external: string[];
}

const BUNDLES: readonly Bundle[] = [
  { name: "extension", entry: "src/extension/index.ts", external: ["vscode"] },
  { name: "ts-plugin", entry: "src/ts-plugin/index.ts", external: [] },
];

/** `tsserver` looks for plugins by package name in the `node_modules` of the extension. */
const PLUGIN_PACKAGE = {
  "package.json": `${JSON.stringify({ name: "panio-ts-plugin", version: "0.0.0", main: "index.js" }, null, 2)}\n`,
  "index.js": `const m = require("../../dist/ts-plugin.js");\nmodule.exports = m.default ?? m;\n`,
};

for (const { name, entry, external } of BUNDLES) {
  const { outputs } = await Bun.build({
    entrypoints: [path.join(EXTENSION, entry)],
    outdir: DIST,
    naming: `${name}.js`,
    target: "node",
    format: "cjs",
    external,
  });
  for (const { path: file, size } of outputs) {
    console.log(`${path.relative(process.cwd(), file)}  ${(size / 1024).toFixed(1)} KB`);
  }
}
for (const [name, content] of Object.entries(PLUGIN_PACKAGE)) {
  await Bun.write(path.join(EXTENSION, "node_modules/panio-ts-plugin", name), content);
}
await cp(path.join(import.meta.dir, "../LICENSE"), path.join(EXTENSION, "LICENSE"));
