import path from "node:path";

import { type ApiRoute, createRouteTable, matchRoute } from "@0xp/panio/hal";
import {
  type Node,
  type ParameterDeclaration,
  type SourceFile,
  isIdentifier,
  isParameterDeclaration,
} from "typescript/ast";

import { isFunctionNode } from "../ast.ts";
import { HTTP_METHODS } from "../drivers/structs.ts";
import { httpType } from "../facts.ts";
import { backslashEscape } from "../project.ts";
import { findExport } from "../scope.ts";
import type {
  Analysis,
  FunctionNode,
  HandlerRoute,
  HttpProjectInput,
  HttpServerDevice,
  HttpValue,
  Module,
  RouteMethod,
  RouteModel,
} from "../types.ts";
import { declarationRef } from "./refs.ts";
import { projectNodes } from "./resizes.ts";

const METHODS: readonly RouteMethod[] = [...HTTP_METHODS, "WS"];

interface RouteModule {
  readonly file: SourceFile;
  readonly handlers: HandlerRoute["handlers"];
}

function handlerOf(
  analysis: Analysis,
  module: Module,
  method: RouteMethod,
): FunctionNode | undefined {
  const binding = findExport(analysis.project, module, method);
  if (binding?.kind !== "declaration") {
    return undefined;
  }
  const ref = declarationRef(analysis, binding.node);
  return ref?.kind === "function" && ref.node.body ? ref.node : undefined;
}

export function routeHandlers({ routes }: RouteModel): FunctionNode[] {
  return routes.flatMap(({ handlers }) => [...handlers.values()]);
}

function handlersOf(analysis: Analysis, module: Module): HandlerRoute["handlers"] {
  const handlers = new Map<RouteMethod, FunctionNode>();
  for (const method of METHODS) {
    const handler = handlerOf(analysis, module, method);
    if (handler) {
      handlers.set(method, handler);
    }
  }
  return handlers;
}

function routeModules(analysis: Analysis): ReadonlyMap<string, RouteModule> {
  const { routes, modules, routeRoot } = analysis.project;
  const found = new Map<string, RouteModule>();
  for (const file of routes) {
    const module = modules.get(file);
    const handlers = module && handlersOf(analysis, module);
    if (module && handlers && handlers.size > 0) {
      const name = path.relative(routeRoot, file).replaceAll(path.sep, "/");
      found.set(name, { file: module.file, handlers });
    }
  }
  return found;
}

function checkContext(
  { project, reporter }: Analysis,
  context: ParameterDeclaration,
  route: ApiRoute,
): void {
  const actual = project.facts.routeParams.get(context.name);
  const names = route.segments.flatMap((part) => (part.kind === "param" ? [part.name] : []));
  if (actual?.length !== names.length || !names.every((name) => actual.includes(name))) {
    const keys = names.map((name) => JSON.stringify(name)).join(" | ");
    const expected = keys === "" ? "RouteContext" : `RouteContext<${keys}>`;
    reporter.error(context, "ROUTE_SHAPE", `the context for ${route.path} must match ${expected}`);
  }
}

function checkReturn(
  { project, reporter }: Analysis,
  method: RouteMethod,
  handler: FunctionNode,
): void {
  const returns = project.facts.ofFunction.get(handler)?.returns;
  const valid =
    method === "WS"
      ? returns?.kind === "void"
      : returns?.kind === "unsupported" && returns.http === "Response";
  if (!valid) {
    const expected = method === "WS" ? "void" : "Response";
    reporter.error(
      handler,
      "ROUTE_SHAPE",
      `${method} must return ${expected} or Promise<${expected}>`,
    );
  }
}

function checkHandler(
  analysis: Analysis,
  route: ApiRoute,
  method: RouteMethod,
  handler: FunctionNode,
): void {
  const { project, reporter } = analysis;
  const [first, context, extra] = handler.parameters;
  checkReturn(analysis, method, handler);
  if (extra) {
    reporter.error(extra, "ROUTE_SHAPE", `${method} takes at most two parameters`);
  }
  if (!first && method === "WS") {
    reporter.error(handler, "ROUTE_SHAPE", "WS requires a WsSocket parameter");
  }
  const expected = method === "WS" ? "WsSocket" : "Request";
  if (first && httpType(project, first.name) !== expected) {
    reporter.error(first, "ROUTE_SHAPE", `the first parameter of ${method} must be a ${expected}`);
  }
  if (context) {
    checkContext(analysis, context, route);
  }
}

/** Parameters that the connection stands for, with a name for each. */
const CONNECTED: Partial<Record<HttpValue, string>> = {
  Request: "req",
  ChunkWriter: "out",
  SseWriter: "events",
  WsSocket: "socket",
};

/** Requests, writers and WebSockets are only used by their own name, also by helpers. */
function checkConnectedNames(analysis: Analysis): void {
  const { project, reporter } = analysis;
  for (const node of projectNodes(analysis)) {
    const isPattern =
      isParameterDeclaration(node) && isFunctionNode(node.parent) && !isIdentifier(node.name);
    const type = isPattern ? httpType(project, node.name) : undefined;
    const example = type && CONNECTED[type];
    if (example !== undefined) {
      const message = `a \`${type}\` parameter needs a plain name, like \`${example}\``;
      reporter.error(node, "ROUTE_SHAPE", message);
    }
  }
}

function checkAssets(
  { reporter }: Analysis,
  modules: ReadonlyMap<string, RouteModule>,
  routes: readonly ApiRoute[],
  assets: HttpProjectInput["assets"],
): void {
  const groups = Map.groupBy(assets, ({ urlPath }) => {
    const match = matchRoute(routes, urlPath);
    return match && modules.get(match.route.file)?.file;
  });
  for (const [file, group] of groups) {
    if (file) {
      const paths = group.map(({ urlPath }) => urlPath).join(", ");
      reporter.warn(file, "ROUTE_CONFLICT", `this route shadows static content at ${paths}`);
    }
  }
}

function literalRoute(route: ApiRoute, escape: string): ApiRoute {
  if (!route.file.includes(escape)) {
    return route;
  }
  const segments = route.segments.map((part) =>
    part.kind === "static" ? { ...part, text: part.text.replaceAll(escape, "\\") } : part,
  );
  return {
    ...route,
    segments,
    path: route.path.replaceAll(escape, "\\"),
    key: route.key.replaceAll(escape, "\\"),
  };
}

function collectRoutes(
  analysis: Analysis,
  { prefix, assets, routeFiles }: HttpProjectInput,
): HandlerRoute[] {
  const modules = routeModules(analysis);
  const table = createRouteTable([...modules.keys()], prefix);
  for (const issue of table.issues) {
    const source = modules.get(issue.file);
    if (source) {
      const code = issue.code === "invalid_segment" ? "ROUTE_SHAPE" : "ROUTE_CONFLICT";
      analysis.reporter.error(source.file, code, issue.message);
    }
  }
  const escape = backslashEscape(routeFiles);
  const routes = table.routes.map((route) => literalRoute(route, escape));
  checkAssets(analysis, modules, routes, assets);
  checkConnectedNames(analysis);
  return routes.flatMap((route) => {
    const source = modules.get(route.file);
    if (!source) {
      return [];
    }
    for (const [method, handler] of source.handlers) {
      checkHandler(analysis, route, method, handler);
    }
    return [{ ...route, handlers: source.handlers }];
  });
}

export function buildRoutes(
  analysis: Analysis,
  node: Node,
  server: HttpServerDevice | undefined,
): RouteModel {
  const { http } = analysis.project;
  const routes = http ? collectRoutes(analysis, http) : [];
  const assets = http?.assets ?? [];
  const hasWebSockets = routes.some(({ handlers }) => handlers.has("WS"));
  if (!server && routes.length + assets.length > 0) {
    const content = hasWebSockets ? "WebSocket routes" : "Routes or static files";
    const message = `${content} cannot be served without an HttpServer device`;
    analysis.reporter.warn(node, "ROUTE_SHAPE", message);
  }
  return { routes, assets, hasWebSockets, server };
}
