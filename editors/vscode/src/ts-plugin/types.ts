import type ts from "ts5";

import type { ReadText } from "../shared/types.ts";

/** The module of the running `tsserver`; its enums differ between versions of TypeScript. */
export type TypeScript = typeof ts;

export interface PluginContext {
  readonly ts: TypeScript;
  /** Without the changes of this plugin. */
  readonly languageService: ts.LanguageService;
  readonly root: string;
  readonly readText: ReadText;
}

/** A position in a file of a typechecked program. */
export interface Place {
  readonly ts: TypeScript;
  readonly checker: ts.TypeChecker;
  readonly node: ts.Node;
}

/** The pins of one signal of one hardware bus, e.g. `sda` of `i2c0`. */
export interface BusSignalPins {
  readonly bus: string;
  readonly signal: string;
  readonly pins: readonly number[];
}

/** What binds a name, or a pattern of names, in a file. */
export type Binding =
  | ts.ImportSpecifier
  | ts.ImportClause
  | ts.VariableDeclaration
  | ts.BindingElement
  | ts.ParameterDeclaration
  | ts.FunctionDeclaration
  | ts.ClassDeclaration;

export interface Finding {
  readonly node: ts.Node;
  readonly code: number;
  readonly message: string;
}

/** Undefined when the node is fine. */
export type SubsetRule = (node: ts.Node) => Finding | undefined;
export type SubsetRules = ReadonlyMap<ts.SyntaxKind, SubsetRule>;
