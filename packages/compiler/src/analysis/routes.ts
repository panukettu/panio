import path from "node:path";

import { type ApiRoute, createRouteTable, matchRoute } from "@0xp/panio/hal";
import { type Node, type ParameterDeclaration, type SourceFile, SyntaxKind } from "typescript/ast";

import { httpType } from "../facts.ts";
import { findExport } from "../scope.ts";
import type {
  Analysis,
  FunctionNode,
  HandlerRoute,
  HttpProjectInput,
  HttpServerDevice,
  Module,
  RouteMethod,
  RouteModel,
} from "../types.ts";
import { declarationRef } from "./refs.ts";

const METHODS: readonly RouteMethod[] = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  "WS",
];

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
  const { node } = binding;
  if (node.getModifiers()?.some(({ kind }) => kind === SyntaxKind.DefaultKeyword)) {
    return undefined;
  }
  const ref = declarationRef(analysis, node);
  return ref?.kind === "function" ? ref.node : undefined;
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
      const name = path.relative(routeRoot, file).replaceAll("\\", "/");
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

function checkHandler(
  analysis: Analysis,
  route: ApiRoute,
  method: RouteMethod,
  handler: FunctionNode,
): void {
  const { project, reporter } = analysis;
  const [first, context, extra] = handler.parameters;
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

function checkAssets(
  { reporter }: Analysis,
  modules: ReadonlyMap<string, RouteModule>,
  routes: readonly ApiRoute[],
  assets: HttpProjectInput["assets"],
): void {
  for (const { urlPath } of assets) {
    const match = matchRoute(routes, urlPath);
    const source = match && modules.get(match.route.file);
    if (source) {
      const message = `this route shadows the static asset at ${urlPath}`;
      reporter.warn(source.file, "ROUTE_CONFLICT", message);
    }
  }
}

function collectRoutes(analysis: Analysis, { prefix, assets }: HttpProjectInput): HandlerRoute[] {
  const modules = routeModules(analysis);
  const table = createRouteTable([...modules.keys()], prefix);
  for (const issue of table.issues) {
    const source = modules.get(issue.file);
    if (source) {
      const code = issue.code === "invalid_segment" ? "ROUTE_SHAPE" : "ROUTE_CONFLICT";
      analysis.reporter.error(source.file, code, issue.message);
    }
  }
  checkAssets(analysis, modules, table.routes, assets);
  return table.routes.flatMap((route) => {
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
