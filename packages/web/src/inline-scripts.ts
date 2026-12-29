import { existsSync } from "node:fs";
import path from "node:path";

import type { WebProblem } from "./types.ts";

interface Page {
  /** Relative to the folder of the pages. */
  readonly name: string;
  /** Relative to the project. */
  readonly file: string;
  readonly text: string;
  /** Absolute path of the files that are served as they are. */
  readonly publicRoot: string;
}

interface InlineScript {
  readonly type: string;
  readonly chunks: string[];
}

const JAVASCRIPT = /^(?:|module|(?:text|application)\/javascript)$/iu;
const URL_IMPORT = /^(?:\/|[a-z][\w+.-]*:)/iu;
/** Either can send an import anywhere. */
const REDIRECT = `base[href], script[type="importmap" i]`;

function hasRedirects(page: string): boolean {
  let isFound = false;
  new HTMLRewriter().on(REDIRECT, { element: () => void (isFound = true) }).transform(page);
  return isFound;
}

function inlineScripts(page: string): readonly InlineScript[] {
  const scripts: InlineScript[] = [];
  new HTMLRewriter()
    .on("script:not([src])", {
      element: (script) => {
        scripts.push({ type: script.getAttribute("type") ?? "", chunks: [] });
      },
      text: ({ text }) => {
        scripts.at(-1)?.chunks.push(text);
      },
    })
    .transform(page);
  return scripts;
}

/** None for broken syntax, which only the browser can report. */
function importsOf(script: string): readonly string[] {
  try {
    const found = new Bun.Transpiler({ loader: "js" }).scanImports(script);
    return found.filter(({ kind }) => kind !== "require-call").map((entry) => entry.path);
  } catch {
    return [];
  }
}

function isServed({ name, publicRoot }: Page, specifier: string): boolean {
  const { pathname } = new URL(specifier, `file:///${encodeURI(name)}`);
  return existsSync(path.join(publicRoot, decodeURIComponent(pathname)));
}

/** Whether the browser finds a module that Bun has left to it. */
function isFound(page: Page, specifier: string): boolean {
  return specifier.startsWith(".") ? isServed(page, specifier) : URL_IMPORT.test(specifier);
}

function problemAt({ file, text }: Page, script: string, specifier: string): WebProblem {
  const quoted = new RegExp(`["'\`]${RegExp.escape(specifier)}["'\`]`, "u");
  const start = text.indexOf(script) + Math.max(0, script.search(quoted));
  const lines = text.slice(0, start).split("\n");
  const source = specifier.startsWith(".") ? specifier : "./main.ts";
  return {
    file,
    line: lines.length,
    col: (lines.at(-1)?.length ?? 0) + 1,
    message:
      `"${specifier}" is not bundled in a script inside a page; put the script in a file ` +
      `and load it with <script type="module" src="${source}">`,
  };
}

/** Bun does not look at the scripts inside a page, so nothing answers what they import. */
export function inlineProblems(page: Page): readonly WebProblem[] {
  if (hasRedirects(page.text)) {
    return [];
  }
  return inlineScripts(page.text)
    .filter(({ type }) => JAVASCRIPT.test(type))
    .map(({ chunks }) => chunks.join(""))
    .flatMap((script) =>
      importsOf(script)
        .filter((specifier) => !isFound(page, specifier))
        .map((specifier) => problemAt(page, script, specifier)),
    );
}
