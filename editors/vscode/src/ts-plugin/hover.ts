import type ts from "ts5";

import { type BoardManifest, getBoard, getPinByName, isBoardId } from "#boards";

import { activeBoard, isConfigFile } from "../shared/config-reader.ts";
import { boardCard, busCard, busSignals, pinCard } from "./board-text.ts";
import { declarationAt, isBoardMember, isPinsLiteral, placeAt } from "./nodes.ts";
import { primitiveCard } from "./primitives.ts";
import type { Place, PluginContext } from "./types.ts";

const HAL_SOURCES = "/packages/hal/src/";

function boardIdCard({ ts, node }: Place): string | undefined {
  return ts.isStringLiteralLike(node) && isBoardId(node.text)
    ? boardCard(getBoard(node.text))
    : undefined;
}

function boardMemberCard(
  place: Place,
  board: BoardManifest,
  declaration: ts.Declaration,
  name: string,
): string | undefined {
  if (isPinsLiteral(place, declaration.parent)) {
    const pin = getPinByName(board, name);
    return pin && pinCard(board, pin, name);
  }
  const isBus = busSignals(board).some(({ bus }) => bus === name);
  return isBus && isBoardMember(place, declaration) ? busCard(board, name) : undefined;
}

function nameCard({ root, readText }: PluginContext, place: Place): string | undefined {
  const { ts, node } = place;
  const declaration = ts.isIdentifier(node) ? declarationAt(place) : undefined;
  const name = declaration && ts.getNameOfDeclaration(declaration);
  if (declaration === undefined || name === undefined || !ts.isIdentifier(name)) {
    return undefined;
  }
  if (declaration.getSourceFile().fileName.includes(HAL_SOURCES)) {
    return primitiveCard(name.text);
  }
  const id = activeBoard(root, readText);
  return id && boardMemberCard(place, getBoard(id), declaration, name.text);
}

function emptyInfo({ ts, node }: Place): ts.QuickInfo {
  const start = node.getStart();
  return {
    kind: ts.ScriptElementKind.string,
    kindModifiers: "",
    textSpan: { start, length: node.end - start },
  };
}

/** Adds what the hovered name means on the device below what TypeScript says about it. */
export function enrichQuickInfo(
  context: PluginContext,
  fileName: string,
  position: number,
  info: ts.QuickInfo | undefined,
): ts.QuickInfo | undefined {
  const place = placeAt(context, fileName, position);
  if (place === undefined || position < place.node.getStart()) {
    return info;
  }
  const text = isConfigFile(fileName) ? boardIdCard(place) : nameCard(context, place);
  if (text === undefined) {
    return info;
  }
  const { documentation = [], ...rest } = info ?? emptyInfo(place);
  const separator = documentation.length === 0 ? "" : "\n\n";
  const card = { kind: "text", text: `${separator}${text}` };
  return { ...rest, documentation: [...documentation, card] };
}
