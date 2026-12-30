import {
  type Node,
  type PropertyAccessExpression,
  type PropertyName,
  type SourceFile,
  isArrayLiteralExpression,
  isCallExpression,
  isIdentifier,
  isNewExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isStringLiteral,
  isStringLiteralLikeNode,
} from "tsrs/ast";

import { type BoardManifest, getBoard, getPinByName, listBoards } from "#boards";

import { activeBoard, isConfigFile } from "../shared/config-reader.ts";
import { collectAliases, isPinsExpression, nodeAt, resolveBusName } from "./ast.ts";
import { boardCard, boardSummary, busSignals, pinCard, pinRoutes } from "./board-text.ts";
import type {
  BusSignalPins,
  CompletionCandidate,
  FileAliases,
  LanguageDocument,
  SourceParser,
} from "./types.ts";

function propertyText(name: PropertyName): string | undefined {
  return isIdentifier(name) || isStringLiteral(name) ? name.text : undefined;
}

function isBoardConfigSlot(node: Node): boolean {
  if (!isStringLiteralLikeNode(node)) {
    return false;
  }
  const parent: Node | undefined = node.parent;
  if (parent === undefined) {
    return false;
  }
  if (isPropertyAssignment(parent)) {
    return propertyText(parent.name) === "board";
  }
  const grandParent: Node | undefined = parent.parent;
  return (
    isArrayLiteralExpression(parent) &&
    grandParent !== undefined &&
    isPropertyAssignment(grandParent) &&
    propertyText(grandParent.name) === "targets"
  );
}

function boardCompletions(): readonly CompletionCandidate[] {
  return listBoards().map((board) => ({
    label: board.id,
    description: boardSummary(board),
    documentation: boardCard(board),
    kind: "board",
  }));
}

function pinAccessAt(node: Node, aliases: FileAliases): PropertyAccessExpression | undefined {
  if (isPropertyAccessExpression(node) && isPinsExpression(node.expression, aliases)) {
    return node;
  }
  const parent: Node | undefined = node.parent;
  return parent !== undefined &&
    isPropertyAccessExpression(parent) &&
    parent.name === node &&
    isPinsExpression(parent.expression, aliases)
    ? parent
    : undefined;
}

function requiredSignal(
  board: BoardManifest,
  access: PropertyAccessExpression,
  aliases: FileAliases,
): BusSignalPins | undefined {
  const option: Node | undefined = access.parent;
  const signalName =
    option !== undefined && isPropertyAssignment(option) ? propertyText(option.name) : undefined;
  if (signalName === undefined) {
    return undefined;
  }
  const call: Node | undefined = option.parent.parent;
  const isCall = call !== undefined && (isNewExpression(call) || isCallExpression(call));
  const buses = (isCall ? (call.arguments ?? []) : []).map((arg) => resolveBusName(arg, aliases));
  return busSignals(board).find(({ bus, signal }) => signal === signalName && buses.includes(bus));
}

function pinCandidate(
  board: BoardManifest,
  required: BusSignalPins | undefined,
  name: string,
): CompletionCandidate | undefined {
  const pin = getPinByName(board, name);
  if (pin === undefined) {
    return undefined;
  }
  const routes = pinRoutes(board, pin.id).join(" ");
  const baseDesc = routes === "" ? `${pin.id}` : `${pin.id} · ${routes}`;
  const order = String(pin.id).padStart(3, "0");
  const routable = required === undefined || required.pins.includes(pin.id);
  const description = routable
    ? baseDesc
    : `${pin.id} · not routable on ${required.bus}.${required.signal}`;
  const sortText = required === undefined ? `1_${order}` : `${routable ? "0" : "2"}_${order}`;
  return {
    label: name,
    description,
    documentation: pinCard(board, pin, name),
    sortText,
    kind: "pin",
  };
}

function pinCompletions(
  board: BoardManifest,
  required: BusSignalPins | undefined,
): readonly CompletionCandidate[] {
  const names = [
    ...new Set([...board.pins.map(({ name }) => name), ...Object.keys(board.pinAliases)]),
  ];
  return names.flatMap((name) => {
    const candidate = pinCandidate(board, required, name);
    return candidate === undefined ? [] : [candidate];
  });
}

function sourceCompletions(
  doc: LanguageDocument,
  file: SourceFile,
  node: Node,
): readonly CompletionCandidate[] {
  const id = activeBoard(doc.root, doc.readText);
  if (id === undefined) {
    return [];
  }
  const aliases = collectAliases(file);
  const access = pinAccessAt(node, aliases);
  if (access === undefined) {
    return [];
  }
  const board = getBoard(id);
  return pinCompletions(board, requiredSignal(board, access, aliases));
}

export function completeInFile(
  doc: LanguageDocument,
  file: SourceFile,
  offset: number,
): readonly CompletionCandidate[] {
  const node = nodeAt(file, offset);
  if (isConfigFile(doc.fileName)) {
    return isBoardConfigSlot(node) ? boardCompletions() : [];
  }
  return sourceCompletions(doc, file, node);
}

export async function completeAt(
  doc: LanguageDocument,
  offset: number,
  parser: SourceParser,
): Promise<readonly CompletionCandidate[]> {
  const items = await parser.withSourceFile(doc.fileName, doc.text, (file) =>
    completeInFile(doc, file, offset),
  );
  return items ?? [];
}
