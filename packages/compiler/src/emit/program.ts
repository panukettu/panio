import { isSpiDevice } from "../analysis/pins.ts";
import {
  declare,
  headerOf,
  isFlagged,
  isSlice,
  spell,
  TEXT,
  TEXT_FIELDS,
  defineStruct,
} from "../ctypes.ts";
import { canvasOf } from "../drivers/methods.ts";
import { isAudioDevice, isPulseDevice } from "../drivers/signal-methods.ts";
import { type StringUse, selectSnippets } from "../drivers/snippets.ts";
import { SSD1306_MIN_TX } from "../drivers/structs.ts";
import { functionSymbol, labelSnippets, programLabels } from "../labels.ts";
import { inputsOf } from "../lower/functions.ts";
import { LIBM_FUNCTIONS } from "../lower/math.ts";
import { sharedElement } from "../lower/pointers.ts";
import { stringLiteral, symbolName } from "../lower/values.ts";
import { outlineProgram } from "../report.ts";
import type {
  CSnippet,
  CodeUnit,
  Codegen,
  CoreId,
  Device,
  ExecutorSizing,
  Features,
  GeneratedProgram,
  Handler,
  LoweredFunction,
  OptionalFeature,
  RouteHandler,
  SpiUser,
  StaticObject,
  CType,
} from "../types.ts";
import {
  arrayObjects,
  defineFlashReads,
  defineHeaderReads,
  defineTexts,
  usedArrays,
} from "./arrays.ts";
import {
  channelObject,
  checkFieldNames,
  declareChannels,
  defineObject,
  defineStructs,
  structsIn,
} from "./declarations.ts";
import { emitDevices } from "./devices.ts";
import { defineFunction } from "./format.ts";
import { frameBuffers } from "./hal-devices.ts";
import { emitHandlers } from "./handlers.ts";
import { copiesToHeap, emitHeap, emptyArrays } from "./heap.ts";
import { emitHttp, paramCount } from "./http.ts";
import { emitPersist } from "./persist.ts";
import { emitState } from "./state.ts";

export interface ProgramParts {
  readonly handlers: readonly Handler[];
  readonly routes: readonly RouteHandler[];
  /** Module-level statements, run after the devices are set up. */
  readonly boot: readonly string[];
  readonly usage: ExecutorSizing;
}

const SYMBOL_FUNCTION = "panio_symbol_name";

function wordsOf(lines: Iterable<string>): ReadonlySet<string> {
  return new Set([...lines].flatMap((line) => line.match(/\w+/gu) ?? []));
}

/* ---- Functions ---- */

function signatureOf({ unit }: LoweredFunction): string {
  if (unit.suspends) {
    return `static panio_poll_t ${functionSymbol(unit)}(void *raw, const panio_ctx_t *ctx)`;
  }
  const inputs = inputsOf(unit).map(({ type, name }) => declare(type, name));
  const params = inputs.join(", ") || "void";
  const returns = spell(unit.returns);
  return `static ${returns}${returns.endsWith("*") ? "" : " "}${unit.cName}(${params})`;
}

function emitFunctions(codegen: Codegen): CodeUnit {
  const functions = [...codegen.functions.values()];
  return {
    statics: [...[...codegen.channels.values()].map(channelObject), ...arrayObjects(codegen)],
    prototypes: functions.map((lowered) => `${signatureOf(lowered)};`),
    functions: functions.flatMap((lowered) => defineFunction(signatureOf(lowered), lowered.body)),
    init: { 0: [], 1: [] },
  };
}

function emitJson({ json }: Codegen): CodeUnit {
  return {
    statics: [],
    prototypes: [],
    functions: [...json.values()].flatMap(({ signature, body }) => defineFunction(signature, body)),
    init: { 0: [], 1: [] },
  };
}

function symbolFunction({ symbols, snippets }: Codegen): readonly string[] {
  const cases = [...symbols].flatMap(([literal, name]) => [
    `case ${name}:`,
    `return PANIO_STR(${stringLiteral(literal)});`,
  ]);
  return snippets.has(SYMBOL_FUNCTION)
    ? defineFunction(`static const char *${SYMBOL_FUNCTION}(uint8_t symbol)`, [
        "switch (symbol) {",
        ...cases,
        "default:",
        'return PANIO_STR("");',
        "}",
      ])
    : [];
}

/* ---- Entry points ---- */

function hasCore1({ model }: Codegen): boolean {
  return model.registrations.some(({ kind }) => kind === "spawn1");
}

function initOf(units: readonly CodeUnit[], core: CoreId): readonly string[] {
  return units.flatMap(({ init }) => init[core]);
}

const CORE1_ENTRY = [
  "",
  "static void panio_core1_entry(void) {",
  "  panio_app_core1_init();",
  "  panio_rt_run(&g_rt1);",
  "}",
];

function entryPoint(signature: string, isDual: boolean, end: readonly string[]): readonly string[] {
  const launch = isDual ? ["panio_hal_core1_launch(panio_core1_entry);"] : [];
  return defineFunction(signature, [
    "panio_app_init();",
    ...launch,
    "panio_rt_run(&g_rt0);",
    ...end,
  ]).slice(1);
}

function emitEntry(
  codegen: Codegen,
  units: readonly CodeUnit[],
  parts: ProgramParts,
  heap: readonly StaticObject[],
): readonly string[] {
  const isDual = hasCore1(codegen);
  const core1 = [
    ...defineFunction("panio_rt_t *panio_app_rt1(void)", ["return &g_rt1;"]),
    ...defineFunction("void panio_app_core1_init(void)", [
      "panio_rt_init(&g_rt1);",
      ...initOf(units, 1),
    ]),
  ];
  return [
    ...defineFunction("panio_rt_t *panio_app_rt0(void)", ["return &g_rt0;"]),
    ...defineFunction("void panio_app_init(void)", [
      ...heap.map(({ name }) => `panio_heap_init(${name}, sizeof ${name});`),
      "panio_hal_init();",
      "panio_rt_init(&g_rt0);",
      ...initOf(units, 0),
      ...parts.boot,
    ]),
    ...(isDual ? core1 : []),
    "",
    "#ifndef PANIO_HOST_TEST",
    ...(isDual ? CORE1_ENTRY.slice(1) : []),
    "#ifdef ESP_PLATFORM",
    ...entryPoint("void app_main(void)", isDual, []),
    "#else",
    ...entryPoint("int main(void)", isDual, ["return 0;"]),
    "#endif",
    "#endif",
  ];
}

/* ---- Driver configuration ---- */

/**
 * Drivers that set the bus up again before each transfer if they share it with another device; the
 * HAL does that for an `SdCard`.
 */
const SHARED_BUS_SWITCHES: Readonly<Partial<Record<SpiUser["kind"], string>>> = {
  ST7789: "PANIO_ST7789_SHARED_BUS",
  GC9A01: "PANIO_GC9A01_SHARED_BUS",
  SpiDevice: "PANIO_SPI_DEV_SHARED_BUS",
  ST7735S: "PANIO_ST7735S_SHARED_BUS",
  MAX7219: "PANIO_MAX7219_SHARED_BUS",
  XPT2046: "PANIO_XPT2046_SHARED_BUS",
  ILI9341: "PANIO_ILI9341_SHARED_BUS",
  ILI9486: "PANIO_ILI9486_SHARED_BUS",
  SSD1680: "PANIO_SSD1680_SHARED_BUS",
  RC522: "PANIO_RC522_SHARED_BUS",
};

function sharedBusSwitches(devices: readonly Device[]): readonly string[] {
  const buses = Map.groupBy(devices.filter(isSpiDevice), ({ bus }) => bus.id);
  const sharing = [...buses.values()].filter((group) => group.length > 1).flat();
  return [...new Set(sharing.flatMap(({ kind }) => SHARED_BUS_SWITCHES[kind] ?? []))];
}

const LED_PWM = ["panio_led_set_brightness", "panio_led_set_duty"];

function driverSwitches(codegen: Codegen): readonly string[] {
  const { model, snippets } = codegen;
  const devices = [...model.devices.values()];
  const kinds = new Set(devices.map(({ kind }) => kind));
  const formats = new Set(devices.map((device) => canvasOf(device)?.format));
  const switches: readonly (readonly [string, boolean])[] = [
    ["PANIO_LED_PWM", LED_PWM.some((name) => snippets.has(name))],
    ["PANIO_TEXT_LOGS", snippets.has("panio_text_log")],
    ["PANIO_CANVAS_MONO1", formats.has("mono1")],
    ["PANIO_CANVAS_RGB565", formats.has("rgb565")],
    ...sharedBusSwitches(devices).map((name) => [name, true] as const),
    [`PANIO_SSD1306_MIN_TX ${SSD1306_MIN_TX}`, kinds.has("SSD1306")],
    [`PANIO_HTTP_PARAMS ${paramCount(model.http)}`, paramCount(model.http) > 0],
    ["PANIO_HTTP_SOCKETS", featuresOf(codegen).ws],
  ];
  const defines = switches.flatMap(([name, isOn]) => (isOn ? [`#define ${name}`] : []));
  const events = "PANIO_BUTTON_RELEASE = 0, PANIO_BUTTON_PRESS, PANIO_BUTTON_LONG_PRESS";
  return [...defines, ...(kinds.has("Button") ? [`enum { ${events} };`] : [])];
}

/* ---- Files ---- */

function internDriverSymbols(codegen: Codegen, snippets: readonly CSnippet[]): void {
  for (const { code } of snippets) {
    for (const { groups } of code.matchAll(/PANIO_SYM_(?<literal>\w+)/gu)) {
      symbolName(codegen, groups?.["literal"] ?? "");
    }
  }
}

function tableChecks({ tasks, watchers, events, timers }: ExecutorSizing): readonly string[] {
  const needs = { TASKS: tasks, WATCHERS: watchers, EVENTS: events, TIMERS: timers };
  return Object.entries(needs)
    .filter(([, count]) => count > 0)
    .map(
      ([table, count]) =>
        `_Static_assert(PANIO_MAX_${table} >= ${count}, "this program needs PANIO_MAX_${table} >= ${count}");`,
    );
}

const FLASH_MACROS = [
  "#ifdef __AVR__",
  "#define PANIO_STR(s) PSTR(s)",
  "#define PANIO_LOG_FLASH(p) panio_hal_uart_log_p(p)",
  "#else",
  "#define PANIO_STR(s) (s)",
  "#define PANIO_LOG_FLASH(p) panio_hal_uart_log(p)",
  "#endif",
  "#define PANIO_FALLTHROUGH __attribute__((fallthrough))",
];

const HEADER_MACROS = ["#define PANIO_ARR_FLASH 1u", "#define PANIO_ARR_UNWATCHED UINT8_MAX"];

const HEAP_MACROS = ["#define PANIO_ARR_HEAP 2u"];

/** Strings without a flag are in flash; those in RAM without an owner belong to a device. */
const STRING_TYPE = [
  "#define PANIO_STR_RAM 1u",
  "#define PANIO_STR_HEAP 2u",
  ...defineStruct({ kind: "struct", role: "record", name: spell(TEXT), fields: TEXT_FIELDS }),
];

function buildsStrings({ analysis }: Codegen): boolean {
  return analysis.project.facts.text.name === "text";
}

function stringUse(codegen: Codegen, statics: readonly StaticObject[]): StringUse {
  if (!buildsStrings(codegen)) {
    return "static";
  }
  return statics.some(({ category }) => category === "heap") ? "heap" : "kept";
}

function usesHeap(codegen: Codegen, used: ReadonlySet<string>): boolean {
  return codegen.counted.size > 0 || buildsStrings(codegen) || copiesToHeap(used);
}

function hasHeaders({ ownership, analysis, counted }: Codegen): boolean {
  const { resized, project } = analysis;
  const isReceived = project.facts.receives.size > 0;
  return (
    ownership.passedArrays.size > 0 ||
    resized.size > 0 ||
    counted.size > 0 ||
    analysis.getsPayloads ||
    analysis.readsLists ||
    isReceived
  );
}

function signalFeatures(devices: readonly Device[]): Pick<Features, OptionalFeature> {
  return {
    ...(devices.some(isPulseDevice) && { pulse: true }),
    ...(devices.some(isAudioDevice) && { audio: true }),
  };
}

function optionalFeatures({ model, snippets }: Codegen): Pick<Features, OptionalFeature> {
  const devices = [...model.devices.values()];
  const kinds = new Set(devices.map(({ kind }) => kind));
  const usesPsram = devices.some((device) => device.kind === "Camera" && device.usePsram);
  return {
    ...(model.persist.size > 0 && { persist: true }),
    ...(kinds.has("Stepper") && { stepper: true }),
    ...(usesPsram && { psram: true }),
    ...(kinds.has("Camera") && { camera: true }),
    ...(kinds.has("SdCard") && { sd: true }),
    ...(snippets.has("panio_canvas_jpeg") && { jpeg: true }),
    ...(kinds.has("BleCentral") && { bleCentral: true }),
    ...signalFeatures(devices),
  };
}

/** Texts of a request need the type for them, also if the program has no server. */
function featuresOf(codegen: Codegen): Features {
  const { analysis, model } = codegen;
  const { server, hasWebSockets } = model.http;
  const kinds = new Set([...model.devices.values()].map(({ kind }) => kind));
  const http = server !== undefined || isSlice(analysis.project.facts.text);
  const ws = server !== undefined && hasWebSockets;
  const udp = kinds.has("UdpSocket");
  const ble = kinds.has("Ble") || kinds.has("BleCentral");
  const radios = { wifi: http || udp || kinds.has("Wifi"), ble };
  return { ...radios, http, ws, udp, ...optionalFeatures(codegen) };
}

/** Without its flag, `panio_hal.h` leaves the functions of a feature out. */
function featureChecks(features: Features): readonly string[] {
  const flags = Object.entries(features).flatMap(([name, isUsed]) =>
    isUsed ? [`PANIO_USE_${name.replaceAll(/[A-Z]/gu, "_$&").toUpperCase()}`] : [],
  );
  return flags.flatMap((flag) => [
    `#if !defined(${flag}) || !${flag}`,
    `#error "this program needs the runtime and app.c compiled with -D${flag}=1"`,
    "#endif",
    "",
  ]);
}

const CORE1_DECLARATIONS = [
  '_Static_assert(PANIO_CORES >= 2, "spawn1 needs PANIO_CORES >= 2");',
  "void panio_app_core1_init(void);",
  "panio_rt_t *panio_app_rt1(void);",
];

function countedTypes({ counted }: Codegen): readonly CType[] {
  return [...counted.values()].map((entry) =>
    entry.kind === "array" ? headerOf(entry.element) : entry.type,
  );
}

function structNames(
  codegen: Codegen,
  statics: readonly StaticObject[],
  used: ReadonlySet<string>,
) {
  const { structs } = codegen.analysis.project;
  const functions = [...codegen.functions.values()];
  const frames = functions.flatMap(({ frame }) => frame ?? []);
  const inputs = functions.flatMap(({ unit }) => inputsOf(unit).map(({ type }) => type));
  const pointers = [...codegen.elements.keys()].flatMap(
    (source) => sharedElement(codegen, source) ?? [],
  );
  const named = [...structs.values()].filter(({ name }) => used.has(name));
  const objects = statics.filter(({ category }) => category !== "channels" && category !== "tasks");
  const elements = [...codegen.channels.values()].map(({ element }) => element);
  return structsIn([
    ...named,
    ...elements,
    ...objects.map(({ type }) => type),
    ...countedTypes(codegen),
    ...pointers.map(headerOf),
    ...inputs,
    ...frames,
  ]);
}

function usesLibm({ snippets }: Codegen, used: ReadonlySet<string>): boolean {
  const usesConstant = used.has("INFINITY") || used.has("NAN");
  return usesConstant || LIBM_FUNCTIONS.some((name) => snippets.has(name));
}

const JSON_TYPES = ["panio_json_writer_t", "panio_json_scanner_t"];

function featureIncludes({ http, ws, jpeg, pulse, persist }: Features): readonly string[] {
  return [
    ...(persist ? ['#include "panio_persist.h"'] : []),
    ...(http ? ['#include "panio_http.h"'] : []),
    ...(ws ? ['#include "panio_ws.h"'] : []),
    ...(jpeg ? ['#include "panio_jpeg.h"'] : []),
    ...(pulse ? ['#include "panio_pulse_proto.h"'] : []),
  ];
}

function includes(codegen: Codegen, used: ReadonlySet<string>): readonly string[] {
  return [
    ...(usesLibm(codegen, used) ? ["#include <math.h>"] : []),
    "#include <string.h>",
    "",
    '#include "panio_rt.h"',
    ...featureIncludes(featuresOf(codegen)),
    ...(codegen.json.size > 0 || JSON_TYPES.some((name) => used.has(name))
      ? ['#include "panio_json.h"']
      : []),
    ...(usesHeap(codegen, used) ? ['#include "panio_heap.h"'] : []),
    "",
  ];
}

function symbolNames(symbols: ReadonlyMap<string, string>): readonly string[] {
  const empty = symbols.get("");
  if (empty === undefined) {
    return [...symbols.values()];
  }
  return [empty, ...[...symbols.values()].filter((name) => name !== empty)];
}

function emitHeader(
  codegen: Codegen,
  statics: readonly StaticObject[],
  used: ReadonlySet<string>,
  { usage }: ProgramParts,
): string {
  const { symbols, analysis, counted } = codegen;
  const channels = declareChannels(codegen, used);
  const structs = structNames(codegen, statics, new Set([...used, ...wordsOf(channels)]));
  checkFieldNames(codegen, structs.values());
  const names = symbolNames(symbols).join(", ");
  return `${[
    `/* Generated by panio for ${analysis.project.board.id}. Do not edit. */`,
    "#ifndef PANIO_GEN_H",
    "#define PANIO_GEN_H",
    "",
    ...featureChecks(featuresOf(codegen)),
    ...includes(codegen, used),
    ...FLASH_MACROS,
    ...(hasHeaders(codegen) ? HEADER_MACROS : []),
    ...(counted.size > 0 ? HEAP_MACROS : []),
    ...(isFlagged(codegen.analysis.project.facts.text) ? STRING_TYPE : []),
    "",
    ...tableChecks(usage),
    "",
    ...(symbols.size === 0 ? [] : [`enum { ${names} };`, ""]),
    ...defineStructs(structs.values()),
    ...channels,
    "void panio_app_init(void);",
    "panio_rt_t *panio_app_rt0(void);",
    ...(hasCore1(codegen) ? CORE1_DECLARATIONS : []),
    "",
    "#endif",
  ].join("\n")}\n`;
}

interface SourceParts {
  readonly prototypes: readonly string[];
  readonly statics: readonly StaticObject[];
  readonly code: readonly string[];
  readonly helpers: readonly CSnippet[];
  readonly used: ReadonlySet<string>;
}

/**
 * On AVR, GCC keeps the tables that it makes of a `switch` in RAM, and saves registers in every
 * function to hold the addresses of texts that a loop uses.
 */
const AVR_OPTIONS = [
  "#ifdef __AVR__",
  '#pragma GCC optimize("no-tree-switch-conversion", "no-move-loop-invariants")',
  "#endif",
];

function emitSource(codegen: Codegen, parts: SourceParts): string {
  const { prototypes, statics, code, helpers, used } = parts;
  const needed = wordsOf(helpers.map((helper) => helper.code));
  const snippets = selectSnippets([...codegen.snippets, ...needed], stringUse(codegen, statics));
  labelSnippets(codegen, snippets);
  internDriverSymbols(codegen, snippets);
  const rts = hasCore1(codegen) ? ["g_rt0", "g_rt1"] : ["g_rt0"];
  const isAvr = codegen.analysis.project.board.hal === "avr";
  const lines = [
    ...(isAvr ? AVR_OPTIONS : []),
    '#include "panio_gen.h"',
    "",
    ...driverSwitches(codegen),
    ...[...snippets, ...helpers].flatMap((snippet) => ["", snippet.code]),
    "",
    ...emptyArrays(structNames(codegen, statics, used).values(), used),
    ...prototypes,
    "",
    ...rts.map((name) => `static panio_rt_t ${name};`),
    ...defineTexts(codegen, used),
    ...statics.map(defineObject),
    ...defineFlashReads(codegen, used),
    ...defineHeaderReads(codegen, used),
    ...symbolFunction(codegen),
    ...code,
  ];
  return `${lines.join("\n")}\n`;
}

function bodiesOf(units: readonly CodeUnit[]): readonly string[] {
  return units.flatMap(({ functions, init }) => [...functions, ...init[0], ...init[1]]);
}

export function emitProgram(codegen: Codegen, parts: ProgramParts): GeneratedProgram {
  const functions = emitFunctions(codegen);
  const units = [
    ...(codegen.model.persist.size ? [emitPersist(codegen)] : []),
    emitDevices(codegen),
    emitJson(codegen),
    functions,
    ...emitHandlers(codegen, parts.handlers),
    emitHttp(codegen, parts.routes),
  ];
  const { helpers, regions } = emitHeap(codegen, wordsOf([...bodiesOf(units), ...parts.boot]));
  const entry = emitEntry(codegen, units, parts, regions);
  const lowered = [...units.flatMap((unit) => unit.functions), ...entry];
  const state = emitState(codegen, (name) => wordsOf(lowered).has(name));
  const code = [...state.functions, ...lowered];
  const objects = [...regions, ...[state, ...units].flatMap((unit) => unit.statics)];
  const used = wordsWithStatics(wordsOf(code), objects);
  const statics = objects.filter(isReferenced(used));
  const features = featuresOf(codegen);
  return {
    source: emitSource(codegen, {
      prototypes: units.flatMap((unit) => unit.prototypes),
      statics,
      code,
      helpers,
      used,
    }),
    header: emitHeader(codegen, statics, used, parts),
    labels: programLabels(codegen, statics),
    features,
    outline: outlineProgram(codegen, parts.usage, features),
    statics,
    arrays: usedArrays(codegen, used),
    frames: frameBuffers(codegen),
  };
}

/** Objects can refer to those before them, as a header does to its array. */
function wordsWithStatics(
  code: ReadonlySet<string>,
  objects: readonly StaticObject[],
): ReadonlySet<string> {
  const words = new Set(code);
  const isUsed = isReferenced(words);
  for (const object of objects.toReversed()) {
    for (const word of isUsed(object) ? wordsOf([object.initializer ?? ""]) : []) {
      words.add(word);
    }
  }
  return words;
}

/** Buffers are only named by the device that owns them. */
function isReferenced(used: ReadonlySet<string>): (object: StaticObject) => boolean {
  return ({ name, category }) => category === "devices" || used.has(name);
}
