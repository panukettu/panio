import { type Node, isInterfaceDeclaration, isTypeAliasDeclaration } from "typescript/ast";

import { describeType } from "./ctypes.ts";
import { identifiers } from "./drivers/snippets.ts";
import { declaredName } from "./lower/functions.ts";
import { positionOf } from "./reporter.ts";
import type {
  CSnippet,
  CType,
  CodeUnit,
  Codegen,
  FunctionUnit,
  Handler,
  ProgramDevice,
  RouteHandler,
  StaticObject,
  SymbolLabel,
} from "./types.ts";

export function projectLabel(codegen: Codegen, node: Node, name: string): SymbolLabel {
  return { group: "project", name, source: positionOf(codegen.analysis.project.root, node) };
}

function deviceLabel(codegen: Codegen, device: ProgramDevice, name: string): SymbolLabel {
  return { ...projectLabel(codegen, device.node, name), group: device.kind };
}

export function labelDeviceObjects(
  codegen: Codegen,
  device: ProgramDevice,
  objects: readonly StaticObject[],
) {
  for (const { name, label } of objects) {
    codegen.labels.set(name, deviceLabel(codegen, device, label));
  }
  return objects;
}

function labelText(labels: Codegen["labels"], code: string, label: SymbolLabel) {
  for (const [text] of code.matchAll(/"(?:\\.|[^"\\])*"/gu)) {
    labels.set(text, labels.get(text) ?? label);
  }
}

function share(labels: Codegen["labels"], symbol: string, owner: SymbolLabel) {
  const prior = labels.get(symbol);
  labels.set(
    symbol,
    prior && prior.group !== owner.group ? { group: "runtime", name: "Shared driver code" } : owner,
  );
}

export function labelDriver(codegen: Codegen, device: ProgramDevice, symbol: string) {
  share(codegen.labels, symbol, { group: device.kind, name: `${device.kind} driver` });
}

const DEFINITION = /^static [\w *]+?\b(?<name>\w+)(?=[([])/gmu;

function definitions(code: string) {
  return [...code.matchAll(DEFINITION)].flatMap(({ groups }) => groups?.["name"] ?? []);
}

/** Propagate ownership backwards. A dependency used by different classes is shared. */
export function labelSnippets({ labels }: Codegen, snippets: readonly CSnippet[]) {
  const keys = new Set(snippets.map((s) => s.name));
  for (const { name, code, driver } of snippets.toReversed()) {
    const assigned = labels.get(name);
    const owner: SymbolLabel = driver
      ? { group: driver, name: driver === "runtime" ? name : `${driver} driver` }
      : (assigned ?? { group: "runtime", name });
    labels.set(name, owner);
    labelText(labels, code, owner);
    for (const [, text] of code.matchAll(/PANIO_SYM_(?<literal>\w+)/gu)) {
      share(labels, `"${text}"`, owner);
    }
    const dependencies = identifiers(code).filter((word) => keys.has(word));
    for (const symbol of [...dependencies, ...definitions(code)]) {
      share(labels, symbol, owner);
    }
  }
}

export function functionSymbol({ cName, suspends }: FunctionUnit): string {
  return suspends ? `poll_${cName}` : cName;
}

function registrationLabel(codegen: Codegen, handlers: readonly Handler[]): SymbolLabel {
  const [first] = handlers;
  if (!first || handlers.length > 1) {
    return { group: "project", name: "Shared handler dispatch" };
  }
  const { registration, unit, condition } = first;
  const kind = registration.kind === "value" ? "watch" : registration.kind;
  const label = projectLabel(codegen, registration.node, `${kind} handler`);
  for (const fn of [unit, condition]) {
    if (fn && !declaredName(fn.node)) {
      codegen.labels.set(functionSymbol(fn), label);
    }
  }
  return label;
}

export function labelHandlers(
  codegen: Codegen,
  handlers: readonly Handler[],
  units: readonly CodeUnit[],
) {
  const label = registrationLabel(codegen, handlers);
  for (const name of definitions(units.flatMap((unit) => unit.functions).join("\n"))) {
    codegen.labels.set(name, label);
  }
  for (const { name } of units.flatMap((unit) => unit.statics)) {
    codegen.labels.set(name, label);
  }
  return units;
}

export function labelRoutes(
  codegen: Codegen,
  handlers: readonly RouteHandler[],
  tables: readonly StaticObject[],
) {
  const { labels } = codegen;
  const dispatch: SymbolLabel = { group: "web", name: "Shared route dispatch" };
  for (const { unit, method, route } of handlers) {
    const handler = projectLabel(codegen, unit.node, `${method} ${route.path}`);
    const label = { ...handler, group: "web" } as const;
    labels.set(functionSymbol(unit), label);
    labels.set("http_run", handlers.length === 1 ? label : dispatch);
  }
  const lookup: SymbolLabel = { group: "web", name: "Web lookup tables" };
  for (const { name, label, initializer } of tables) {
    if (label === name && initializer) {
      labelText(labels, initializer, lookup);
    }
    labels.set(
      name,
      label === name
        ? lookup
        : { group: "web", name: label, source: { file: label, line: 1, col: 1 } },
    );
  }
}

export function labelJson(codegen: Codegen, symbol: string, type: CType) {
  const { project } = codegen.analysis;
  const name = describeType(type);
  const declaration = [...project.modules.values()]
    .flatMap((m) => [...m.file.statements])
    .find(
      (node) =>
        (isTypeAliasDeclaration(node) || isInterfaceDeclaration(node)) && node.name.text === name,
    );
  const use = [...project.facts.json].find(([, schema]) => schema?.type === type)?.[0];
  const node = declaration ?? use;
  const label = node ? projectLabel(codegen, node, `JSON ${name}`) : { name: `JSON ${name}` };
  codegen.labels.set(symbol, { ...label, group: "web" });
}

function storageNodes({ arrays, pointers, channels }: Codegen) {
  const nodes = new Map<string, Node>();
  for (const [node, instances] of arrays) {
    const names = [...instances.values()].flatMap(({ code, pool, header, head }) => [
      code,
      pool,
      header,
      head,
    ]);
    for (const name of names.filter((key) => key !== undefined)) {
      nodes.set(name, node);
    }
  }
  for (const [node, { code }] of pointers) {
    nodes.set(code, node);
  }
  for (const [node, { cName }] of channels) {
    nodes.set(cName, node);
  }
  return nodes;
}

function labelStorage(codegen: Codegen, statics: readonly StaticObject[]) {
  const { labels, model } = codegen;
  const nodes = storageNodes(codegen);
  for (const { name, label } of statics) {
    if (!labels.has(name)) {
      labels.set(name, projectLabel(codegen, nodes.get(name) ?? model.node, label));
    }
  }
}

export function programLabels(codegen: Codegen, statics: readonly StaticObject[]) {
  const { labels, model, functions } = codegen;
  labelStorage(codegen, statics);
  for (const [unit, { body }] of functions) {
    const symbol = functionSymbol(unit);
    const label =
      labels.get(symbol) ?? projectLabel(codegen, unit.node, declaredName(unit.node) ?? "callback");
    labels.set(symbol, label);
    labelText(labels, body.join("\n"), label);
  }
  for (const { name, node, cName } of model.state.values()) {
    labels.set(`state_set_${cName}`, projectLabel(codegen, node, `program.state.${name}`));
  }
  labels.set("panio_app_init", projectLabel(codegen, model.boot[0] ?? model.node, "program setup"));
  return Object.fromEntries(labels);
}
