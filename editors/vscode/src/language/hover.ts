import {
  type Identifier,
  type Node,
  type PropertyAccessExpression,
  type SourceFile,
  isIdentifier,
  isPropertyAccessExpression,
  isStringLiteralLikeNode,
} from "tsrs/ast";

import { type BoardManifest, getBoard, getPinByName, isBoardId } from "#boards";

import { activeBoard, isConfigFile } from "../shared/config-reader.ts";
import { collectAliases, isPinsExpression, nodeAt } from "./ast.ts";
import { boardCard, busCard, busSignals, pinCard } from "./board-text.ts";
import { primitiveCard } from "./primitives.ts";
import type { FileAliases, HoverCard, LanguageDocument, SourceParser } from "./types.ts";

function boardIdCard(node: Node): string | undefined {
  return isStringLiteralLikeNode(node) && isBoardId(node.text)
    ? boardCard(getBoard(node.text))
    : undefined;
}

function busCardIfKnown(board: BoardManifest, name: string): string | undefined {
  return busSignals(board).some(({ bus }) => bus === name) ? busCard(board, name) : undefined;
}

function accessMemberCard(
  board: BoardManifest,
  access: PropertyAccessExpression,
  aliases: FileAliases,
): string | undefined {
  const name = access.name.text;
  if (isPinsExpression(access.expression, aliases)) {
    const pin = getPinByName(board, name);
    return pin && pinCard(board, pin, name);
  }
  return isIdentifier(access.expression) && aliases.boardNames.has(access.expression.text)
    ? busCardIfKnown(board, name)
    : undefined;
}

function memberCard(
  board: BoardManifest,
  node: Identifier,
  aliases: FileAliases,
): string | undefined {
  const parent: Node | undefined = node.parent;
  if (parent !== undefined && isPropertyAccessExpression(parent) && parent.name === node) {
    return accessMemberCard(board, parent, aliases);
  }
  const aliasedBus = aliases.busNames.get(node.text);
  return aliasedBus === undefined ? undefined : busCardIfKnown(board, aliasedBus);
}

function sourceCard(doc: LanguageDocument, file: SourceFile, node: Node): string | undefined {
  if (!isIdentifier(node)) {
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

export function hoverInFile(
  doc: LanguageDocument,
  file: SourceFile,
  offset: number,
): HoverCard | undefined {
  const node = nodeAt(file, offset);
  const start = node.getStart(file);
  if (offset < start) {
    return undefined;
  }
  const text = isConfigFile(doc.fileName) ? boardIdCard(node) : sourceCard(doc, file, node);
  return text === undefined ? undefined : { text, start, end: node.end };
}

export async function hoverAt(
  doc: LanguageDocument,
  offset: number,
  parser: SourceParser,
): Promise<HoverCard | undefined> {
  return parser.withSourceFile(doc.fileName, doc.text, (file) => hoverInFile(doc, file, offset));
}
