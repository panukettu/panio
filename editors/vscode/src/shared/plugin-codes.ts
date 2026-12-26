export const PLUGIN_NAME = "panio-ts-plugin";

/** Numeric codes of the diagnostics of the plugin, whose messages start with `[<panio code>]`. */
export const PLUGIN_CODES = {
  any: 90_001,
  exception: 90_002,
  delete: 90_003,
  var: 90_004,
  class: 90_005,
  enum: 90_006,
  forIn: 90_007,
  label: 90_008,
  with: 90_009,
  yield: 90_010,
  this: 90_011,
  regex: 90_012,
  bigint: 90_013,
  taggedTemplate: 90_014,
  defaultImport: 90_015,
  namespaceImport: 90_016,
  defaultExport: 90_017,
  dynamicCode: 90_018,
  dynamicAlloc: 90_019,
} as const;

const KNOWN_CODES: ReadonlySet<number> = new Set(Object.values(PLUGIN_CODES));

export function isPluginCode(code: number): boolean {
  return KNOWN_CODES.has(code);
}

export function pluginMessage(code: string, message: string): string {
  return `[${code}] ${message}`;
}
