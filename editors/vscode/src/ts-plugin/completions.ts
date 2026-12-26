import type ts from "ts5";

import { type BoardManifest, getBoard, getPinByName, isBoardId } from "#boards";

import { activeBoard, isConfigFile } from "../shared/config-reader.ts";
import { boardSummary, busSignals, pinRoutes } from "./board-text.ts";
import { isPinsLiteral, placeAt } from "./nodes.ts";
import type { BusSignalPins, Place, PluginContext } from "./types.ts";

function describeEntry(entry: ts.CompletionEntry, description: string): ts.CompletionEntry {
  return { ...entry, labelDetails: { ...entry.labelDetails, description } };
}

function describeBoardId(entry: ts.CompletionEntry): ts.CompletionEntry {
  return isBoardId(entry.name) ? describeEntry(entry, boardSummary(getBoard(entry.name))) : entry;
}

/** The `board.pins.<name>` whose name is being completed. */
function pinAccess(place: Place): ts.PropertyAccessExpression | undefined {
  const { ts, checker, node } = place;
  /* The file itself has no parent, whatever its type says. */
  const access: ts.Node | undefined = node.parent;
  if (access === undefined || !ts.isPropertyAccessExpression(access) || access.name !== node) {
    return undefined;
  }
  const { declarations = [] } = checker.getTypeAtLocation(access.expression).symbol ?? {};
  return declarations.some((declaration) => isPinsLiteral(place, declaration)) ? access : undefined;
}

/** `i2c0` for a value of type `I2cBusRef<0>`. */
function busName({ checker }: Place, value: ts.Expression): string | undefined {
  const type = checker.getTypeAtLocation(value);
  const [kind, id] = ["__kind", "id"].map((name) => {
    const property = type.getProperty(name);
    return property && checker.getTypeOfSymbolAtLocation(property, value);
  });
  return kind?.isStringLiteral() === true && id?.isNumberLiteral() === true
    ? `${kind.value}${id.value}`
    : undefined;
}

/** The signal in `new Device(bus, { <signal>: <access> })`. */
function requiredSignal(
  place: Place,
  board: BoardManifest,
  access: ts.PropertyAccessExpression,
): BusSignalPins | undefined {
  const { ts } = place;
  const option = access.parent;
  const name = ts.isPropertyAssignment(option) ? option.name : undefined;
  if (name === undefined || !(ts.isIdentifier(name) || ts.isStringLiteral(name))) {
    return undefined;
  }
  const call = option.parent.parent;
  const isCall = ts.isNewExpression(call) || ts.isCallExpression(call);
  const buses = (isCall ? (call.arguments ?? []) : []).map((value) => busName(place, value));
  return busSignals(board).find(({ bus, signal }) => signal === name.text && buses.includes(bus));
}

function describePin(
  board: BoardManifest,
  required: BusSignalPins | undefined,
  entry: ts.CompletionEntry,
): ts.CompletionEntry {
  const pin = getPinByName(board, entry.name);
  if (pin === undefined) {
    return entry;
  }
  const routes = pinRoutes(board, pin.id).join(" ");
  const described = describeEntry(entry, routes === "" ? `${pin.id}` : `${pin.id} · ${routes}`);
  if (required === undefined) {
    return described;
  }
  const order = String(pin.id).padStart(3, "0");
  return required.pins.includes(pin.id)
    ? { ...described, sortText: `0_${order}` }
    : {
        ...describeEntry(entry, `${pin.id} · not routable on ${required.bus}.${required.signal}`),
        sortText: `2_${order}`,
      };
}

function describePins(
  context: PluginContext,
  place: Place,
  entries: ts.CompletionEntry[],
): ts.CompletionEntry[] {
  const access = pinAccess(place);
  const id = activeBoard(context.root, context.readText);
  if (access === undefined || id === undefined) {
    return entries;
  }
  const board = getBoard(id);
  const required = requiredSignal(place, board, access);
  return entries.map((entry) => describePin(board, required, entry));
}

export function enrichCompletions(
  context: PluginContext,
  fileName: string,
  position: number,
  completions: ts.WithMetadata<ts.CompletionInfo>,
): ts.WithMetadata<ts.CompletionInfo> {
  const { entries } = completions;
  if (isConfigFile(fileName)) {
    return { ...completions, entries: entries.map(describeBoardId) };
  }
  const place = placeAt(context, fileName, position);
  return place ? { ...completions, entries: describePins(context, place, entries) } : completions;
}
