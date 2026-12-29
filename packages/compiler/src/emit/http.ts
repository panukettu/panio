import type { ApiRoute } from "@0xp/panio/hal";

import { STRING, U8, cIdentifier } from "../ctypes.ts";
import {
  HTTP_ASSET,
  HTTP_METHODS,
  HTTP_ROUTE,
  httpApp,
  httpConnection,
  httpServer,
} from "../drivers/structs.ts";
import { labelDeviceObjects, labelDriver, labelRoutes } from "../labels.ts";
import { inputsOf } from "../lower/functions.ts";
import { stringLiteral, use } from "../lower/values.ts";
import type {
  CType,
  CodeUnit,
  Codegen,
  Field,
  HandlerRoute,
  HttpAsset,
  HttpServerDevice,
  RouteHandler,
  RouteModel,
  StaticObject,
} from "../types.ts";
import { defineFunction, initializer } from "./format.ts";

const EMPTY: CodeUnit = { statics: [], prototypes: [], functions: [], init: { 0: [], 1: [] } };
const RUN = "panio_poll_t http_run(panio_http_conn_t *conn, const panio_ctx_t *ctx)";
const POLL = "panio_poll_t poll_http(void *raw, const panio_ctx_t *ctx)";

export function paramNames({ segments }: ApiRoute): readonly string[] {
  return segments.flatMap((segment) => (segment.kind === "param" ? [segment.name] : []));
}

/** The same for two URLs of one file. Checks have no bytes. */
function contentOf({ bytes, file }: HttpAsset): unknown {
  return bytes ?? file;
}

/** The files behind the URLs; two of them can lead to one. */
export function assetFiles({ assets }: RouteModel): readonly HttpAsset[] {
  return [...new Map(assets.map((asset) => [contentOf(asset), asset])).values()];
}

/** Checks do not read the files, so they count what a build would compress. */
export function assetSize({ bytes, rawBytes }: HttpAsset): number {
  return bytes?.length ?? rawBytes;
}

function flashObject(name: string, type: CType, value: string): StaticObject {
  return {
    name,
    category: "devices",
    type,
    initializer: value,
    isInFlash: true,
    label: name,
  };
}

/** A table for the parts of a path, where a parameter is `NULL`. */
function segmentTable(
  name: string,
  segments: readonly (string | undefined)[],
): readonly StaticObject[] {
  const codes = segments.map((text) => (text === undefined ? "NULL" : stringLiteral(text)));
  const type: CType = { kind: "array", element: STRING, length: codes.length };
  return codes.length === 0 ? [] : [flashObject(name, type, `{${codes.join(", ")}}`)];
}

function structTable(name: string, element: CType, rows: readonly string[]): StaticObject[] {
  const type: CType = { kind: "array", element, length: rows.length };
  return rows.length === 0 ? [] : [flashObject(name, type, `{${rows.join(", ")}}`)];
}

/* ---- Routes ---- */

function allowed({ handlers }: HandlerRoute): string {
  const methods = HTTP_METHODS.filter(
    (method) =>
      handlers.has(method) ||
      (method === "HEAD" && handlers.has("GET")) ||
      (method === "GET" && handlers.has("WS")),
  );
  return `Allow: ${methods.join(", ")}\r\n`;
}

/** What `conn->handler` is for a method; 0 stands for none. */
function handlerNumber(
  handlers: readonly RouteHandler[],
  route: HandlerRoute,
  method: RouteHandler["method"],
): number {
  return handlers.findIndex((handler) => handler.route === route && handler.method === method) + 1;
}

function routeRow(route: HandlerRoute, index: number, handlers: readonly RouteHandler[]): string {
  const { segments } = route;
  const numbers = HTTP_METHODS.map((method) => handlerNumber(handlers, route, method));
  return initializer({
    segments: segments.length === 0 ? "NULL" : `http_route_${index}`,
    allow: stringLiteral(allowed(route)),
    handlers: `{${numbers.join(", ")}}`,
    segment_count: segments.length,
    param_count: paramNames(route).length,
    socket: handlerNumber(handlers, route, "WS"),
  });
}

function routeObjects(
  { routes }: RouteModel,
  handlers: readonly RouteHandler[],
): readonly StaticObject[] {
  const rows = routes.map((route, index) => routeRow(route, index, handlers));
  return [
    ...routes.flatMap(({ segments }, index) =>
      segmentTable(
        `http_route_${index}`,
        segments.map((segment) => (segment.kind === "static" ? segment.text : undefined)),
      ),
    ),
    ...structTable("http_routes", HTTP_ROUTE, rows),
  ];
}

/* ---- Static files ---- */

function urlSegments({ urlPath }: HttpAsset): readonly string[] {
  return urlPath.split("/").filter(Boolean).map(decodeURIComponent);
}

function assetRow(asset: HttpAsset, index: number, data: string): string {
  const { urlPath, file, contentType, etag = '""', encoding } = asset;
  const segments = urlSegments(asset);
  return initializer({
    segments: segments.length === 0 ? "NULL" : `http_asset_${index}`,
    content_type: stringLiteral(contentType),
    etag: stringLiteral(etag),
    data,
    len: assetSize(asset),
    segment_count: segments.length,
    is_directory: file.endsWith("/index.html") && !urlPath.endsWith("/index.html"),
    is_gzip: encoding === "gzip",
  });
}

/** C has no empty arrays. */
function assetData(name: string, asset: HttpAsset): StaticObject {
  const type: CType = { kind: "array", element: U8, length: Math.max(1, assetSize(asset)) };
  return { ...flashObject(name, type, `{${asset.bytes?.join(",") || 0}}`), label: asset.file };
}

function assetObjects(model: RouteModel): readonly StaticObject[] {
  const files = assetFiles(model);
  const names = new Map(files.map((asset, index) => [contentOf(asset), `asset_${index}`]));
  const rows = model.assets.map((asset, index) =>
    assetRow(asset, index, names.get(contentOf(asset)) ?? ""),
  );
  return [
    ...files.map((asset, index) => assetData(`asset_${index}`, asset)),
    ...model.assets.flatMap((asset, index) =>
      segmentTable(`http_asset_${index}`, urlSegments(asset)),
    ),
    ...structTable("http_assets", HTTP_ASSET, rows),
  ];
}

/* ---- Handlers ---- */

/** The value of the parameter for the context of the route. */
function contextValue(route: HandlerRoute, { type }: Field): string {
  const params = paramNames(route).map((name, index) => [
    cIdentifier(name),
    `conn->params[${index}]`,
  ]);
  return `(${type.kind === "struct" ? type.name : ""}){.params = ${initializer(Object.fromEntries(params))}}`;
}

function handlerInputs({ route, unit }: RouteHandler): readonly (readonly [Field, string])[] {
  const connection = unit.suspends ? "conn->slot" : "conn";
  return inputsOf(unit).map((field) => [
    field,
    field === unit.connection ? connection : contextValue(route, field),
  ]);
}

/** How a handler starts and goes on; its frame stays in the connection until it is done. */
interface HandlerRun {
  readonly start: readonly string[];
  /** Runs until the task has to wait, for which it returns. */
  readonly run: string;
}

function handlerRun(handler: RouteHandler): HandlerRun {
  const { cName, suspends } = handler.unit;
  const inputs = handlerInputs(handler);
  if (!suspends) {
    return { start: [], run: `${cName}(${inputs.map(([, code]) => code).join(", ")});` };
  }
  const frame = `conn->route_frame.${cName}`;
  return {
    start: [
      ...inputs.map(([{ name }, code]) => `${frame}.${name} = ${code};`),
      `${frame}.state = 0;`,
    ],
    run: `if (poll_${cName}(&${frame}, ctx) == PANIO_POLL_PENDING) return PANIO_POLL_PENDING;`,
  };
}

/** Answers on the first poll before the handler of a WebSocket runs, and says goodbye after it. */
function runSocket(codegen: Codegen, handler: RouteHandler): readonly string[] {
  const { start, run } = handlerRun(handler);
  const server = codegen.model.http.server?.cName ?? "";
  const begin = `${use(codegen, "panio_http_ws_begin")}(&${server}, conn)`;
  return [
    "if (!conn->is_started) {",
    `if (!conn->is_live && !${begin}) return PANIO_POLL_READY;`,
    `if (${use(codegen, "panio_http_is_sending")}(conn, ctx)) return PANIO_POLL_PENDING;`,
    "conn->is_started = true;",
    ...start,
    "}",
    run,
    `${use(codegen, "panio_http_ws_end")}(conn);`,
    "return PANIO_POLL_READY;",
  ];
}

function runHandler(codegen: Codegen, handler: RouteHandler): readonly string[] {
  if (handler.method === "WS") {
    return runSocket(codegen, handler);
  }
  const { start, run } = handlerRun(handler);
  const begin = ["if (!conn->is_started) {", "conn->is_started = true;", ...start, "}"];
  return [...(start.length === 0 ? [] : begin), run, "return PANIO_POLL_READY;"];
}

function runHandlers(codegen: Codegen, handlers: readonly RouteHandler[]): readonly string[] {
  const cases = handlers.flatMap((handler, index) => [
    `case ${index + 1}:`,
    ...runHandler(codegen, handler),
  ]);
  return defineFunction(`static ${RUN}`, [
    "(void)ctx;",
    "switch (conn->handler) {",
    ...cases,
    "default:",
    "return PANIO_POLL_READY;",
    "}",
  ]);
}

/* ---- Server ---- */

function handlerFrames(
  { functions }: Codegen,
  handlers: readonly RouteHandler[],
): readonly Field[] {
  const units = [...new Set(handlers.map(({ unit }) => unit))];
  return units.flatMap((unit) => {
    const { frame } = functions.get(unit) ?? {};
    return frame === undefined ? [] : [{ name: unit.cName, type: frame }];
  });
}

/** Most parameters in one route. */
export function paramCount({ routes }: RouteModel): number {
  return Math.max(0, ...routes.map((route) => paramNames(route).length));
}

function appSettings(
  { routes, assets }: RouteModel,
  { port, maxConnections, rxBufferSize }: HttpServerDevice,
  handlers: readonly RouteHandler[],
): string {
  return initializer({
    conns: "g_http_conns",
    routes: routes.length === 0 ? "NULL" : "http_routes",
    assets: assets.length === 0 ? "NULL" : "http_assets",
    run: handlers.length === 0 ? "NULL" : "http_run",
    poll: "poll_http",
    route_count: routes.length,
    asset_count: assets.length,
    port,
    rx_cap: rxBufferSize,
    conn_count: maxConnections,
  });
}

function serverObjects(
  codegen: Codegen,
  server: HttpServerDevice,
  handlers: readonly RouteHandler[],
): readonly StaticObject[] {
  const { http } = codegen.model;
  const { cName, name, kind, maxConnections } = server;
  const connection = httpConnection(server, {
    hasHeaders: codegen.snippets.has("panio_http_end_header"),
    paramCount: paramCount(http),
    hasSockets: http.hasWebSockets,
    borrowsBytes: codegen.snippets.has("panio_http_ws_borrow"),
    frames: handlerFrames(codegen, handlers),
  });
  const app = httpApp(connection);
  const label = `${name} (${kind})`;
  return [
    {
      name: "g_http_conns",
      category: "devices",
      type: { kind: "array", element: connection, length: maxConnections },
      label: `${label} connections`,
    },
    {
      ...flashObject("http_app", app, appSettings(http, server, handlers)),
      label: `${name} settings`,
    },
    {
      name: cName,
      category: "devices",
      type: httpServer(app),
      initializer: "{.app = &http_app}",
      label,
    },
  ];
}

/** The tables of the server, its connections and the code that runs the handlers. */
export function emitHttp(codegen: Codegen, handlers: readonly RouteHandler[]): CodeUnit {
  const { http } = codegen.model;
  const { server } = http;
  if (server === undefined) {
    return EMPTY;
  }
  const serve = `return ${use(codegen, "panio_http_serve")}(&${server.cName}, raw, ctx);`;
  const tables = [...routeObjects(http, handlers), ...assetObjects(http)];
  labelRoutes(codegen, handlers, tables);
  labelDriver(codegen, server, "panio_http_serve");
  labelDriver(codegen, server, "poll_http");
  return {
    statics: [
      ...tables,
      ...labelDeviceObjects(codegen, server, serverObjects(codegen, server, handlers)),
    ],
    prototypes: [...(handlers.length === 0 ? [] : [`static ${RUN};`]), `static ${POLL};`],
    functions: [
      ...(handlers.length === 0 ? [] : runHandlers(codegen, handlers)),
      ...defineFunction(`static ${POLL}`, [serve]),
    ],
    init: { 0: [`(void)&${server.cName};`], 1: [] },
  };
}
