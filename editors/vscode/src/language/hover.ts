import ts from "ts5";

import { type BoardManifest, getBoard, getPinByName, isBoardId } from "#boards";

import { activeBoard, isConfigFile } from "../shared/config-reader.ts";
import { collectAliases, isPinsExpression, nodeAt, parseFile } from "./ast.ts";
import { boardCard, busCard, busSignals, pinCard } from "./board-text.ts";
import { primitiveCard } from "./primitives.ts";
import type { FileAliases, HoverCard, LanguageDocument } from "./types.ts";

function boardIdCard(node: ts.Node): string | undefined {
  return ts.isStringLiteralLike(node) && isBoardId(node.text)
    ? boardCard(getBoard(node.text))
    : undefined;
}

function busCardIfKnown(board: BoardManifest, name: string): string | undefined {
  return busSignals(board).some(({ bus }) => bus === name) ? busCard(board, name) : undefined;
}

function accessMemberCard(
  board: BoardManifest,
  access: ts.PropertyAccessExpression,
  aliases: FileAliases,
): string | undefined {
  const name = access.name.text;
  if (isPinsExpression(access.expression, aliases)) {
    const pin = getPinByName(board, name);
    return pin && pinCard(board, pin, name);
  }
  return ts.isIdentifier(access.expression) && aliases.boardNames.has(access.expression.text)
    ? busCardIfKnown(board, name)
    : undefined;
}

function memberCard(
  board: BoardManifest,
  node: ts.Identifier,
  aliases: FileAliases,
): string | undefined {
  const parent: ts.Node | undefined = node.parent;
  if (parent !== undefined && ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return accessMemberCard(board, parent, aliases);
  }
  const aliasedBus = aliases.busNames.get(node.text);
  return aliasedBus === undefined ? undefined : busCardIfKnown(board, aliasedBus);
}

function sourceCard(doc: LanguageDocument, file: ts.SourceFile, node: ts.Node): string | undefined {
  if (!ts.isIdentifier(node)) {
    return undefined;
  }
  const aliases = collectAliases(file);
  const imported = aliases.halImports.get(node.text);
  const primitive = imported === undefined ? undefined : primitiveCard(imported);
  if (primitive !== undefined) {
    return primitive;
  }
  const id = activeBoard(doc.root, doc.readText);
  return id === undefined ? undefined : memberCard(getBoard(id), node, aliases);
}

export function hoverAt(doc: LanguageDocument, offset: number): HoverCard | undefined {
  const file = parseFile(doc.fileName, doc.text);
  const node = nodeAt(file, offset);
  const start = node.getStart(file);
  if (offset < start) {
    return undefined;
  }
  const text = isConfigFile(doc.fileName) ? boardIdCard(node) : sourceCard(doc, file, node);
  return text === undefined ? undefined : { text, start, end: node.end };
}
