import type {
  BoardId,
  BuildEvent,
  CoreError,
  CoreErrorCode,
  EventSink,
  FlashOptions,
  FlasherClientOptions,
  MonitorOptions,
  PanioEvent,
  SearchPaths,
} from "@0xp/panio";

/* ---- Runtime ---- */

export type TextWriter = (text: string) => void;

export interface CliServices {
  /** Ends `monitor` and `dev`; other commands are abandoned. */
  readonly signal?: AbortSignal;
  readonly flasherOptions?: FlasherClientOptions;
  readonly search?: SearchPaths;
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
  | "flash"
  | "monitor"
  | "dev"
  | "doctor";

export type FlagName =
  | "board"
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
  /** Placeholder of the optional positional, which is always a board id. */
  readonly argument?: string;
  readonly flags: readonly FlagName[];
}

export interface CommandFlags {
  readonly dir: string;
  readonly board?: BoardId;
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

export interface CommandContext {
  readonly options: CommandOptions;
  readonly output: Output;
  readonly onEvent: EventSink;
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
