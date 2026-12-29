import type {
  BoardId,
  BuildEvent,
  CoreError,
  CoreErrorCode,
  EventSink,
  FlashOptions,
  FlasherClientOptions,
  MonitorOptions,
  PackageInstaller,
  PanioEvent,
  SearchPaths,
  TemplateId,
} from "@0xp/panio";

/* ---- Runtime ---- */

export type TextWriter = (text: string) => void;

export interface PromptChoice<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly hint?: string;
}

export interface PromptUi {
  readonly text: (question: string, fallback: string) => Promise<string | undefined>;
  readonly select: <T extends string>(
    question: string,
    choices: readonly PromptChoice<T>[],
  ) => Promise<T | undefined>;
  readonly multiSelect: <T extends string>(
    question: string,
    choices: readonly PromptChoice<T>[],
    initial?: readonly T[],
  ) => Promise<readonly T[] | undefined>;
}

export interface CliServices {
  /** Ends `monitor` and `dev`; other commands are abandoned. */
  readonly signal?: AbortSignal;
  readonly flasherOptions?: FlasherClientOptions;
  readonly search?: SearchPaths;
  readonly prompt?: PromptUi;
  readonly installPackages?: PackageInstaller | false;
}

/** Default: the current process. */
export interface CliRuntime extends CliServices {
  readonly stdout?: TextWriter;
  readonly stderr?: TextWriter;
  readonly cwd?: string;
}

/* ---- Command line ---- */

export type CommandName =
  | "init"
  | "boards"
  | "ports"
  | "check"
  | "build"
  | "size"
  | "flash"
  | "monitor"
  | "dev"
  | "doctor";

export type FlagName =
  | "board"
  | "template"
  | "port"
  | "baud"
  | "dir"
  | "force"
  | "install"
  | "json"
  | "help"
  | "version";

export interface FlagHelp {
  /** As typed, with its placeholder. */
  readonly usage: string;
  readonly summary: string;
}

export interface CommandSpec {
  readonly summary: string;
  /** Placeholder of the optional positional. */
  readonly argument?: string;
  readonly flags: readonly FlagName[];
}

export interface CommandFlags {
  readonly dir?: string;
  readonly name?: string;
  readonly board?: BoardId;
  readonly boards?: readonly BoardId[];
  readonly template?: TemplateId;
  readonly port?: string;
  readonly baud?: number;
  readonly forceBuild: boolean;
  readonly install: boolean;
}

export interface VersionRequest {
  readonly kind: "version";
}

export interface HelpRequest {
  readonly kind: "help";
  readonly command?: CommandName;
}

export interface CommandRequest {
  readonly kind: "command";
  readonly command: CommandName;
  readonly flags: CommandFlags;
}

export type CliRequest = VersionRequest | HelpRequest | CommandRequest;

/* ---- Commands ---- */

/** Accepted by every operation of `@0xp/panio`. */
export interface CommandOptions extends FlashOptions, MonitorOptions {
  readonly install: boolean;
}

export interface ExitCodes {
  readonly ok: number;
  readonly failure: number;
  readonly interrupted: number;
}

export interface CommandContext {
  readonly cwd: string;
  readonly json: boolean;
  readonly flags: CommandFlags;
  readonly runtime: CliRuntime;
  readonly options: CommandOptions;
  readonly output: Output;
  readonly onEvent: EventSink;
  readonly createSink: (projectRoot: string) => EventSink;
}

export type CommandHandler = (context: CommandContext) => Promise<number>;

export interface Outcome {
  readonly ok: boolean;
}

/* ---- Output ---- */

export type Lines = readonly string[];

export interface CliError extends Omit<CoreError, "code"> {
  readonly code: CoreErrorCode | "INVALID_ARGS";
}

export interface Output {
  /** Prints `records` with `--json`, the text otherwise. */
  readonly print: (records: readonly object[], text: () => Lines) => void;
  readonly fail: (error: CliError) => void;
}

/** What event texts depend on besides the event. */
export interface EventView {
  readonly cwd: string;
  readonly projectRoot: string;
  /** Has no lines for steps too small to be worth one. */
  readonly progress: (stage: string, percent: number) => Lines;
}

/** Errors go through `Output.fail`. */
export type ReportEvent = Exclude<PanioEvent, { readonly type: "error" }>;
export type ReportEventMap = { readonly [E in ReportEvent as E["type"]]: E };
export type BuildEventMap = { readonly [E in BuildEvent as E["type"]]: E };

export type EventFormatters<M> = {
  readonly [T in keyof M]: (event: M[T], view: EventView) => Lines;
};

/** Ties the type of an event to its `type`, which a plain union does not. */
export type EventOf<M, T extends keyof M> = {
  readonly [K in T]: M[K] & { readonly type: K };
}[T];
