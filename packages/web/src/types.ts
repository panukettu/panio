export interface WebOptions {
  readonly projectRoot: string;
  /** The folder of the pages, relative to the project, such as `src/web`. */
  readonly directory: string;
  /** Sources that are not saved yet, by their path relative to the project. */
  readonly virtualFiles?: Readonly<Record<string, string>>;
}

/** What Bun makes of a page and of everything that it uses. */
export interface WebFile {
  /** Relative to the root of the server, without a slash at the start: `index.html`. */
  readonly name: string;
  readonly contentType: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

export interface WebProblem {
  /** Relative to the project. */
  readonly file: string;
  /** From 1, also where Bun does not know the place. */
  readonly line: number;
  readonly col: number;
  readonly message: string;
}

export interface WebBundle {
  readonly files: readonly WebFile[];
  /** There are no `files` if there are any. */
  readonly problems: readonly WebProblem[];
}
