import { err, ok } from "./result.ts";
import type {
  ApiRoute,
  Result,
  RouteIssue,
  RouteIssueCode,
  RouteMatch,
  RouteSegment,
  RouteTable,
} from "./types.ts";

const IGNORED = /(?:^|\/)_|\.(?:d|test|spec)\.ts$/u;
const DEFAULT_NAME = /(?:^|\/)(?:route|index)$/u;
const PARAM = /^\[(?<name>[\p{ID_Start}$_][\p{ID_Continue}$]*)\]$/u;

function isRouteFile(file: string): boolean {
  return file.endsWith(".ts") && !IGNORED.test(file);
}

function issue(code: RouteIssueCode, file: string, message: string): RouteIssue {
  return { code, file, message };
}

function splitPath(path: string): readonly string[] {
  return path === "" || path === "/" ? [] : path.replace(/^\//u, "").split("/");
}

function parseStatic(text: string): RouteSegment {
  return { kind: "static", text };
}

function parseSegment(text: string): RouteSegment | undefined {
  const name = PARAM.exec(text)?.groups?.["name"];
  if (name !== undefined) {
    return { kind: "param", name };
  }
  return /[[\]]/u.test(text) ? undefined : parseStatic(text);
}

function keyOf(segments: readonly RouteSegment[]): string {
  return `/${segments.map((one) => (one.kind === "static" ? one.text : ":param")).join("/")}`;
}

function pathOf(segments: readonly RouteSegment[]): string {
  return `/${segments.map((one) => (one.kind === "static" ? one.text : `:${one.name}`)).join("/")}`;
}

function repeatedParam(segments: readonly RouteSegment[]): string | undefined {
  const names = segments.flatMap((segment) => (segment.kind === "param" ? [segment.name] : []));
  return names.find((name, index) => names.indexOf(name) !== index);
}

function parseRoute(file: string, prefix: string): Result<ApiRoute, RouteIssue> {
  const names = splitPath(file.replace(/\.ts$/u, "").replace(DEFAULT_NAME, ""));
  const parsed = names.map(parseSegment);
  const invalid = names.find((_, index) => parsed[index] === undefined);
  if (invalid !== undefined) {
    const message = `\`${invalid}\` is no route segment; a parameter is a whole name like \`[id]\``;
    return err(issue("invalid_segment", file, message));
  }
  const segments = [...splitPath(prefix).map(parseStatic), ...parsed.flatMap((one) => one ?? [])];
  const repeated = repeatedParam(segments);
  if (repeated !== undefined) {
    const message = `the parameter \`${repeated}\` occurs more than once`;
    return err(issue("duplicate_param", file, message));
  }
  return ok({ file, path: pathOf(segments), key: keyOf(segments), segments });
}

/** Finds a parameter that another file names differently at the same place. */
function paramConflict(
  { file, segments }: ApiRoute,
  names: ReadonlyMap<string, string>,
): RouteIssue | undefined {
  for (const [index, segment] of segments.entries()) {
    const known = names.get(keyOf(segments.slice(0, index + 1)));
    if (segment.kind === "param" && known !== undefined && known !== segment.name) {
      const message = `\`[${segment.name}]\` is \`[${known}]\` in another route at the same level`;
      return issue("param_conflict", file, message);
    }
  }
  return undefined;
}

function duplicateOf(
  { file, key }: ApiRoute,
  routes: ReadonlyMap<string, ApiRoute>,
): RouteIssue | undefined {
  const other = routes.get(key);
  return other && issue("duplicate_route", file, `\`${other.file}\` already serves ${other.path}`);
}

function compareText(a: string, b: string): number {
  return Number(a > b) - Number(a < b);
}

function compareSegments(a: RouteSegment, b: RouteSegment): number {
  if (a.kind === "static" && b.kind === "static") {
    return compareText(a.text, b.text);
  }
  return Number(a.kind === "param") - Number(b.kind === "param");
}

function compareRoutes({ segments: a }: ApiRoute, { segments: b }: ApiRoute): number {
  for (const [index, segment] of a.entries()) {
    const other = b[index];
    const order = other === undefined ? 1 : compareSegments(segment, other);
    if (order !== 0) {
      return order;
    }
  }
  return a.length - b.length;
}

/**
 * Turns the files under `api.path`, relative to it, into routes below `prefix`. Of files that
 * conflict, the first by name keeps its route.
 */
export function createRouteTable(files: readonly string[], prefix: string): RouteTable {
  const issues: RouteIssue[] = [];
  const routes = new Map<string, ApiRoute>();
  const params = new Map<string, string>();
  for (const file of files.filter(isRouteFile).toSorted(compareText)) {
    const parsed = parseRoute(file, prefix);
    const found = parsed.ok
      ? (duplicateOf(parsed.value, routes) ?? paramConflict(parsed.value, params))
      : parsed.error;
    if (found !== undefined) {
      issues.push(found);
    } else if (parsed.ok) {
      addRoute(parsed.value, routes, params);
    }
  }
  return { routes: [...routes.values()].toSorted(compareRoutes), issues };
}

function addRoute(
  route: ApiRoute,
  routes: Map<string, ApiRoute>,
  params: Map<string, string>,
): void {
  routes.set(route.key, route);
  for (const [index, segment] of route.segments.entries()) {
    if (segment.kind === "param") {
      params.set(keyOf(route.segments.slice(0, index + 1)), segment.name);
    }
  }
}

function decode(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

function matchSegments(
  segments: readonly RouteSegment[],
  texts: readonly (string | undefined)[],
): RouteMatch["params"] | undefined {
  const isMatch = segments.every((segment, index) =>
    segment.kind === "static" ? segment.text === texts[index] : Boolean(texts[index]),
  );
  if (!isMatch || segments.length !== texts.length) {
    return undefined;
  }
  return Object.fromEntries(
    segments.flatMap((segment, index) =>
      segment.kind === "param" ? [[segment.name, texts[index] ?? ""]] : [],
    ),
  );
}

/** Finds the route of a request path, whose query is ignored. Parameters are percent-decoded. */
export function matchRoute(routes: readonly ApiRoute[], url: string): RouteMatch | undefined {
  const texts = splitPath(url.replace(/[?#].*$/su, "")).map(decode);
  for (const route of routes) {
    const params = matchSegments(route.segments, texts);
    if (params !== undefined) {
      return { route, params };
    }
  }
  return undefined;
}
