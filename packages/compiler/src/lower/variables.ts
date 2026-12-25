import {
  type BindingElement,
  type Identifier,
  type Node,
  type ObjectBindingPattern,
  SyntaxKind,
  type VariableDeclaration,
  isAwaitExpression,
  isIdentifier,
  isObjectBindingPattern,
} from "typescript/ast";

import { evaluate, isStaticVariable } from "../analysis/constants.ts";
import { bindingElementRef, isAlias, propertyKey } from "../analysis/refs.ts";
import { ownDescendants } from "../ast.ts";
import { cIdentifier, declare, isNumeric, sizedType } from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type { CType, Expr, FunctionScope } from "../types.ts";
import { lowerAs, lowerExpression, memberType, stateExpr } from "./expressions.ts";
import { commonNumber } from "./numbers.ts";
import { INVALID, coerce, fail, localName, zeroOf } from "./values.ts";

const LEXICAL_SCOPES = new Set([
  SyntaxKind.Block,
  SyntaxKind.ForStatement,
  SyntaxKind.CaseClause,
  SyntaxKind.DefaultClause,
  SyntaxKind.SourceFile,
]);

const LOOPS = new Set([SyntaxKind.ForStatement, SyntaxKind.WhileStatement, SyntaxKind.DoStatement]);

function contains(outer: Node, inner: Node): boolean {
  return outer.pos <= inner.pos && inner.end <= outer.end;
}

/** Whether `use` can run after the task resumed from `pause`, directly or in the next iteration. */
function canFollow(use: Node, pause: Node, loops: readonly Node[]): boolean {
  const isShared = loops.some((loop) => contains(loop, use) && contains(loop, pause));
  return isShared || use.pos >= pause.end;
}

/** C locals are lost when a task pauses, so variables read after an `await` live in the frame. */
function outlivesAwait({ codegen }: FunctionScope, declaration: Node): boolean {
  let owner = declaration.parent;
  while (!LEXICAL_SCOPES.has(owner.kind)) {
    owner = owner.parent;
  }
  const nodes = [owner, ...ownDescendants(owner)];
  const loops = nodes.filter(({ kind }) => LOOPS.has(kind));
  const pauses = nodes.filter((node) => isAwaitExpression(node) && node.pos >= declaration.end);
  const uses = nodes.filter(isIdentifier).filter((name) => {
    const binding = resolveBinding(codegen.analysis.project, name);
    return binding?.kind === "declaration" && binding.node === declaration;
  });
  return uses
    .filter((name) => name.parent !== declaration)
    .some((use) => pauses.some((pause) => canFollow(use, pause, loops)));
}

function defineLocal(scope: FunctionScope, name: Identifier, type: CType, value: string): void {
  const declaration = name.parent;
  const cName = localName(scope, name.text);
  if (scope.unit?.suspends === true && outlivesAwait(scope, declaration)) {
    scope.frameFields.push({ name: cName, type });
    scope.locals.set(declaration, { code: `f->${cName}`, type });
    scope.lines.push(`f->${cName} = ${value};`);
    return;
  }
  scope.locals.set(declaration, { code: cName, type });
  scope.lines.push(`${declare(type, cName)} = ${value};`, `(void)${cName};`);
}

function declaredType(scope: FunctionScope, name: Identifier): CType | undefined {
  const fact = scope.codegen.analysis.project.facts.ofNode.get(name);
  const type = fact && sizedType(fact);
  if (type === undefined || type.kind === "void") {
    const text = fact?.kind === "unsupported" ? fact.text : "void";
    fail(scope, name, `\`${name.text}\` has type \`${text}\`, which has no fixed-size C layout`);
    return undefined;
  }
  return type;
}

function isUnsized(scope: FunctionScope, name: Identifier): boolean {
  return scope.codegen.analysis.project.facts.ofNode.get(name)?.kind === "number";
}

/** A plain `number` takes the size of its first value. */
function defineFromValue(scope: FunctionScope, name: Identifier, node: Node, value: Expr): void {
  const type =
    isUnsized(scope, name) && isNumeric(value.type)
      ? commonNumber({ left: value, right: value })
      : declaredType(scope, name);
  if (type !== undefined && value !== INVALID) {
    defineLocal(scope, name, type, coerce(scope, node, value, type));
  }
}

function lowerNamed(scope: FunctionScope, name: Identifier, value: Node | undefined): void {
  if (value !== undefined && isUnsized(scope, name)) {
    defineFromValue(scope, name, value, lowerExpression(scope, value));
    return;
  }
  const type = declaredType(scope, name);
  if (type !== undefined) {
    const code = value === undefined ? zeroOf(type) : lowerAs(scope, value, type);
    defineLocal(scope, name, type, code);
  }
}

/* ---- Destructuring ---- */

/** `undefined` for elements with a default value, which the device does not support. */
function elementKey({ propertyName, name, initializer }: BindingElement): string | undefined {
  const key = propertyName ?? name;
  return key && initializer === undefined ? propertyKey(key) : undefined;
}

function elementValue(
  scope: FunctionScope,
  element: BindingElement,
  source: () => Expr,
): Expr | undefined {
  const ref = bindingElementRef(scope.codegen.analysis, element);
  if (ref?.kind === "stateField") {
    return stateExpr(scope, ref.name);
  }
  const key = elementKey(element);
  const owner = source();
  const type = key === undefined ? undefined : memberType(owner.type, key);
  return key === undefined || type === undefined
    ? undefined
    : { code: `${owner.code}.${cIdentifier(key)}`, type };
}

/** Evaluates the destructured value once, when the first element needs it. */
function sharedSource(scope: FunctionScope, value: Node): () => Expr {
  let source: Expr | undefined;
  return () => {
    if (source === undefined) {
      const { code, type } = lowerExpression(scope, value);
      const cName = localName(scope, "source");
      scope.lines.push(`${declare(type, cName)} = ${code};`);
      source = { code: cName, type };
    }
    return source;
  };
}

function isStaticElement({ codegen }: FunctionScope, element: BindingElement): boolean {
  const { analysis } = codegen;
  const isConstant = element.name !== undefined && evaluate(analysis, element.name) !== undefined;
  return isConstant || isAlias(analysis, element);
}

function lowerPattern(scope: FunctionScope, pattern: ObjectBindingPattern, value: Node): void {
  const source = sharedSource(scope, value);
  for (const element of pattern.elements) {
    const isStatic = isStaticElement(scope, element);
    const expr = isStatic ? undefined : elementValue(scope, element, source);
    if (expr !== undefined && element.name !== undefined && isIdentifier(element.name)) {
      defineFromValue(scope, element.name, element, expr);
    } else if (!isStatic) {
      fail(scope, element, "only fields of plain structs can be destructured, one level at a time");
    }
  }
}

export function lowerVariable(scope: FunctionScope, node: VariableDeclaration): void {
  const { name, initializer } = node;
  if (isObjectBindingPattern(name) && initializer !== undefined) {
    lowerPattern(scope, name, initializer);
  } else if (!isIdentifier(name)) {
    fail(scope, name, "array destructuring is not supported");
  } else if (!isStaticVariable(scope.codegen.analysis, node)) {
    lowerNamed(scope, name, initializer);
  }
}
