import ts from "ts5";

import { type BoardManifest, getBoard, getPinByName, listBoards } from "#boards";

import { activeBoard, isConfigFile } from "../shared/config-reader.ts";
import { collectAliases, isPinsExpression, nodeAt, parseFile, resolveBusName } from "./ast.ts";
import { boardCard, boardSummary, busSignals, pinCard, pinRoutes } from "./board-text.ts";
import type { BusSignalPins, CompletionCandidate, FileAliases, LanguageDocument } from "./types.ts";

function propertyText(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

function isBoardConfigSlot(node: ts.Node): boolean {
  if (!ts.isStringLiteralLike(node)) {
    return false;
  }
  const { parent } = node;
  if (ts.isPropertyAssignment(parent)) {
    return propertyText(parent.name) === "board";
  }
  return (
    ts.isArrayLiteralExpression(parent) &&
    ts.isPropertyAssignment(parent.parent) &&
    propertyText(parent.parent.name) === "targets"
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

function pinAccessAt(node: ts.Node, aliases: FileAliases): ts.PropertyAccessExpression | undefined {
  if (ts.isPropertyAccessExpression(node) && isPinsExpression(node.expression, aliases)) {
    return node;
  }
  const parent: ts.Node | undefined = node.parent;
  return parent !== undefined &&
    ts.isPropertyAccessExpression(parent) &&
    parent.name === node &&
    isPinsExpression(parent.expression, aliases)
    ? parent
    : undefined;
}

function requiredSignal(
  board: BoardManifest,
  access: ts.PropertyAccessExpression,
  aliases: FileAliases,
): BusSignalPins | undefined {
  const option = access.parent;
  const signalName = ts.isPropertyAssignment(option) ? propertyText(option.name) : undefined;
  if (signalName === undefined) {
    return undefined;
  }
  const call = option.parent.parent;
  const isCall = ts.isNewExpression(call) || ts.isCallExpression(call);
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
  file: ts.SourceFile,
  node: ts.Node,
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

export function completeAt(doc: LanguageDocument, offset: number): readonly CompletionCandidate[] {
  const file = parseFile(doc.fileName, doc.text);
  const node = nodeAt(file, offset);
  if (isConfigFile(doc.fileName)) {
    return isBoardConfigSlot(node) ? boardCompletions() : [];
  }
  return sourceCompletions(doc, file, node);
}
