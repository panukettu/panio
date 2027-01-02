import type {
  BindingElement,
  ClassDeclaration,
  EnumDeclaration,
  FunctionDeclaration,
  ImportClause,
  ImportSpecifier,
  Node,
  ParameterDeclaration,
  ScriptKind,
  SourceFile,
  SyntaxKind,
  VariableDeclaration,
} from "tsrs/ast";

import type { ReadText } from "../shared/types.ts";

/** The pins of one signal of one hardware bus, e.g. `sda` of `i2c0`. */
export interface BusSignalPins {
  readonly bus: string;
  readonly signal: string;
  readonly pins: readonly number[];
}

/** What binds a name, or a pattern of names, in a file. */
export type Binding =
  | ImportSpecifier
  | ImportClause
  | VariableDeclaration
  | BindingElement
  | ParameterDeclaration
  | FunctionDeclaration
  | ClassDeclaration
  | EnumDeclaration;

export interface Finding {
  readonly node: Node;
  readonly code: number;
  readonly message: string;
}

/** Undefined when the node is fine. */
export type SubsetRule = (node: Node) => Finding | undefined;
export type SubsetRules = ReadonlyMap<SyntaxKind, SubsetRule>;

export interface SyntaxFinding {
  readonly line: number;
  readonly start: number;
  readonly endLine: number;
  readonly end: number;
  readonly code: number;
  readonly message: string;
}

/** Single-file bindings derived from imports and local variable declarations. */
export interface FileAliases {
  readonly boardNames: ReadonlySet<string>;
  readonly pinsNames: ReadonlySet<string>;
  readonly busNames: ReadonlyMap<string, string>;
  readonly halImports: ReadonlyMap<string, string>;
}

export interface LanguageDocument {
  readonly fileName: string;
  readonly text: string;
  readonly root: string;
  readonly readText: ReadText;
}

export interface CompletionCandidate {
  readonly label: string;
  readonly description: string;
  readonly documentation: string;
  readonly sortText?: string;
  readonly kind: "board" | "pin";
}

export interface HoverCard {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export interface RetainedFile {
  readonly sourceFile: SourceFile;
  readonly dispose: () => Promise<void>;
}

export interface SourceFileOptions {
  readonly scriptKind?: ScriptKind | undefined;
}

export interface SourceFileApi {
  readonly createSourceFile: (
    fileName: string,
    sourceText: string,
    options?: SourceFileOptions,
  ) => Promise<RetainedFile>;
  readonly close: () => Promise<void>;
}

/** Parses one source file and disposes its remote lease when `use` finishes. */
export interface SourceParser {
  readonly withSourceFile: <T>(
    fileName: string,
    text: string,
    use: (file: SourceFile) => T,
  ) => Promise<T | undefined>;
}
