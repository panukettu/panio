import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import type { SourceFile } from "tsrs/ast";
import { API } from "tsrs/async";
import type { Disposable as TsrsDisposable, ExtensionAPI, TypeScriptSDK } from "tsrs/vscode";
import * as vscode from "vscode";

import { scriptKindFor } from "../language/ast.ts";
import type { RetainedFile, SourceFileApi, SourceParser } from "../language/types.ts";

const TS_EXTENSION_IDS = [
  "TypeScriptTeam.native-preview",
  "TypeScriptTeam.vscode-typescript",
] as const;

function isExtensionApi(value: unknown): value is ExtensionAPI {
  return (
    typeof value === "object" &&
    value !== null &&
    "onLanguageServerInitialized" in value &&
    typeof value.onLanguageServerInitialized === "function"
  );
}

async function loadExtensionApi(id: string): Promise<ExtensionAPI | undefined> {
  const extension = vscode.extensions?.getExtension(id);
  if (extension === undefined) {
    return undefined;
  }
  try {
    const exports: unknown = extension.isActive ? extension.exports : await extension.activate();
    return isExtensionApi(exports) ? exports : undefined;
  } catch {
    return undefined;
  }
}

async function findExtensionApi(): Promise<ExtensionAPI | undefined> {
  for (const id of TS_EXTENSION_IDS) {
    const api = await loadExtensionApi(id);
    if (api !== undefined) {
      return api;
    }
  }
  return undefined;
}

function platformPackages(): readonly string[] {
  if (process.platform !== "linux") {
    return [`@tsrs/${process.platform}-${process.arch}`];
  }
  const isMusl =
    existsSync("/usr/bin/ldd") && readFileSync("/usr/bin/ldd", "utf8").includes("musl");
  const primary = isMusl ? "musl" : "gnu";
  const secondary = isMusl ? "gnu" : "musl";
  return [`@tsrs/linux-${process.arch}-${primary}`, `@tsrs/linux-${process.arch}-${secondary}`];
}

function realpathOrSame(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

function resolveFrom(anchor: string, specifier: string): string | undefined {
  try {
    return realpathOrSame(createRequire(realpathOrSame(anchor)).resolve(specifier));
  } catch {
    return undefined;
  }
}

function binaryFromTsrsPackage(tsrsPkg: string): string | undefined {
  const exe = process.platform === "win32" ? "tsrs.exe" : "tsrs";
  for (const pkg of platformPackages()) {
    const manifest = resolveFrom(tsrsPkg, `${pkg}/package.json`);
    const candidate = manifest === undefined ? undefined : path.join(path.dirname(manifest), exe);
    if (candidate !== undefined && existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function binaryInDirectory(directory: string): string | undefined {
  const projectAnchor = path.join(directory, "package.json");
  const panioPkg = resolveFrom(projectAnchor, "@0xp/panio/package.json");
  const anchors = panioPkg === undefined ? [projectAnchor] : [panioPkg, projectAnchor];
  for (const anchor of anchors) {
    const tsrsPkg = resolveFrom(anchor, "tsrs/package.json");
    const binary = tsrsPkg === undefined ? undefined : binaryFromTsrsPackage(tsrsPkg);
    if (binary !== undefined) {
      return binary;
    }
  }
  return undefined;
}

export function findTsrsBinary(roots: readonly string[]): string | undefined {
  const explicit = [process.env["TSRS_BINARY"], process.env["PANIO_TSGO_BIN"]].find(
    (value) => value !== undefined && value !== "",
  );
  if (explicit !== undefined && existsSync(explicit)) {
    return explicit;
  }
  const folders = vscode.workspace.workspaceFolders?.map(({ uri }) => uri.fsPath) ?? [];
  const directories = [...new Set([...roots, ...folders])];
  for (const directory of directories) {
    const binary = binaryInDirectory(directory);
    if (binary !== undefined) {
      return binary;
    }
  }
  return undefined;
}

async function openLspApi(sdk: TypeScriptSDK): Promise<SourceFileApi | undefined> {
  try {
    const pipe = await sdk.initializeAPIConnection();
    return await API.fromLSPConnection({ pipe });
  } catch {
    return undefined;
  }
}

async function closeQuietly(api: SourceFileApi | undefined): Promise<void> {
  if (api === undefined) {
    return;
  }
  try {
    await api.close();
  } catch {
    // Ignore errors when shutting down a restarted or already-closed server.
  }
}

async function openSourceFile(
  api: SourceFileApi,
  fileName: string,
  text: string,
): Promise<RetainedFile | undefined> {
  try {
    return await api.createSourceFile(fileName, text.toWellFormed(), {
      scriptKind: scriptKindFor(fileName),
    });
  } catch {
    return undefined;
  }
}

async function disposeQuietly(file: RetainedFile): Promise<void> {
  try {
    await file.dispose();
  } catch {
    // Ignore lease disposal errors if the server restarted mid-request.
  }
}

/** Connects to the active TS7/tsrs LSP extension, or falls back to a workspace `tsrs` binary. */
export class TsrsClient implements SourceParser {
  readonly #getRoots: () => readonly string[];
  readonly #ready = new vscode.EventEmitter<void>();
  readonly onDidReady = this.#ready.event;
  readonly #attach: Promise<void>;
  #subscription: TsrsDisposable | undefined;
  #api: SourceFileApi | undefined;
  #connecting: Promise<SourceFileApi | undefined> | undefined;
  #generation = 0;
  #disposed = false;

  constructor(getRoots: () => readonly string[]) {
    this.#getRoots = getRoots;
    this.#attach = this.#attachLsp();
  }

  async withSourceFile<T>(
    fileName: string,
    text: string,
    use: (file: SourceFile) => T,
  ): Promise<T | undefined> {
    const api = await this.#resolveApi();
    if (api === undefined || this.#disposed) {
      return undefined;
    }
    const retained = await openSourceFile(api, fileName, text);
    if (retained === undefined) {
      this.#dropApi(api);
      return undefined;
    }
    try {
      return use(retained.sourceFile);
    } finally {
      await disposeQuietly(retained);
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#generation += 1;
    this.#subscription?.dispose();
    this.#subscription = undefined;
    const current = this.#api;
    const pending = this.#connecting;
    this.#api = undefined;
    this.#connecting = undefined;
    this.#ready.dispose();
    await closeQuietly(current);
    await pending;
  }

  async #attachLsp(): Promise<void> {
    const extensionApi = await findExtensionApi();
    if (extensionApi === undefined || this.#disposed) {
      return;
    }
    this.#subscription = extensionApi.onLanguageServerInitialized((sdk) => {
      this.#handleSdk(sdk);
    });
  }

  #handleSdk(sdk: TypeScriptSDK): void {
    if (this.#disposed) {
      return;
    }
    this.#generation += 1;
    const generation = this.#generation;
    const previous = this.#api;
    this.#api = undefined;
    void closeQuietly(previous);
    this.#connecting = this.#connectSdk(sdk, generation);
  }

  async #connectSdk(sdk: TypeScriptSDK, generation: number): Promise<SourceFileApi | undefined> {
    const api = await openLspApi(sdk);
    if (api === undefined) {
      return undefined;
    }
    if (this.#disposed || this.#generation !== generation) {
      await closeQuietly(api);
      return undefined;
    }
    this.#api = api;
    this.#ready.fire();
    return api;
  }

  #dropApi(api: SourceFileApi): void {
    if (this.#api === api) {
      this.#api = undefined;
    }
    void closeQuietly(api);
  }

  async #awaitConnecting(): Promise<SourceFileApi | undefined> {
    while (!this.#disposed && this.#api === undefined && this.#connecting !== undefined) {
      const pending = this.#connecting;
      const api = await pending;
      if (this.#connecting === pending) {
        this.#connecting = undefined;
      }
      if (api !== undefined) {
        return this.#disposed ? undefined : api;
      }
    }
    return this.#disposed ? undefined : this.#api;
  }

  async #resolveApi(): Promise<SourceFileApi | undefined> {
    await this.#attach;
    const connected = await this.#awaitConnecting();
    if (connected !== undefined || this.#disposed) {
      return connected;
    }
    if (this.#api !== undefined) {
      return this.#api;
    }
    if (this.#connecting !== undefined) {
      return this.#awaitConnecting();
    }
    return this.#startFallback();
  }

  #startFallback(): SourceFileApi | undefined {
    if (this.#disposed) {
      return undefined;
    }
    if (this.#api !== undefined) {
      return this.#api;
    }
    const binary = findTsrsBinary(this.#getRoots());
    if (binary === undefined) {
      return undefined;
    }
    const api = new API({ tsserverPath: binary });
    this.#api = api;
    return api;
  }
}
