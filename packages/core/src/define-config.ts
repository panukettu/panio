import type { BoardId } from "#boards";

export interface SerialConfig {
  /** Default: `115_200`. */
  readonly baud?: number;
}

export interface MemoryConfig {
  /** Bytes of SRAM for arrays whose length or lifetime is only known at run time. */
  readonly heap?: number;
}

/** Where the web server finds its routes. */
export interface ApiConfig {
  /** Directory of the route modules, under `src/`. Default: `"src/api"`. */
  readonly path?: string;
  /** URL path that the routes start with, or `""`. Default: `"/api"`. */
  readonly prefix?: string;
}

export type ResolvedApiConfig = Required<ApiConfig>;

export interface PanioConfig {
  readonly board: BoardId;
  /** Entry module under `src/`. Default: `"src/main.ts"`. */
  readonly entry?: string;
  readonly serial?: SerialConfig;
  /** Without a `heap`, every array has to have a size at compile time. */
  readonly memory?: MemoryConfig;
  readonly api?: ApiConfig;
  /**
   * Directory of the pages for the browser, under `src/`, which Bun bundles. The files in its
   * `public` folder are served as they are. Default: `"src/web"`.
   */
  readonly web?: string;
  /** Other boards the project is built for. */
  readonly targets?: readonly BoardId[];
}

export interface ResolvedPanioConfig {
  readonly board: BoardId;
  readonly entry: string;
  readonly serial: Required<SerialConfig>;
  readonly memory?: MemoryConfig;
  readonly api: ResolvedApiConfig;
  readonly web: string;
  /** Every configured board, `board` first. */
  readonly targets: readonly BoardId[];
}

export function defineConfig(config: PanioConfig): PanioConfig {
  return config;
}
