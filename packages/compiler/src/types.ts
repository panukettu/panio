import type { BleCharSpec, BusKind, NeoPixelOrder, PinDefinition } from "@0xp/panio/hal";
import type {
  ArrayLiteralExpression,
  ArrowFunction,
  BindingElement,
  CallExpression,
  FunctionDeclaration,
  FunctionExpression,
  ImportSpecifier,
  NewExpression,
  Node,
  ObjectLiteralExpression,
  ParameterDeclaration,
  SourceFile,
  VariableDeclaration,
} from "typescript/ast";
import type { Checker, Program } from "typescript/async";

import type { BoardManifest } from "#boards";

/* ---- Public API ---- */

export interface ProjectOptions {
  readonly board: BoardManifest;
  /** Entry module, relative to `projectRoot`. */
  readonly entry: string;
  readonly projectRoot: string;
  /** File contents by path relative to `projectRoot`; they shadow files on disk. */
  readonly virtualFiles?: Readonly<Record<string, string>>;
}

/** An entry of `Bun.embeddedFiles`. */
export interface NamedBlob extends Blob {
  readonly name: string;
}

export type Severity = "error" | "warning";

/** TypeScript's own errors keep their number as `TS<code>`. */
export type DiagnosticCode =
  | `TS${number}`
  | "ANY_TYPE"
  | "ARRAY_INDEX"
  | "ARRAY_RECURSION"
  | "ASYNC_RECURSION"
  | "AWAIT_POSITION"
  | "BLOCKING_LOOP"
  | "BUS_PIN"
  | "CHANNEL_SPSC"
  | "CROSS_CORE_ARRAY"
  | "CROSS_CORE_CHANNEL"
  | "CROSS_CORE_DEVICE"
  | "DEVICE_OPTION"
  | "DURATION_RANGE"
  | "DYNAMIC_ALLOC"
  | "DYNAMIC_CODE"
  | "DYNAMIC_DELETE"
  | "EVALUATION_ORDER"
  | "EXCEPTION"
  | "FLOATING_PROMISE"
  | "I2C_ADDRESS_CONFLICT"
  | "INPUT_UNSUPPORTED"
  | "LIMIT_EXCEEDED"
  | "LOSSY_NUMBER"
  | "MODULE_NOT_FOUND"
  | "MUTABLE_CAPTURE"
  | "NO_RADIO"
  | "NOT_CONSTANT"
  | "NUMBER_RANGE"
  | "PIN_CONFLICT"
  | "PROGRAM_SHAPE"
  | "SINGLE_CORE"
  | "SRAM_OVERFLOW"
  | "STATE_TYPE"
  | "UNSUPPORTED";

export interface Diagnostic {
  /** Path relative to `projectRoot`. */
  readonly file: string;
  /** 1-based. */
  readonly line: number;
  /** 1-based. */
  readonly col: number;
  readonly code: DiagnosticCode;
  readonly severity: Severity;
  readonly message: string;
}

export type MemoryCategory = "hal" | "rt" | "state" | "devices" | "tasks" | "channels" | "arrays";

export interface MemoryBreakdownItem {
  readonly name: string;
  readonly category: MemoryCategory;
  readonly bytes: number;
}

/** `flash` takes no SRAM on AVR; `frame` is part of the frame of its task. */
export type ArrayStorage = "flash" | "static" | "frame";

export interface ArrayReport {
  readonly name: string;
  readonly element: string;
  readonly length: number;
  readonly storage: ArrayStorage;
  readonly bytes: number;
}

export interface MemoryReport {
  readonly halOverheadBytes: number;
  readonly rtOverheadBytes: number;
  readonly stateBytes: number;
  readonly devicesBytes: number;
  readonly tasksBytes: number;
  readonly channelsBytes: number;
  /** Only arrays with static storage of their own. */
  readonly arraysBytes: number;
  readonly totalSramBytes: number;
  readonly sramLimitBytes: number;
  readonly sramPct: number;
  readonly fits: boolean;
  readonly items: readonly MemoryBreakdownItem[];
  readonly arrays: readonly ArrayReport[];
}

export interface CheckResult {
  readonly diagnostics: readonly Diagnostic[];
  /** Absent when errors prevented static analysis from completing. */
  readonly memory?: MemoryReport;
}

export type RadioKind = "wifi" | "ble";

/** Radio stacks the firmware needs: `PANIO_USE_WIFI` and `PANIO_USE_BLE`. */
export type Features = Readonly<Record<RadioKind, boolean>>;

export interface CompileOutput {
  /** `app.c` */
  readonly source: string;
  /** `panio_gen.h` */
  readonly header: string;
  readonly features: Features;
}

export interface CompileResult extends CheckResult {
  /** Absent when any diagnostic is an error. */
  readonly output?: CompileOutput;
}

/* ---- C types ---- */

export type SizedIntName = "u8" | "i8" | "u16" | "i16" | "u32" | "i32";

/**
 * The source cannot name `i33` and `i64`, which hold results of a `u32` with a negative number. Both
 * are `int64_t`; an `i33` is a sign and 32 bits, so printing and dividing it stays cheap.
 */
export type IntName = SizedIntName | "i33" | "i64";

/** `symbol` is an interned string-literal union member, `string` points to static text. */
export type ScalarName =
  | IntName
  | "bool"
  | "f32"
  | "duration"
  | "symbol"
  | "string"
  | "size"
  | "char"
  | "error"
  | "wifi_error"
  | "ble_error";

export interface VoidType {
  readonly kind: "void";
}

export interface ScalarType {
  readonly kind: "scalar";
  readonly name: ScalarName;
}

export interface PointerType {
  readonly kind: "pointer";
  /** C declaration of a member with this type; `$` stands for the member name. */
  readonly declaration: string;
}

export interface ArrayType {
  readonly kind: "array";
  readonly element: CType;
  readonly length: number;
}

export interface Field {
  readonly name: string;
  readonly type: CType;
  readonly shared?: boolean;
}

export interface StructType {
  readonly kind: "struct";
  readonly name: string;
  readonly role: "record" | "result" | "optional";
  readonly fields: readonly Field[];
  /** Declared by `panio_hal.h`. */
  readonly isExternal?: true;
}

export interface UnionType {
  readonly kind: "union";
  readonly fields: readonly Field[];
}

export type CType = VoidType | ScalarType | PointerType | ArrayType | StructType | UnionType;

export interface Abi {
  readonly pointerBytes: number;
  readonly sizeBytes: number;
  readonly errorBytes: number;
  readonly maxAlign: number;
}

export interface Layout {
  readonly size: number;
  readonly align: number;
}

/* ---- Type facts (TypeScript checker results as plain data) ---- */

/** A plain `number`: sized by its initializer. */
export interface NumberFact {
  readonly kind: "number";
}

export interface ChannelFact {
  readonly kind: "channel";
  readonly element: CType;
}

/** An array or a tuple whose members share one type. */
export interface SequenceFact {
  readonly kind: "sequence";
  readonly element: CType | NumberFact;
  readonly isReadonly: boolean;
}

export interface UnsupportedFact {
  readonly kind: "unsupported";
  readonly text: string;
}

export type TypeFact = CType | NumberFact | ChannelFact | SequenceFact | UnsupportedFact;

export interface FunctionFact {
  readonly returns: TypeFact;
  readonly isPromise: boolean;
}

export interface TypeFacts {
  readonly ofNode: ReadonlyMap<Node, TypeFact>;
  readonly ofFunction: ReadonlyMap<Node, FunctionFact>;
  /** Expressions whose type is a JavaScript array. */
  readonly arrays: ReadonlySet<Node>;
}

/** Structs are interned by shape, so equal shapes share one C type. */
export type StructRegistry = Map<string, StructType>;

export interface Session {
  readonly program: Program;
  readonly checker: Checker;
}

/* ---- Modules, scopes and static references ---- */

export interface Module {
  readonly path: string;
  readonly file: SourceFile;
  /** Resolved file by module specifier; `@0xp/panio/*` specifiers are absent. */
  readonly imports: ReadonlyMap<string, string>;
}

export interface Project {
  readonly board: BoardManifest;
  readonly root: string;
  /** In evaluation order: imported modules come before their importers. */
  readonly modules: ReadonlyMap<string, Module>;
  readonly facts: TypeFacts;
  readonly structs: StructRegistry;
}

export type FunctionNode = FunctionDeclaration | ArrowFunction | FunctionExpression;

export type ValueDeclaration =
  | VariableDeclaration
  | BindingElement
  | ParameterDeclaration
  | FunctionDeclaration;

export type LexicalDeclaration = ValueDeclaration | ImportSpecifier;

export interface PanioExport {
  readonly kind: "panio";
  readonly module: string;
  readonly name: string;
}

export interface LocalDeclaration {
  readonly kind: "declaration";
  readonly node: ValueDeclaration;
}

export type Binding = PanioExport | LocalDeclaration;

export interface GlobalRef {
  readonly kind: "global";
  readonly name: string;
}

export interface BuiltinRef {
  readonly kind: "builtin";
  readonly name: string;
}

export interface BoardRef {
  readonly kind: "board" | "pins";
}

export interface PinRef {
  readonly kind: "pin";
  readonly pin: PinDefinition;
}

export interface BusRef {
  readonly kind: "bus";
  readonly bus: BusKind;
  readonly id: number;
}

export interface RadioRef {
  readonly kind: "radio";
  readonly radio: RadioKind;
}

export interface InstanceRef {
  readonly kind: "instance";
  readonly className: string;
  readonly node: NewExpression;
}

export interface ProgramPartRef {
  readonly kind: "state" | "devices";
  readonly program: NewExpression;
}

export interface StateFieldRef {
  readonly kind: "stateField";
  readonly name: string;
}

export interface MemberRef {
  readonly kind: "member";
  readonly owner: InstanceRef | GlobalRef | MemberRef;
  readonly name: string;
}

export interface RecordRef {
  readonly kind: "record";
  readonly node: ObjectLiteralExpression;
}

/** `[a, b]` or `new Array<T>(length).fill(value)`. */
export type ArrayNode = ArrayLiteralExpression | CallExpression;

export interface ArrayRef {
  readonly kind: "array";
  readonly node: ArrayNode;
}

export interface FunctionRef {
  readonly kind: "function";
  readonly node: FunctionNode;
}

/** What an expression denotes at compile time, independent of runtime values. */
export type Ref =
  | GlobalRef
  | BuiltinRef
  | BoardRef
  | PinRef
  | BusRef
  | RadioRef
  | InstanceRef
  | ProgramPartRef
  | StateFieldRef
  | MemberRef
  | RecordRef
  | ArrayRef
  | FunctionRef;

export interface DurationValue {
  readonly kind: "duration";
  readonly us: number;
}

export interface FrequencyValue {
  readonly kind: "frequency";
  readonly hz: number;
}

export type Constant = number | string | boolean | DurationValue | FrequencyValue;

export interface Reporter {
  readonly error: (node: Node, code: DiagnosticCode, message: string) => void;
  readonly warn: (node: Node, code: DiagnosticCode, message: string) => void;
}

export interface Analysis {
  readonly project: Project;
  readonly reporter: Reporter;
  /** Variables being resolved right now; breaks cycles such as `const a = a`. */
  readonly resolving: Set<Node>;
}

/* ---- Program model ---- */

export interface StateField {
  readonly name: string;
  readonly cName: string;
  readonly type: ScalarType;
  readonly initial: Constant;
  readonly node: Node;
}

export type PinRole =
  | "output"
  | "input"
  | "neopixel"
  | "i2c_sda"
  | "i2c_scl"
  | "spi_sck"
  | "spi_mosi"
  | "spi_cs";

export interface PinClaim {
  readonly pin: PinDefinition;
  readonly role: PinRole;
  readonly bus?: BusRef;
  readonly node: Node;
}

export interface DeviceBase {
  readonly name: string;
  readonly cName: string;
  readonly node: NewExpression;
  readonly pins: readonly PinClaim[];
}

export interface LedDevice extends DeviceBase {
  readonly kind: "Led";
  readonly pin: number;
  readonly activeLow: boolean;
  readonly pwmHz: number;
}

export interface ButtonDevice extends DeviceBase {
  readonly kind: "Button";
  readonly pin: number;
  readonly pull: "none" | "up" | "down";
  readonly debounceMs: number;
  readonly longPressMs: number;
  readonly activeLow: boolean;
}

export interface NeoPixelDevice extends DeviceBase {
  readonly kind: "NeoPixel";
  readonly pin: number;
  readonly count: number;
  readonly order: NeoPixelOrder;
}

export interface I2cSettings {
  readonly bus: BusRef;
  readonly sda: number;
  readonly scl: number;
  readonly address: number;
  readonly frequencyHz: number;
}

export interface Ssd1306Device extends DeviceBase {
  readonly kind: "SSD1306";
  readonly i2c: I2cSettings;
  readonly width: number;
  readonly height: number;
}

export interface Bme280Device extends DeviceBase {
  readonly kind: "BME280";
  readonly i2c: I2cSettings;
}

/** Pin ids; optional pins are absent when not wired. */
export interface St7789Pins {
  readonly sck: number;
  readonly mosi: number;
  readonly dc: number;
  readonly cs?: number;
  readonly rst?: number;
  readonly bl?: number;
}

export interface St7789Device extends DeviceBase {
  readonly kind: "ST7789";
  readonly bus: BusRef;
  readonly wiring: St7789Pins;
  readonly width: number;
  readonly height: number;
  readonly frequencyHz: number;
  readonly mode: number;
  readonly xOffset: number;
  readonly yOffset: number;
}

/** Buffer capacities are in UTF-8 bytes. */
export interface WifiDevice extends DeviceBase {
  readonly kind: "Wifi";
  readonly rxBytes: number;
  readonly txBytes: number;
  readonly urlBytes: number;
}

export interface BleChar extends BleCharSpec {
  readonly name: string;
}

export interface BleDevice extends DeviceBase {
  readonly kind: "Ble";
  readonly advertisedName: string;
  /** By id. */
  readonly chars: readonly BleChar[];
}

export type RadioDevice = WifiDevice | BleDevice;

export type Device =
  | LedDevice
  | ButtonDevice
  | NeoPixelDevice
  | Ssd1306Device
  | St7789Device
  | Bme280Device
  | RadioDevice;

export type DeviceKind = Device["kind"];

export type ButtonEvent = "press" | "release" | "change" | "longPress";

export type LinkEvent = "connected" | "disconnected";

export interface ButtonOrigin {
  readonly kind: "button";
  readonly device: ButtonDevice;
  readonly event: ButtonEvent;
}

export interface LinkOrigin {
  readonly kind: "link";
  readonly device: RadioDevice;
  readonly event: LinkEvent;
}

/** One characteristic of a `Ble` device. */
export interface BoundChar {
  readonly device: BleDevice;
  readonly char: BleChar;
}

/** Writes of a characteristic by the central. */
export interface WriteOrigin extends BoundChar {
  readonly kind: "write";
}

export type EventOrigin = ButtonOrigin | LinkOrigin | WriteOrigin;

export interface RegistrationBase {
  readonly handler: FunctionNode;
  readonly node: Node;
}

export interface OnRegistration extends RegistrationBase {
  readonly kind: "on";
  readonly origin: EventOrigin;
}

export interface EveryRegistration extends RegistrationBase {
  readonly kind: "every";
  readonly periodMs: number;
}

export interface WatchRegistration extends RegistrationBase {
  readonly kind: "watch";
  readonly field: StateField;
}

export interface SpawnRegistration extends RegistrationBase {
  readonly kind: "spawn" | "spawn1";
}

export type Registration =
  | OnRegistration
  | EveryRegistration
  | WatchRegistration
  | SpawnRegistration;

export interface ProgramModel {
  readonly node: NewExpression;
  readonly state: ReadonlyMap<string, StateField>;
  readonly devices: ReadonlyMap<NewExpression, Device>;
  readonly registrations: readonly Registration[];
  /** Module-level statements that run once during init, in evaluation order. */
  readonly boot: readonly Node[];
}

export type CoreId = 0 | 1;

export interface ChannelUse {
  readonly channel: NewExpression;
  readonly side: "sender" | "receiver";
  /** Whether the task parks on the channel while it waits. */
  readonly waits: boolean;
  readonly node: Node;
}

export interface ArrayUse {
  readonly node: Node;
  readonly isWritten: boolean;
}

export interface CallEdge {
  readonly callee: FunctionNode;
  readonly node: Node;
}

/** Everything one function touches directly, without following its calls. */
export interface FunctionUsage {
  readonly calls: readonly CallEdge[];
  readonly state: ReadonlyMap<string, Node>;
  readonly devices: ReadonlyMap<Device, Node>;
  readonly channels: readonly ChannelUse[];
  readonly arrays: ReadonlyMap<ArrayNode, ArrayUse>;
}

export interface OwnershipModel {
  /** State fields touched by core 1. */
  readonly sharedState: ReadonlySet<string>;
  readonly core1Devices: ReadonlySet<Device>;
}

/* ---- Lowering ---- */

export interface Expr {
  readonly code: string;
  readonly type: CType;
  /** Known at compile time, e.g. for range checks. */
  readonly constant?: Constant;
}

/** A value that may be `undefined`. */
export interface OptionalExpr {
  /** C condition to evaluate before the value; absent when the value always exists. */
  readonly isPresent?: string;
  readonly value: Expr;
}

export interface ArrayInstance {
  /** In the source; for messages and reports. */
  readonly name: string;
  readonly code: string;
  readonly element: CType;
  readonly length: number;
  readonly storage: ArrayStorage;
  /** Set for arrays that are complete before the program starts. */
  readonly initializer?: string;
}

export interface FunctionUnit {
  readonly node: FunctionNode;
  readonly cName: string;
  /** Compiled to a poll function with a static frame instead of a plain C function. */
  readonly suspends: boolean;
  readonly params: readonly Field[];
  /** For a plain `number`, `i32` until the body is lowered. */
  readonly returns: CType;
}

export interface LoweredFunction {
  readonly unit: FunctionUnit;
  readonly body: readonly string[];
  readonly frame?: StructType;
}

export interface ChannelInstance {
  readonly cName: string;
  readonly element: CType;
  readonly capacity: number;
}

export interface Codegen {
  readonly analysis: Analysis;
  readonly model: ProgramModel;
  readonly ownership: OwnershipModel;
  /** Fields that need compare-and-set writes, with their dirty bit. */
  readonly watched: ReadonlyMap<string, number>;
  readonly units: Map<FunctionNode, FunctionUnit>;
  readonly functions: Map<FunctionNode, LoweredFunction>;
  readonly channels: Map<NewExpression, ChannelInstance>;
  readonly arrays: Map<ArrayNode, ArrayInstance>;
  /** C names of the texts that static arrays point to, by literal text. */
  readonly texts: Map<string, string>;
  /** Element types that are read from flash, by the name of the function that does it. */
  readonly flashReads: Map<string, CType>;
  /** String literals used as values, by literal text. */
  readonly symbols: Map<string, string>;
  /** Driver functions referenced by generated code. */
  readonly snippets: Set<string>;
  readonly cNames: Set<string>;
}

/** How a function that is not declared by name is called: its C name and argument types. */
export interface HandlerRole {
  readonly name: string;
  readonly args: readonly CType[];
}

export interface Local {
  readonly code: string;
  readonly type: CType;
}

export interface FunctionScope {
  readonly codegen: Codegen;
  /** Absent for module-level statements. */
  readonly unit?: FunctionUnit;
  readonly locals: Map<Node, Local>;
  readonly localNames: Set<string>;
  readonly lines: string[];
  /** Declarations of variables that expressions need, for the top of the function. */
  readonly temporaries: string[];
  readonly frameFields: Field[];
  /** Child frames of awaited calls, by union member name. */
  readonly awaited: Map<string, CType>;
  /** One entry per suspension point, so its size is the last `switch` state. */
  readonly suspensions: Node[];
  /** Returned plain numbers. */
  readonly returned: PendingValue[];
  /** What `break` leaves, innermost last. */
  readonly breakTargets: ("loop" | "switch")[];
}

export interface OperandPair {
  readonly left: Expr;
  readonly right: Expr;
}

/** A line that waits for the type of its value, which depends on values that follow. */
export interface PendingValue {
  readonly node: Node;
  readonly value: Expr;
  /** Index in the lines of the function. */
  readonly line: number;
}

/** One formatted piece of a string: a `panio_text_*` helper and what it appends. */
export interface TextPart {
  readonly helper: string;
  readonly args: string;
}

/** Static memory that keeps a text while an operation runs. */
export interface TextTarget {
  readonly chars: string;
  /** C expression, including the NUL. */
  readonly capacity: string;
  /** Flag that is set when the text does not fit. */
  readonly overflow: string;
}

/** Calls that consume a string, given the C expression of its characters. */
export interface TextSink {
  readonly flash: (chars: string) => string;
  readonly ram: (chars: string) => string;
}

/* ---- Device drivers ---- */

export interface CanvasInfo {
  readonly width: number;
  readonly height: number;
  /** `mono1` pixels instead of `rgb565`. */
  readonly mono1: boolean;
}

export interface ParamSpec {
  readonly name: string;
  readonly type: ScalarType;
  /** C expression used when the argument is omitted. */
  readonly fallback?: string;
  /** Member of the device that holds a copy of the text while the operation runs. */
  readonly buffer?: string;
}

export interface MethodSpec {
  readonly fn: string;
  readonly params: readonly ParamSpec[];
  readonly returns: CType;
  /** Operation frame of methods that wait for hardware. */
  readonly op?: StructType;
  /** Member of `op` that holds the outcome; `result` when absent. */
  readonly resultField?: string;
  /** For functions of the board's only radio, which need no device argument. */
  readonly takesDevice?: false;
}

export interface CSnippet {
  readonly name: string;
  readonly code: string;
}

export interface StaticObject {
  readonly name: string;
  readonly category: MemoryCategory;
  readonly type: CType;
  /** Designated initializer; zero-initialized when absent. */
  readonly initializer?: string;
  readonly isInFlash?: true;
  readonly label: string;
}

/** A registration together with the function that handles it. */
export interface Handler {
  readonly registration: Registration;
  /** Stem of the C names that belong to this registration. */
  readonly name: string;
  readonly unit: FunctionUnit;
}

/** C code contributed by one part of the program. */
export interface CodeUnit {
  readonly statics: readonly StaticObject[];
  /** Declarations that later code refers to before their definition. */
  readonly prototypes: readonly string[];
  readonly functions: readonly string[];
  readonly init: Readonly<Record<CoreId, readonly string[]>>;
}

export interface GeneratedProgram extends CompileOutput {
  /** Every static object that ends up in the firmware. */
  readonly statics: readonly StaticObject[];
  readonly arrays: readonly ArrayInstance[];
}

/** Capacities of the fixed tables in `panio_rt_t`, for one core. */
export interface ExecutorSizing {
  readonly tasks: number;
  readonly watchers: number;
  readonly events: number;
  readonly timers: number;
}
