import type {
  ApiRoute,
  AudioMode,
  BleCharSpec,
  BusKind,
  CameraFormat,
  HttpServerConfig,
  UdpConfig,
  HttpServerMethod,
  NeoPixelOrder,
  PinDefinition,
} from "@0xp/panio/hal";
import type {
  ArrayLiteralExpression,
  ArrowFunction,
  BindingElement,
  CallExpression,
  EnumDeclaration,
  EnumMember,
  Expression,
  FunctionDeclaration,
  FunctionExpression,
  ImportSpecifier,
  NewExpression,
  Node,
  ObjectLiteralExpression,
  ParameterDeclaration,
  PropertyAssignment,
  SourceFile,
  VariableDeclaration,
} from "tsrs/ast";
import type { Checker, Program } from "tsrs/async";

import type { BoardManifest, PwmPin } from "#boards";

/* ---- Public API ---- */

/** Where the route modules are, relative to `projectRoot`, and their URL prefix. */
export interface ApiOptions {
  readonly path: string;
  readonly prefix: string;
}

export interface HttpAsset {
  readonly urlPath: string;
  /** Relative to the project root. */
  readonly file: string;
  readonly contentType: string;
  readonly rawBytes: number;
  /** Only builds need the representation sent on the wire. */
  readonly bytes?: Uint8Array<ArrayBuffer>;
  readonly encoding?: "gzip" | "identity";
  readonly etag?: string;
}

export interface HttpProjectInput {
  readonly prefix: string;
  /** Relative to api.path. */
  readonly routeFiles: readonly string[];
  readonly assets: readonly HttpAsset[];
}

export interface ProjectOptions {
  readonly board: BoardManifest;
  /** Entry module, relative to `projectRoot`. */
  readonly entry: string;
  readonly projectRoot: string;
  /** Size of the heap for arrays that need one; they are errors when absent. */
  readonly heapBytes?: number;
  readonly api?: ApiOptions;
  readonly http?: HttpProjectInput;
  /** File contents by path relative to `projectRoot`; they shadow files on disk. */
  readonly virtualFiles?: Readonly<Record<string, string>>;
}

export interface WebTypesOptions extends Pick<ProjectOptions, "projectRoot" | "virtualFiles"> {
  /** The folder of the pages, relative to `projectRoot`. Its `tsconfig.json` is used if there is one. */
  readonly directory: string;
  /** The scripts in that folder, relative to `projectRoot`, saved or not. */
  readonly scripts: readonly string[];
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
  | "ARRAY_ITERATION"
  | "ARRAY_RECURSION"
  | "ARRAY_REPLACED"
  | "ARRAY_UNBOUNDED"
  | "ASYNC_RECURSION"
  | "AWAIT_POSITION"
  | "BLOCKING_LOOP"
  | "BORROWED_TEXT"
  | "BUS_PIN"
  | "CHANNEL_SPSC"
  | "CLOCK_WRAP"
  | "CONDITION"
  | "CROSS_CORE_ARRAY"
  | "CROSS_CORE_CHANNEL"
  | "CROSS_CORE_DEVICE"
  | "DEVICE_NOT_STARTED"
  | "DEVICE_OPTION"
  | "DIVISION_BY_ZERO"
  | "DURATION_RANGE"
  | "DYNAMIC_ALLOC"
  | "DYNAMIC_CODE"
  | "DYNAMIC_DELETE"
  | "EVALUATION_ORDER"
  | "EXCEPTION"
  | "FLASH_OVERFLOW"
  | "FLOATING_INPUT"
  | "FLOATING_PROMISE"
  | "I2C_ADDRESS_CONFLICT"
  | "IGNORED_RESULT"
  | "INPUT_UNSUPPORTED"
  | "LIMIT_EXCEEDED"
  | "LOSSY_NUMBER"
  | "MODULE_NOT_FOUND"
  | "MUTABLE_CAPTURE"
  | "NO_RADIO"
  | "NOT_CONSTANT"
  | "NOT_SHOWN"
  | "NUMBER_RANGE"
  | "PIN_CAPABILITY"
  | "PIN_CONFLICT"
  | "PROGRAM_SHAPE"
  | "PWM_CONFLICT"
  | "ROUTE_CONFLICT"
  | "ROUTE_SHAPE"
  | "SINGLE_CORE"
  | "SLOW_HANDLER"
  | "SRAM_OVERFLOW"
  | "STATE_TYPE"
  | "UNSUPPORTED"
  | "WATCH_CYCLE"
  | "WEB_BUNDLE";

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

export type MemoryCategory =
  | "hal"
  | "rt"
  | "state"
  | "devices"
  | "tasks"
  | "channels"
  | "arrays"
  | "heap"
  | "stack";

export interface MemoryBreakdownItem {
  readonly name: string;
  readonly category: MemoryCategory;
  readonly bytes: number;
}

/** `flash` takes no SRAM on AVR; `frame` and `state` are part of a task frame and of `program.state`. */
export type ArrayStorage = "flash" | "static" | "frame" | "state" | "heap";

export interface ArrayReport {
  readonly name: string;
  readonly element: string;
  /** Elements that fit: the most that the array can ever have. 0 on the heap, which has no such limit. */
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
  /** The region that arrays on the heap share. */
  readonly heapBytes: number;
  /** Kept free on boards where nothing else checks the stack. */
  readonly stackBytes: number;
  readonly totalSramBytes: number;
  readonly sramLimitBytes: number;
  readonly sramPct: number;
  readonly fits: boolean;
  /** Frame buffers in external RAM, for programs that use it. */
  readonly psramBytes?: number;
  readonly psramLimitBytes?: number;
  readonly items: readonly MemoryBreakdownItem[];
  readonly arrays: readonly ArrayReport[];
}

export interface DeviceReport {
  readonly name: string;
  readonly kind: DeviceKind;
  readonly core: CoreId;
  readonly pins: readonly string[];
}

export interface ChannelReport {
  readonly name: string;
  readonly element: string;
  readonly capacity: number;
}

export interface HttpReport {
  readonly routes: number;
  /** URLs with a static file. */
  readonly assets: number;
  /** Flash for the files, each of which counts once. */
  readonly assetBytes: number;
  readonly maxConnections: number;
  readonly rxBufferSize: number;
  readonly txBufferSize: number;
}

/** What a program is made of, with the executor slots of the core that needs the most. */
export interface ProgramReport extends ExecutorSizing {
  /** Cores that run code of the program. */
  readonly cores: 1 | 2;
  readonly features: Features;
  readonly devices: readonly DeviceReport[];
  readonly channels: readonly ChannelReport[];
  /** Present in programs with an `HttpServer`. */
  readonly http?: HttpReport;
  readonly memory: Pick<MemoryReport, "totalSramBytes" | "sramLimitBytes" | "sramPct" | "fits">;
}

export type ProgramOutline = Omit<ProgramReport, "memory">;

export interface CheckResult {
  readonly diagnostics: readonly Diagnostic[];
  /** Absent when errors prevented static analysis from completing. */
  readonly memory?: MemoryReport;
  /** Present whenever `memory` is. */
  readonly report?: ProgramReport;
}

export type RadioKind = "wifi" | "ble";

/** Parts of the HAL that the firmware leaves out unless a program needs them. */
export type OptionalFeature =
  | "persist"
  | "stepper"
  | "psram"
  | "camera"
  | "sd"
  | "jpeg"
  | "pulse"
  | "bleCentral"
  | "audio";

/** What the firmware needs, each with a `PANIO_USE_` flag of its own. */
export type Features = Readonly<Record<RadioKind | "http" | "ws" | "udp", boolean>> &
  Readonly<Partial<Record<OptionalFeature, true>>>;

export interface SymbolLabel {
  readonly group: "project" | "web" | "runtime" | "persist" | ProgramDevice["kind"];
  readonly name: string;
  readonly source?: Pick<Diagnostic, "file" | "line" | "col">;
}

export interface CompileOutput {
  /** `app.c` */
  readonly source: string;
  /** `panio_gen.h` */
  readonly header: string;
  readonly features: Features;
}

export type SymbolLabels = Readonly<Record<string, SymbolLabel>>;

export type CompileResult = CheckResult &
  (
    | { readonly output: CompileOutput; readonly labels: SymbolLabels }
    | { readonly output?: never; readonly labels?: never }
  );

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
  /** Characters that a device keeps, or in flash. */
  | "string"
  /** The same with its length and its owner, for programs that build strings at runtime. */
  | "text"
  /** Like `text` without an owner, where only its flags tell RAM and flash apart. */
  | "view"
  /** Characters without a NUL that can belong to an HTTP request. */
  | "slice"
  | "size"
  | "char"
  | "error"
  | "wifi_error"
  | "ble_error"
  | "tcp_error"
  | "udp_error"
  | "sd_error";

export interface VoidType {
  readonly kind: "void";
}

/** Everything that one pass of code generation stores in a place. */
export interface ValueLog {
  readonly values: Expr[];
  /** Set for a place whose size follows from its values. */
  readonly isOpen?: true;
  /** The size that it needs because its array is also in a place that has one. */
  required?: RequiredSize;
}

export interface RequiredSize {
  readonly type: ScalarType;
  readonly node: Node;
}

/** What the program needs helpers for that count the users of a value. */
export type CountedType =
  | { readonly kind: "array"; readonly element: CType }
  | { readonly kind: "value"; readonly type: CType };

export interface ScalarType {
  readonly kind: "scalar";
  readonly name: ScalarName;
  /** Set for places that record what is stored in them. */
  readonly log?: ValueLog;
  /** Set for a signed type whose place never holds a negative number. */
  readonly isPositive?: boolean;
  /** Set for a `u32` that a sum or a product can have wrapped to. */
  readonly mayWrap?: boolean;
}

export interface PointerType {
  readonly kind: "pointer";
  /** C declaration of a member with this type; `$` stands for the member name. */
  readonly declaration: string;
  /** What it points to, if `app.c` has to declare that. */
  readonly target?: CType;
}

export interface ArrayType {
  readonly kind: "array";
  readonly element: CType;
  readonly length: number;
}

export interface Field {
  readonly name: string;
  /** The key in the source, where C needs another name. */
  readonly sourceName?: string;
  readonly type: CType;
  readonly shared?: boolean;
}

/** What a property is in all objects of one variant of a union. */
export type Tag = string | number | boolean;

/** The objects of a union that have the same fields. */
export interface Variant {
  readonly tags: readonly Tag[];
  /** The type of such an object by itself. */
  readonly record: StructType;
  /** The fields that share their memory with those of other variants. */
  readonly payload?: { readonly name: string; readonly type: StructType };
}

/** The objects that a struct of the role `union` can hold. */
export interface UnionShape {
  /** The property that tells them apart, or absent when their keys do. */
  readonly tag?: string;
  readonly variants: readonly Variant[];
}

export interface StructType {
  readonly kind: "struct";
  readonly name: string;
  /** `header` describes an array, which is not a value. */
  readonly role: "record" | "result" | "optional" | "header" | "union";
  readonly union?: UnionShape;
  readonly fields: readonly Field[];
  /** Declared by `panio_hal.h` or `panio_http.h`. */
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

/** A plain `number`: sized by the values it gets. */
export interface NumberFact {
  readonly kind: "number";
}

/** A plain `number` that can be `undefined`. */
export interface MaybeNumberFact {
  readonly kind: "maybeNumber";
  /** With an `i32`, for places that are not sized by their values. */
  readonly type: StructType;
}

/** An array that can be `undefined`, such as an element of an array of arrays. */
export interface MaybeArrayFact {
  readonly kind: "maybeArray";
  readonly type: StructType;
  readonly array: SequenceFact;
}

export interface ChannelFact {
  readonly kind: "channel";
  readonly element: CType;
}

/** An array or a tuple whose members share one type. */
export interface SequenceFact {
  readonly kind: "sequence";
  readonly element: CType | NumberFact | SequenceFact;
  readonly isReadonly: boolean;
  readonly isTyped?: true;
}

export type HttpValue = "Request" | "Response" | "ChunkWriter" | "SseWriter" | "WsSocket";

export type LiveKind = "stream" | "sse";

/** The body of a response that lasts as long as `write` runs. */
export interface LiveBody {
  readonly kind: LiveKind;
  /** Absent where the source does not show it. */
  readonly write: Node | undefined;
}

export interface UnsupportedFact {
  readonly kind: "unsupported";
  readonly text: string;
  /** Connection-owned values have no standalone C layout. */
  readonly http?: HttpValue;
}

export type TypeFact =
  | CType
  | NumberFact
  | MaybeNumberFact
  | MaybeArrayFact
  | ChannelFact
  | SequenceFact
  | UnsupportedFact;

export interface FunctionFact {
  readonly returns: TypeFact;
  readonly isPromise: boolean;
}

export interface TypeFacts {
  readonly ofNode: ReadonlyMap<Node, TypeFact>;
  /** Keys of the second argument's params object, before C name mangling. */
  readonly routeParams: ReadonlyMap<Node, readonly string[]>;
  readonly stateStrings: ReadonlyMap<string, readonly string[]>;
  /** String literals that a successful `find` or `filter` predicate guarantees. */
  readonly matchedStrings: ReadonlyMap<Node, readonly string[]>;
  /** C names of the fields that an object which is spread can lack. */
  readonly omittable: ReadonlyMap<Node, ReadonlySet<string>>;
  readonly ofFunction: ReadonlyMap<Node, FunctionFact>;
  /** What each `req.json<T>()` expects, or nothing if no JSON can be a `T`. */
  readonly json: ReadonlyMap<Node, JsonSchema | undefined>;
  /** Each `socket.receive()`. */
  readonly receives: ReadonlySet<Node>;
  /** Expressions with a method call on them whose type is a JavaScript array. */
  readonly arrays: ReadonlySet<Node>;
  /** The functions that `program.until` calls have in place. */
  readonly conditions: ReadonlySet<FunctionNode>;
  /** What every `string` of the program is. */
  readonly text: ScalarType;
}

export interface JsonScalar {
  readonly kind: "scalar";
  readonly type: ScalarType;
  /** The only values that the type allows. */
  readonly values?: readonly Tag[];
}

export interface JsonArray {
  readonly kind: "array";
  readonly type: CType;
  readonly element: JsonSchema;
}

export interface JsonField {
  readonly field: Field;
  readonly value: JsonSchema;
}

export interface JsonRecord {
  readonly kind: "record";
  readonly type: StructType;
  readonly fields: readonly JsonField[];
}

/** Objects that a property tells apart; some of them can share one C type. */
export interface JsonUnion {
  readonly kind: "union";
  readonly type: StructType;
  readonly tag: JsonField;
  readonly members: readonly JsonMember[];
}

export interface JsonMember {
  readonly tags: readonly Tag[];
  readonly record: JsonRecord;
}

/** What JSON has to look like for a type of the source. */
export type JsonSchema = JsonScalar | JsonArray | JsonRecord | JsonUnion;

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
  /** Absolute path of the entry module, a key of `modules`. */
  readonly entry: string;
  readonly routeRoot: string;
  /** Canonical module paths, including candidates that may only export helpers. */
  readonly routes: readonly string[];
  readonly http: HttpProjectInput | undefined;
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
  | FunctionDeclaration
  | EnumDeclaration
  | EnumMember;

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

/** An object in `program.state`, which only gives the fields in it a longer name. */
export interface StateGroupRef {
  readonly kind: "stateGroup";
  readonly name: string;
  readonly node: ObjectLiteralExpression;
}

export interface MemberRef {
  readonly kind: "member";
  readonly owner: InstanceRef | GlobalRef | BuiltinRef | MemberRef;
  readonly name: string;
}

export interface RecordRef {
  readonly kind: "record";
  readonly node: ObjectLiteralExpression;
}

/**
 * `[a, b]`, `new Array<T>(length).fill(value)`, `new Uint8Array(length)`, or a call that results in
 * a new array. The typed array around a literal is not a part of it.
 */
export type ArrayNode = ArrayLiteralExpression | CallExpression | NewExpression;

export interface ArrayRef {
  readonly kind: "array";
  readonly node: ArrayNode;
}

/** An array parameter, which stands for a different array in every call. */
export interface ArrayParamRef {
  readonly kind: "arrayParam";
  readonly node: ParameterDeclaration;
}

/**
 * What can stand for one array and later for another: a `let`, a name for what one of these held, a
 * choice, the result of a function, a state field, or an expression that reads an array out of an
 * element or a field. The first module stands for all arrays that elements and fields hold.
 */
export type ArrayPointer =
  | VariableDeclaration
  | BindingElement
  | Expression
  | FunctionNode
  | PropertyAssignment
  | SourceFile;

export interface ArrayPointerRef {
  readonly kind: "arrayPointer";
  readonly node: ArrayPointer;
}

export interface FunctionRef {
  readonly kind: "function";
  readonly node: FunctionNode;
}

export interface EnumRef {
  readonly kind: "enum";
  readonly node: EnumDeclaration;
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
  | StateGroupRef
  | MemberRef
  | RecordRef
  | ArrayRef
  | ArrayParamRef
  | ArrayPointerRef
  | FunctionRef
  | EnumRef;

/** What the `return`s of a function give. */
export type ReturnedArray =
  /** The arrays that the function creates, by the value of each `return`. */
  | { readonly kind: "new"; readonly arrays: ReadonlyMap<Node, ArrayNode> }
  /** The same array every time, which exists without the call. */
  | { readonly kind: "existing"; readonly ref: ArrayRef | ArrayParamRef }
  /** One of several arrays, which only the device knows. */
  | { readonly kind: "pointer" };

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

/** What a program needs the heap for; the analysis starts over until it finds nothing to add. */
export interface HeapPlan {
  /** Size of the region that all these arrays share. */
  readonly bytes: number;
  readonly arrays: Set<ArrayNode>;
  /** State fields that keep a pointer, because something still uses the array that they had before. */
  readonly fields: Set<Node>;
  /** Arrays that a pointer can stand for. */
  readonly shared: Set<ArrayNode>;
}

/** The arrays that each parameter and each pointer can stand for. */
export type ArrayBindings = Map<ArraySource, Set<ArrayNode>>;

/** An array that gets a name, together with the expression that gives it. */
export interface ArrayFlow {
  readonly to: ParameterDeclaration | ArrayPointer;
  readonly from: ArraySource;
  readonly value: Node;
}

/** Arrays whose elements have one type, because a pointer can stand for each of them. */
export interface ElementClass {
  /** Stands for all of them where the values decide the type. */
  readonly node: Node;
  /** The type that the source names. */
  readonly type?: CType;
  /** What the elements are if they are arrays of plain numbers. */
  readonly nested?: SequenceFact;
  /** What TypeScript infers for all of them. */
  readonly guess?: ScalarType;
}

export interface Analysis {
  readonly project: Project;
  readonly reporter: Reporter;
  /** Absent for a build without a heap. */
  readonly heap?: HeapPlan;
  /** Variables being resolved right now; breaks cycles such as `const a = a`. */
  readonly resolving: Set<Node>;
  /** What the functions that were looked at so far return, if that is one kind of array. */
  readonly returned: Map<FunctionNode, ReturnedArray | undefined>;
  /** Arrays whose length can change, and the parameters that stand for them. */
  readonly resized: ReadonlySet<ArraySource>;
  /** Where pointers get their arrays. */
  readonly flows: readonly ArrayFlow[];
  readonly bindings: ArrayBindings;
  /** Names for arrays that the program reads from `program.state`: only those can fire `watch`. */
  readonly observed: ReadonlySet<ArraySource>;
  /** What a program starts with as its state; arrays in it are in state fields, not in a value. */
  readonly initialStates: ReadonlySet<ObjectLiteralExpression>;
  /** Whether handlers get the bytes that a central writes, which are on the heap if there is one. */
  readonly getsPayloads: boolean;
  /** Whether a device results in a list, which is on the heap if there is one. */
  readonly readsLists: boolean;
  /** Typed arrays with elements from the source that nothing changes or passes on. */
  readonly tables: ReadonlySet<ArrayNode>;
}

/* ---- Program model ---- */

export interface StateFieldBase {
  readonly root: string;
  /** The path from `program.state`, e.g. `led.isOn`. */
  readonly name: string;
  readonly cName: string;
  readonly node: Node;
}

export interface StateScalar extends StateFieldBase {
  readonly kind: "scalar";
  readonly type: ScalarType;
  readonly initial: Constant;
}

export interface StateArray extends StateFieldBase {
  readonly kind: "array";
  readonly array: ArrayNode;
}

export type StateField = StateScalar | StateArray;

export interface PersistedField {
  readonly field: StateScalar;
  readonly id: number;
  readonly symbols: ReadonlyMap<string, number>;
}

/** A save waits until the state stays the same for `debounceMs`, but no longer than `limitMs`. */
export interface SaveDelay {
  readonly debounceMs: number;
  readonly limitMs: number;
}

export type PinRole =
  | "output"
  | "input"
  | "pwm"
  | "adc"
  | "neopixel"
  | "uart_tx"
  | "uart_rx"
  | "i2c_sda"
  | "i2c_scl"
  | "spi_sck"
  | "spi_mosi"
  | "spi_miso"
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

/** What a device asks of the timer behind its pin. */
export interface PwmTiming {
  /** Absent when the device changes the frequency while it runs. */
  readonly hz?: number;
  readonly isExact: boolean;
}

export interface PwmUser {
  readonly device: Device;
  readonly pin: PinDefinition;
  readonly node: Node;
  readonly output: PwmPin;
  readonly timing: PwmTiming;
}

export interface OutDevice extends DeviceBase {
  readonly kind: "Out";
  readonly pin: number;
  readonly initial: boolean;
}

export interface InDevice extends DeviceBase {
  readonly kind: "In";
  readonly pin: number;
  readonly pull: PinPull;
}

export interface LedDevice extends DeviceBase {
  readonly kind: "Led";
  readonly pin: number;
  readonly activeLow: boolean;
  readonly pwmHz: number;
}

export type PinPull = "none" | "up" | "down";

export interface ButtonDevice extends DeviceBase {
  readonly kind: "Button";
  readonly pin: number;
  readonly pull: PinPull;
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

/** A chip that the program talks to itself; the buffers hold `bufferBytes` per direction. */
export interface RawI2cDevice extends DeviceBase {
  readonly kind: "I2cDevice";
  readonly i2c: I2cSettings;
  readonly bufferBytes: number;
}

export type PixelFormat = "mono1" | "rgb565";

export interface CanvasInfo {
  readonly width: number;
  readonly height: number;
  readonly format: PixelFormat;
}

export interface Ssd1306Device extends DeviceBase {
  readonly kind: "SSD1306";
  readonly i2c: I2cSettings;
  readonly canvas: CanvasInfo;
}

export interface Bme280Device extends DeviceBase {
  readonly kind: "BME280";
  readonly i2c: I2cSettings;
}

export interface AnalogDevice extends DeviceBase {
  readonly kind: "Analog";
  readonly pin: number;
  readonly samples: number;
}

/** Buffer capacities are in bytes, without the NUL. */
export interface UartDevice extends DeviceBase {
  readonly kind: "Uart";
  readonly bus: BusRef;
  readonly tx: number;
  readonly rx: number;
  readonly baud: number;
  readonly rxBytes: number;
  readonly txBytes: number;
}

export interface ServoDevice extends DeviceBase {
  readonly kind: "Servo";
  readonly pin: number;
  readonly minUs: number;
  readonly maxUs: number;
  readonly rangeDeg: number;
}

export interface MotorDevice extends DeviceBase {
  readonly kind: "Motor";
  /** Absent when `in1` and `in2` carry the duty themselves. */
  readonly pwm?: number;
  readonly in1: number;
  readonly in2: number;
  readonly pwmHz: number;
  readonly inverted: boolean;
}

export interface BuzzerDevice extends DeviceBase {
  readonly kind: "Buzzer";
  readonly pin: number;
  readonly volume: number;
}

export interface EncoderDevice extends DeviceBase {
  readonly kind: "RotaryEncoder";
  readonly pinA: number;
  readonly pinB: number;
  readonly pull: PinPull;
  readonly stepsPerDetent: number;
  readonly reversed: boolean;
}

export interface UltrasonicDevice extends DeviceBase {
  readonly kind: "Ultrasonic";
  readonly trigger: number;
  readonly echo: number;
  readonly maxDistanceCm: number;
}

/** The ranges as register values. */
export interface Mpu6050Device extends DeviceBase {
  readonly kind: "MPU6050";
  readonly i2c: I2cSettings;
  readonly accelSelect: number;
  readonly gyroSelect: number;
}

export interface Ds3231Device extends DeviceBase {
  readonly kind: "DS3231";
  readonly i2c: I2cSettings;
}

export interface Ina219Device extends DeviceBase {
  readonly kind: "INA219";
  readonly i2c: I2cSettings;
  readonly shuntOhms: number;
}

export interface Ina226Device extends DeviceBase {
  readonly kind: "INA226";
  readonly i2c: I2cSettings;
  readonly shuntOhms: number;
}

export interface Ina3221Device extends DeviceBase {
  readonly kind: "INA3221";
  readonly i2c: I2cSettings;
  /** By channel. */
  readonly shuntOhms: readonly number[];
}

export interface Hx711Device extends DeviceBase {
  readonly kind: "HX711";
  readonly dout: number;
  readonly sck: number;
  readonly gainPulses: number;
  readonly scale: number;
  readonly offset: number;
}

export interface Mt6701Device extends DeviceBase {
  readonly kind: "MT6701";
  readonly i2c: I2cSettings;
}

export interface As5600Device extends DeviceBase {
  readonly kind: "AS5600";
  readonly i2c: I2cSettings;
}

export interface Ld2410cDevice extends DeviceBase {
  readonly kind: "LD2410C";
  readonly bus: BusRef;
  readonly tx: number;
  readonly rx: number;
  readonly baud: number;
}

export interface Ads1115Device extends DeviceBase {
  readonly kind: "ADS1115";
  readonly i2c: I2cSettings;
  readonly rangeMv: number;
}

export interface Pca9685Device extends DeviceBase {
  readonly kind: "PCA9685";
  readonly i2c: I2cSettings;
  readonly pwmHz: number;
}

/** A chip on an I2C bus without options of its own. */
export interface PlainChipDevice extends DeviceBase {
  readonly kind:
    | "DS1307"
    | "BM8563"
    | "MMC5603"
    | "MLX90393"
    | "MPU6500"
    | "MPU6886"
    | "MPU9250"
    | "MPU9255"
    | "FT6336U"
    | "ADXL345"
    | "QMC5883L"
    | "ITG3205"
    | "BMP085"
    | "AP33772S"
    | "SW2303";
  readonly i2c: I2cSettings;
}

/** The buffer holds `bufferBytes` besides the address in front of them. */
export interface At24c32Device extends DeviceBase {
  readonly kind: "AT24C32";
  readonly i2c: I2cSettings;
  readonly bufferBytes: number;
}

export interface Fusb302Device extends DeviceBase {
  readonly kind: "FUSB302";
  readonly i2c: I2cSettings;
}

export interface Ip236xDevice extends DeviceBase {
  readonly kind: "IP2368" | "IP2366" | "IP2363" | "IP2369";
  readonly i2c: I2cSettings;
  readonly intPin?: number;
}

/** Pin ids; optional pins are absent when not wired. */
export interface SpiPins {
  readonly sck: number;
  readonly mosi: number;
  readonly miso?: number;
  readonly cs?: number;
}

export interface PanelPins extends SpiPins {
  readonly dc: number;
  readonly rst?: number;
  readonly bl?: number;
}

export interface RawSpiDevice extends DeviceBase {
  readonly kind: "SpiDevice";
  readonly bus: BusRef;
  readonly wiring: SpiPins;
  readonly frequencyHz: number;
  readonly mode: number;
  readonly bufferBytes: number;
}

export interface Gc9a01Device extends DeviceBase {
  readonly kind: "GC9A01";
  readonly bus: BusRef;
  readonly wiring: PanelPins;
  readonly canvas: CanvasInfo;
  readonly frequencyHz: number;
}

export interface St7789Device extends DeviceBase {
  readonly kind: "ST7789";
  readonly bus: BusRef;
  readonly wiring: PanelPins;
  readonly canvas: CanvasInfo;
  readonly frequencyHz: number;
  readonly mode: number;
  readonly xOffset: number;
  readonly yOffset: number;
}

export interface St7735sDevice extends DeviceBase {
  readonly kind: "ST7735S";
  readonly bus: BusRef;
  readonly wiring: PanelPins;
  readonly canvas: CanvasInfo;
  readonly frequencyHz: number;
  readonly xOffset: number;
  readonly yOffset: number;
  readonly bgr: boolean;
}

export interface Ili9341Device extends DeviceBase {
  readonly kind: "ILI9341";
  readonly bus: BusRef;
  readonly wiring: PanelPins;
  readonly canvas: CanvasInfo;
  readonly frequencyHz: number;
}

/** `shift16` is for boards that turn the serial data into 16 parallel lines. */
export type Ili9486BusMode = "shift16" | "spi8";

export interface Ili9486Device extends DeviceBase {
  readonly kind: "ILI9486";
  readonly bus: BusRef;
  readonly wiring: PanelPins;
  readonly canvas: CanvasInfo;
  readonly frequencyHz: number;
  readonly busMode: Ili9486BusMode;
}

export interface Ssd1680Device extends DeviceBase {
  readonly kind: "SSD1680";
  readonly bus: BusRef;
  readonly wiring: PanelPins;
  readonly busyPin: number;
  readonly canvas: CanvasInfo;
  readonly frequencyHz: number;
}

export interface Max7219Device extends DeviceBase {
  readonly kind: "MAX7219";
  readonly bus: BusRef;
  readonly wiring: SpiPins;
  readonly frequencyHz: number;
  readonly cascaded: number;
  readonly intensity: number;
}

export interface Xpt2046Device extends DeviceBase {
  readonly kind: "XPT2046";
  readonly bus: BusRef;
  readonly wiring: SpiPins;
  readonly irq?: number;
  readonly frequencyHz: number;
  readonly pressureThreshold: number;
}

export interface Rc522Device extends DeviceBase {
  readonly kind: "RC522";
  readonly bus: BusRef;
  readonly wiring: SpiPins;
  readonly rst?: number;
  readonly frequencyHz: number;
}

export type BitOrder = "msb" | "lsb";

export interface ShiftOutDevice extends DeviceBase {
  readonly kind: "ShiftOut";
  readonly data: number;
  readonly clock: number;
  readonly latch?: number;
  readonly bitOrder: BitOrder;
}

export interface ShiftInDevice extends DeviceBase {
  readonly kind: "ShiftIn";
  readonly data: number;
  readonly clock: number;
  readonly load: number;
  readonly bitOrder: BitOrder;
}

/** The speed and the acceleration are what a move without options uses. */
export interface StepperDevice extends DeviceBase {
  readonly kind: "Stepper";
  readonly step: number;
  readonly dir: number;
  readonly enable?: number;
  readonly invertDir: boolean;
  readonly invertEnable: boolean;
  readonly stepsPerRev: number;
  readonly maxSpeed: number;
  readonly acceleration: number;
}

export interface CameraPins {
  readonly xclk: number;
  readonly siod: number;
  readonly sioc: number;
  readonly vsync: number;
  readonly href: number;
  readonly pclk: number;
  readonly pwdn?: number;
  readonly reset?: number;
  readonly data: readonly number[];
}

export interface CameraDevice extends DeviceBase {
  readonly kind: "Camera";
  readonly port: CameraPins;
  readonly width: number;
  readonly height: number;
  readonly format: CameraFormat;
  readonly jpegQuality: number;
  readonly xclkHz: number;
  readonly usePsram: boolean;
}

export interface SdSpiDevice extends DeviceBase {
  readonly kind: "SdCard";
  readonly bus: BusRef;
  readonly wiring: Required<SpiPins>;
  readonly frequencyHz: number;
}

/** A card on the SDMMC peripheral, with one data line. */
export interface SdMmcDevice extends DeviceBase {
  readonly kind: "SdCard";
  readonly cmd: number;
  readonly clk: number;
  readonly d0: number;
  readonly frequencyHz: number;
}

export type SdCardDevice = SdSpiDevice | SdMmcDevice;

/** Devices whose driver is a part of the HAL. */
export type HalDevice = StepperDevice | CameraDevice | SdCardDevice;

export interface RawPulseDevice extends DeviceBase {
  readonly kind: "Pulse";
  readonly pin: number;
  readonly tickHz: number;
  readonly carrierHz: number;
  readonly idleLevel: boolean;
}

export interface DShotDevice extends DeviceBase {
  readonly kind: "DShot";
  readonly pin: number;
  readonly rateHz: number;
}

/** Devices whose protocol leaves nothing to choose but the pin. */
export interface PulseLineDevice extends DeviceBase {
  readonly kind: "IrNec" | "DHT11" | "DS18B20";
  readonly pin: number;
}

export interface OokDevice extends DeviceBase {
  readonly kind: "Ook433";
  readonly pin: number;
  readonly shortUs: number;
  readonly longUs: number;
  /** 0 leaves the sync out. */
  readonly syncLowUs: number;
}

export type PulseDevice = RawPulseDevice | DShotDevice | PulseLineDevice | OokDevice;

export interface AudioDevice extends DeviceBase {
  readonly kind: "AudioInput" | "AudioOutput";
  readonly slot: number;
  readonly mode: AudioMode;
  readonly sampleRateHz: number;
  readonly channels: number;
  readonly clk: number;
  /** Absent for a PDM microphone. */
  readonly ws?: number;
  readonly data: number;
}

/** Devices that send or receive a train of pulses or a stream of samples. */
export type SignalDevice = PulseDevice | AudioDevice;

/** Buffer capacities are in UTF-8 bytes. */
export interface WifiDevice extends DeviceBase {
  readonly kind: "Wifi";
  readonly rxBytes: number;
  readonly txBytes: number;
  readonly urlBytes: number;
}

export interface HttpServerDevice extends DeviceBase, HttpServerConfig {
  readonly kind: "HttpServer";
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

/** The radio in its role as the client of another device. */
export interface BleCentralDevice extends DeviceBase {
  readonly kind: "BleCentral";
}

export type RadioDevice = WifiDevice | BleDevice;

export interface UdpSocketDevice extends DeviceBase, UdpConfig {
  readonly kind: "UdpSocket";
}

export type Device =
  | OutDevice
  | InDevice
  | RawI2cDevice
  | RawSpiDevice
  | LedDevice
  | ButtonDevice
  | NeoPixelDevice
  | Ssd1306Device
  | St7789Device
  | Gc9a01Device
  | Bme280Device
  | AnalogDevice
  | UartDevice
  | ServoDevice
  | MotorDevice
  | BuzzerDevice
  | EncoderDevice
  | UltrasonicDevice
  | Mpu6050Device
  | Ds3231Device
  | Ina219Device
  | Ina226Device
  | Ina3221Device
  | Hx711Device
  | Mt6701Device
  | As5600Device
  | Ld2410cDevice
  | Ads1115Device
  | Pca9685Device
  | PlainChipDevice
  | At24c32Device
  | Fusb302Device
  | Ip236xDevice
  | St7735sDevice
  | Ili9341Device
  | Ili9486Device
  | Ssd1680Device
  | Max7219Device
  | Xpt2046Device
  | Rc522Device
  | ShiftOutDevice
  | ShiftInDevice
  | HalDevice
  | SignalDevice
  | RadioDevice
  | BleCentralDevice
  | UdpSocketDevice;

export type DeviceKind = Device["kind"];

export type SpiUser = Extract<Device, { readonly wiring: SpiPins }>;

/** The HTTP server uses the shared Wi-Fi radio and has its own route table. */
export type ProgramDevice = Device | HttpServerDevice;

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

export interface TurnOrigin {
  readonly kind: "turn";
  readonly device: EncoderDevice;
  readonly event: "turn";
}

export type EdgeEvent = "change" | "rise" | "fall";

export interface EdgeOrigin {
  readonly kind: "edge";
  readonly device: InDevice;
  readonly event: EdgeEvent;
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

export type EventOrigin = ButtonOrigin | EdgeOrigin | LinkOrigin | TurnOrigin | WriteOrigin;

export interface RegistrationBase {
  readonly handler: FunctionNode;
  readonly node: CallExpression;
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

/** A `watch` or `when` with a function that decides when the handler runs. */
export interface CheckedRegistration extends RegistrationBase {
  /**
   * The pause between two runs of an async function, which is a task of its own. The executor checks
   * all other functions at the end of a cycle.
   */
  readonly pauseMs?: number;
}

/** A `watch` with a function. */
export interface ValueRegistration extends CheckedRegistration {
  readonly kind: "value";
  readonly read: FunctionNode;
  /** Set if the function only gives this field, and is checked whenever that changes. */
  readonly field?: StateScalar;
  /** How many module-level statements come before it, which its first value depends on. */
  readonly bootedAt: number;
}

export interface WhenRegistration extends CheckedRegistration {
  readonly kind: "when";
  readonly condition: FunctionNode;
}

export interface SpawnRegistration extends RegistrationBase {
  readonly kind: "spawn" | "spawn1";
}

export type Registration =
  | OnRegistration
  | EveryRegistration
  | WatchRegistration
  | ValueRegistration
  | WhenRegistration
  | SpawnRegistration;

/** What conditions read that can change while their executor sleeps. */
export interface ConditionReads {
  /** State fields that core 1 uses too. */
  readonly sharedFields: ReadonlySet<string>;
  /** Pins, which only wake the board if something listens to them. */
  readonly inputs: ReadonlySet<ProgramDevice>;
}

export type RouteMethod = HttpServerMethod | "WS";

export interface HandlerRoute extends ApiRoute {
  readonly handlers: ReadonlyMap<RouteMethod, FunctionNode>;
}

export interface RouteModel {
  readonly routes: readonly HandlerRoute[];
  readonly assets: readonly HttpAsset[];
  readonly hasWebSockets: boolean;
  readonly server: HttpServerDevice | undefined;
}

export interface ProgramModel {
  readonly node: NewExpression;
  readonly state: ReadonlyMap<string, StateField>;
  readonly persist: ReadonlyMap<string, PersistedField>;
  readonly saveDelay: SaveDelay;
  readonly devices: ReadonlyMap<NewExpression, Device>;
  readonly http: RouteModel;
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

/** An array that has a name of its own, or the parameter or pointer that stands for one. */
export type ArraySource = ArrayNode | ParameterDeclaration | ArrayPointer;

export interface CallEdge {
  readonly callee: FunctionNode;
  readonly node: Node;
  /** The array arguments, by the parameter that gets them. */
  readonly arrays: ReadonlyMap<ParameterDeclaration, ArraySource>;
}

/** Everything one function touches directly, without following its calls. */
export interface FunctionUsage {
  readonly calls: readonly CallEdge[];
  readonly state: ReadonlyMap<string, Node>;
  readonly devices: ReadonlyMap<ProgramDevice, Node>;
  readonly channels: readonly ChannelUse[];
  readonly arrays: ReadonlyMap<ArraySource, ArrayUse>;
  /** Strings that the function gets memory for. */
  readonly texts: readonly Node[];
}

export interface OwnershipModel {
  /** State fields touched by core 1. */
  readonly sharedState: ReadonlySet<string>;
  readonly core1Devices: ReadonlySet<ProgramDevice>;
  /** Arrays that a function or a watcher gets as an argument. */
  readonly passedArrays: ReadonlySet<ArrayNode>;
}

/* ---- Length analysis ---- */

/** An array by its index, or the parameter of a helper that stands for one. */
export type ArrayTerm = number | { readonly param: number };

export type LengthOperator = "<" | "<=" | ">" | ">=" | "===" | "!==";

/** Makes `to` as long as all of `from` together, plus `add`; at least 0 and at most `atMost`. */
export interface ResizeStep {
  readonly kind: "resize";
  readonly to: ArrayTerm;
  readonly from: readonly ArrayTerm[];
  readonly add: number;
  readonly atMost?: number;
  readonly node?: Node;
}

/** An `await`, where other handlers can run. */
export interface PauseStep {
  readonly kind: "pause";
}

export interface ExitStep {
  readonly kind: "return" | "break" | "continue";
  readonly label?: string;
}

export interface BranchStep {
  readonly kind: "branch";
  readonly test: LengthTest;
  readonly yes: LengthSteps;
  readonly no: LengthSteps;
}

/** What `break` leaves besides a loop: a `switch` or a labeled statement. */
export interface BlockStep {
  readonly kind: "block";
  readonly body: LengthSteps;
  readonly isSwitch?: true;
  readonly labels?: readonly string[];
}

/** A loop that runs exactly `rounds` times unless something leaves it. */
export interface CountStep {
  readonly kind: "count";
  readonly rounds: number;
  readonly body: LengthSteps;
  readonly labels?: readonly string[];
}

/** A loop over an array, which can stop early if it is a callback. */
export interface EachStep {
  readonly kind: "each";
  readonly over: ArrayTerm | undefined;
  readonly body: LengthSteps;
  readonly isCallback: boolean;
  readonly node?: Node;
  readonly labels?: readonly string[];
}

export interface WhileStep {
  readonly kind: "while";
  readonly test: LengthTest;
  readonly body: LengthSteps;
  /** Runs after every round, also after `continue`. */
  readonly next: LengthSteps;
  /** `do ... while` */
  readonly startsWithBody: boolean;
  readonly labels?: readonly string[];
}

export interface CallStep {
  readonly kind: "call";
  readonly helper: number;
  /** By parameter; `undefined` for those that are no arrays. */
  readonly args: readonly (ArrayTerm | undefined)[];
  readonly node?: Node;
}

/** One thing that a program does to the lengths of its arrays. */
export type LengthStep =
  | ResizeStep
  | PauseStep
  | ExitStep
  | BranchStep
  | BlockStep
  | CountStep
  | EachStep
  | WhileStep
  | CallStep;

export type LengthSteps = readonly LengthStep[];

/** What a condition says about the lengths. */
export type LengthTest =
  | {
      readonly kind: "length";
      readonly array: ArrayTerm;
      readonly operator: LengthOperator;
      readonly limit: number;
    }
  | { readonly kind: "known"; readonly value: boolean }
  | { readonly kind: "unknown" }
  | { readonly kind: "not"; readonly test: LengthTest }
  | { readonly kind: "and" | "or"; readonly left: LengthTest; readonly right: LengthTest }
  | { readonly kind: "after"; readonly steps: LengthSteps; readonly test: LengthTest };

export interface LengthHandler {
  /** Whether it can run again after it ended, unlike a task. */
  readonly isRepeated: boolean;
  readonly body: LengthSteps;
}

export interface LengthProgram {
  /** How long each array is when the program starts. */
  readonly initial: readonly number[];
  /** Arrays that every run of a function creates for itself. */
  readonly locals: ReadonlySet<number>;
  readonly helpers: readonly LengthSteps[];
  /** The module body, which runs once before all handlers. */
  readonly boot: LengthSteps;
  readonly handlers: readonly LengthHandler[];
}

/** Where an array gets more elements than can be proven to fit. */
export interface LengthProblem {
  readonly step: ResizeStep;
  /** The arrays whose elements the step adds. */
  readonly from: readonly (number | undefined)[];
  /** Whether the limit is known but too large. */
  readonly isTooLong: boolean;
}

export interface LengthResult {
  /** The most elements of each array at any time; `Infinity` without a proven limit. */
  readonly limits: readonly number[];
  /** By array, for those without a limit. */
  readonly problems: ReadonlyMap<number, LengthProblem>;
  /** The limits only hold for programs without any. */
  readonly conflicts: readonly LengthConflict[];
}

/** A length that changes during a loop over the array. */
export interface LengthConflict {
  readonly node: Node | undefined;
  readonly over: number;
  /** Whether another handler changes it while the loop waits. */
  readonly isOther: boolean;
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
  /** Elements that it is created with. */
  readonly length: number;
  /** Elements that fit. */
  readonly capacity: number;
  /** Whether its length can change, so that only the header knows it. */
  readonly isGrowable: boolean;
  readonly storage: ArrayStorage;
  /** Set for arrays that are complete before the program starts. */
  readonly initializer?: string;
  /** C code of the header, for arrays that grow or are passed to functions. */
  readonly header?: string;
  /** C code of the slot of the first element, for arrays that go around the end of their slots. */
  readonly head?: string;
  /** C name of the union that it is a member of, together with arrays of other functions. */
  readonly pool?: string;
  /** Dirty bit of a watched state field. */
  readonly watchBit?: number;
}

/** An array that a parameter or a variable points to. */
export interface ArrayParam {
  readonly storage: "param";
  /** In the source, for messages. */
  readonly name: string;
  /** Pointer to the header. */
  readonly code: string;
  readonly element: CType;
  readonly isReadonly: boolean;
  /** Whether it can be on the heap, where an array grows as long as there is room. */
  readonly isHeap: boolean;
  /** Whether it can be the value of a state field. */
  readonly isObserved: boolean;
  /** Set where an expression puts a new array each time it runs. */
  readonly isSlot?: true;
}

/** An array as one function reaches it. */
export type ArrayView = ArrayInstance | ArrayParam;

/** The size of a place without one in the source; it follows from the values. */
export interface Inference {
  /** What TypeScript infers, which is kept as long as it holds every value. */
  readonly declared?: ScalarType;
  /** What the current pass assumes. */
  type: ScalarType;
  readonly log: ValueLog;
}

/** What is stored through a parameter ends up in the argument. */
export interface ValueFlow {
  readonly from: ValueLog;
  readonly to: ValueLog;
}

/** Results by the node they are for, and the specialization of its function. */
export type PerUnit<T> = Map<Node, Map<string, T>>;

export interface FunctionUnit {
  readonly node: FunctionNode;
  /** Types that tell apart the copies of one function; empty if there is only one. */
  readonly key: string;
  readonly cName: string;
  /** Compiled to a poll function with a static frame instead of a plain C function. */
  readonly suspends: boolean;
  /** Set for functions that get a `Request` or return a `Response`. */
  readonly connection?: Field;
  /** By parameter; those that the connection stands for are `void`. */
  readonly params: readonly Field[];
  readonly arrayParams: ReadonlyMap<Node, ArrayParam>;
  /** Where a function that returns a new array puts it; the caller has the room for it. */
  readonly out?: OutParam;
  /** What holds the result of a function that chooses between arrays; its caller owns the reference. */
  readonly result?: ArrayParam;
  readonly returns: CType;
}

export interface OutParam {
  readonly field: Field;
  readonly array: ArrayParam;
}

export interface LoweredFunction {
  readonly unit: FunctionUnit;
  readonly body: readonly string[];
  readonly frame?: StructType;
}

export interface ChannelInstance {
  readonly name: string;
  readonly cName: string;
  readonly element: CType;
  readonly capacity: number;
}

export interface Codegen {
  readonly analysis: Analysis;
  readonly model: ProgramModel;
  readonly ownership: OwnershipModel;
  /** Elements that fit in each array whose length can change. */
  readonly capacities: ReadonlyMap<ArrayNode, number>;
  /** Arrays that go around the end of their slots instead of moving their elements. */
  readonly rings: ReadonlySet<ArrayNode>;
  /** The unions that arrays share, by the C name of each array. */
  readonly pools: ReadonlyMap<string, string>;
  /** Fields that need compare-and-set writes, with their dirty bit. */
  readonly watched: ReadonlyMap<string, number>;
  readonly conditions: ConditionReads;
  /** The room for the longest name of a symbol. */
  readonly symbolBytes: number;
  readonly units: PerUnit<FunctionUnit>;
  readonly functions: Map<FunctionUnit, LoweredFunction>;
  readonly channels: Map<NewExpression, ChannelInstance>;
  readonly arrays: PerUnit<ArrayInstance>;
  /** By the arrays and pointers that belong to them. */
  readonly elements: ReadonlyMap<ArraySource, ElementClass>;
  /** Plain numbers stored in arrays whose aliases require a fixed element size. */
  readonly checkedElements: Map<ArraySource, ScalarType>;
  /** Pointers that live as long as the program, by the array or the name that they are for. */
  readonly pointers: Map<Node, ArrayParam>;
  /** Types that go through the helpers for the heap; each one comes after those that it holds. */
  readonly counted: Map<string, CountedType>;
  /** Shared by all passes. */
  readonly inferences: PerUnit<Inference>;
  readonly flows: ValueFlow[];
  /** Places that can hold the same array and need the same element size. */
  readonly matches: ValueFlow[];
  /** C names of the texts that static arrays point to, by literal text. */
  readonly texts: Map<string, string>;
  /** Element types that are read from flash, by the name of the function that does it. */
  readonly flashReads: Map<string, CType>;
  /** Element types that are read through a header, by the name of the function that does it. */
  readonly headerReads: Map<string, CType>;
  /** String literals used as values, by literal text. */
  readonly symbols: Map<string, string>;
  /** Functions that write or read JSON, by what they are for; each one comes after those it calls. */
  readonly json: Map<string, JsonFunction>;
  /** C names of watched functions, whose first values module-level code needs before their handlers. */
  readonly watchedValues: Map<ValueRegistration, string>;
  /** Driver functions referenced by generated code. */
  readonly snippets: Set<string>;
  readonly labels: Map<string, SymbolLabel>;
  readonly cNames: Set<string>;
}

export interface JsonFunction {
  readonly name: string;
  readonly signature: string;
  readonly body: readonly string[];
}

/** How a function is called. */
export interface FunctionRole {
  /** C name for a function without one. */
  readonly name?: string;
  /** Types of the arguments, where they decide those of the parameters. */
  readonly args: readonly (CType | undefined)[];
  /** Element type of the array that gets the result. */
  readonly out?: CType;
}

export interface Local {
  readonly code: string;
  readonly type: CType;
}

/** What an inlined callback does with the value it returns. */
export type CallbackResult =
  | { readonly kind: "none" }
  /** Nothing needs the value, but it can be a promise that the function around it waits for. */
  | { readonly kind: "awaited" }
  /** Whether the value is true. */
  | { readonly kind: "test"; readonly code: string }
  | { readonly kind: "value"; readonly code: string; readonly type: CType };

/** Where `return` goes inside an inlined callback. */
export interface CallbackTarget {
  readonly result: CallbackResult;
  readonly label: string;
  /** How many regions are around the callback. */
  readonly depth: number;
}

/** Code that ends together with the references that its variables hold. */
export interface Region {
  readonly kind: "block" | "statement";
  readonly node: Node;
  /** Its variables, by the name or the expression that they are for. */
  readonly slots: Map<Node, ArrayParam>;
  /** The statements that give the references back; they do nothing without one. */
  readonly drops: string[];
}

export interface BreakTarget {
  readonly kind: "loop" | "switch" | "block";
  /** How many regions are around what this target leaves. */
  readonly depth: number;
  /** Labels attached directly to this statement. */
  readonly labels: readonly string[];
  /** Where `goto` jumps to leave this target; emitted only when used. */
  readonly end?: string;
  /** Where `continue` goes when a plain `continue;` cannot reach it. */
  readonly next?: string;
  /** Set when the loop has code to run before its next test, even on unlabeled `continue;`. */
  readonly needsNext?: true;
  usedEnd?: boolean;
  usedNext?: boolean;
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
  /** Statements for frame fields that have to be empty when the function starts. */
  readonly resets: string[];
  /** Child frames of awaited calls, by union member name. */
  readonly awaited: Map<string, CType>;
  /** One entry per suspension point, so its size is the last `switch` state. */
  readonly suspensions: Node[];
  /** What `break` leaves, innermost last. */
  readonly breakTargets: BreakTarget[];
  /** Inlined callbacks around the current statement, innermost last. */
  readonly callbacks: CallbackTarget[];
  /** The code around the current statement, innermost last. */
  readonly regions: Region[];
  /** The arrays that expressions stood for when their code ran. */
  readonly views: Map<Node, ArrayView>;
  /** The elements that an array needs for its place, where its own code tells nothing: `[]`. */
  readonly expected: Map<Node, CType>;
}

export interface OperandPair {
  readonly left: Expr;
  readonly right: Expr;
}

/** A result with the lines that must run before it is used. */
export interface Captured<T> {
  readonly setup: readonly string[];
  readonly value: T;
}

/** One formatted piece of a string: a `panio_text_*` helper and what it appends. */
export interface TextValue {
  readonly kind: "value";
  readonly helper: string;
  readonly args: string;
  /** Lines that have to run before `args`. */
  readonly setup?: readonly string[];
  readonly isConstant?: true;
  /** The most that it appends, if that is known; `"symbol"` for the name of any symbol. */
  readonly bytes?: number | "symbol";
}

/** The elements of an array, as `join` lists them. */
export interface TextList {
  readonly kind: "list";
  readonly setup?: readonly string[];
  readonly index: string;
  readonly count: string;
  readonly separator: TextValue | undefined;
  readonly element: TextValue;
  readonly isConstant?: never;
}

/** Either of two formatted values, chosen at runtime. */
export interface TextChoice {
  readonly kind: "choice";
  readonly setup?: readonly string[];
  readonly condition: string;
  readonly whenTrue: readonly TextPart[];
  readonly whenFalse: readonly TextPart[];
  readonly isConstant?: never;
}

export type TextPart = TextValue | TextList | TextChoice;

/** Static memory that keeps a text while an operation runs. */
export interface TextTarget {
  readonly chars: string;
  /** C expression, including the NUL. */
  readonly capacity: string;
  /** Flag that is set when the text does not fit. */
  readonly overflow: string;
  /** Gets the number of bytes. */
  readonly length?: string;
}

/** Calls that consume a string, given the C expression of its characters. */
export interface TextSink {
  readonly flash: (chars: string) => string;
  readonly ram: (chars: string) => string;
}

/* ---- Device drivers ---- */

export interface ParamSpec {
  readonly name: string;
  readonly type: ScalarType | StructType;
  /** C expression used when the argument is omitted. */
  readonly fallback?: string;
  /** Member of the device that holds a copy of the text while the operation runs. */
  readonly buffer?: string;
  /** Whether the argument is an object with options, one of which has this name. */
  readonly isOption?: true;
  /** The name of the option if the C code has another one for it. */
  readonly key?: string;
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
  readonly driver?: ProgramDevice["kind"] | "runtime";
  readonly code: string;
}

export interface StaticObject {
  readonly name: string;
  readonly category: MemoryCategory;
  readonly type: CType;
  /** Designated initializer; zero-initialized when absent. */
  readonly initializer?: string;
  readonly isInFlash?: true;
  /** Set for memory that holds values of any type. */
  readonly isAligned?: true;
  readonly label: string;
}

/** A registration together with the function that handles it. */
export interface Handler {
  readonly registration: Registration;
  /** Stem of the C names that belong to this registration. */
  readonly name: string;
  readonly unit: FunctionUnit;
  /** Decides when the handler of a `when` or of a watched function runs. */
  readonly condition?: FunctionUnit;
  /** Gets the array that the function returns, which nothing looks at. */
  readonly out?: ArrayView;
}

/** One HTTP method of a route. */
export interface RouteHandler {
  readonly route: HandlerRoute;
  readonly method: RouteMethod;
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
  readonly labels: SymbolLabels;
  readonly outline: ProgramOutline;
  /** Every static object that ends up in the firmware. */
  readonly statics: readonly StaticObject[];
  readonly arrays: readonly ArrayInstance[];
  readonly frames: FrameBuffers | undefined;
}

/** Memory that the driver of a camera takes from the system. */
export interface FrameBuffers {
  readonly name: string;
  readonly bytes: number;
  readonly isInPsram: boolean;
}

/** Capacities of the fixed tables in `panio_rt_t`, for one core. */
export interface ExecutorSizing {
  readonly tasks: number;
  readonly watchers: number;
  readonly events: number;
  readonly timers: number;
}
