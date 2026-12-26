import type ts from "ts5";

import type { Place, PluginContext, TypeScript } from "./types.ts";

/** The deepest node that contains or touches `position`. */
function nodeAt(ts: TypeScript, file: ts.SourceFile, position: number): ts.Node {
  let node: ts.Node = file;
  let next: ts.Node | undefined = file;
  while (next !== undefined) {
    node = next;
    next = ts.forEachChild(node, (child) =>
      child.pos <= position && position <= child.end ? child : undefined,
    );
  }
  return node;
}

export function placeAt(
  { ts, languageService }: PluginContext,
  fileName: string,
  position: number,
): Place | undefined {
  const program = languageService.getProgram();
  const file = program?.getSourceFile(fileName);
  return program && file
    ? { ts, checker: program.getTypeChecker(), node: nodeAt(ts, file, position) }
    : undefined;
}

export function descendants(ts: TypeScript, root: ts.Node): readonly ts.Node[] {
  const found: ts.Node[] = [];
  const pending = [root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    found.push(node);
    ts.forEachChild(node, (child) => {
      pending.push(child);
    });
  }
  return found;
}

/** Whether `node` is the generated `PanioBoard` interface, however the board is imported. */
function isBoardInterface({ ts }: Place, node: ts.Node): boolean {
  return ts.isInterfaceDeclaration(node) && node.name.text === "PanioBoard";
}

/** Whether `node` is the type of `board.pins`. */
export function isPinsLiteral(place: Place, node: ts.Node): boolean {
  const { ts } = place;
  return (
    ts.isTypeLiteralNode(node) &&
    ts.isPropertySignature(node.parent) &&
    ts.isIdentifier(node.parent.name) &&
    node.parent.name.text === "pins" &&
    isBoardInterface(place, node.parent.parent)
  );
}

export function isBoardMember(place: Place, declaration: ts.Declaration): boolean {
  return place.ts.isPropertySignature(declaration) && isBoardInterface(place, declaration.parent);
}

/** What the name at `place` stands for, behind imports and re-exports. */
export function declarationAt({ ts, checker, node }: Place): ts.Declaration | undefined {
  const symbol = checker.getSymbolAtLocation(node);
  const isAlias = symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0;
  const target = isAlias ? checker.getAliasedSymbol(symbol) : symbol;
  return target?.declarations?.[0];
}
