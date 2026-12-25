import type { BoardId } from "@panio/boards";

export interface SerialConfig {
  /** Default: `115_200`. */
  readonly baud?: number;
}

export interface PanioConfig {
  readonly board: BoardId;
  /** Entry module under `src/`. Default: `"src/main.ts"`. */
  readonly entry?: string;
  readonly serial?: SerialConfig;
  /** Other boards the project is built for. */
  readonly targets?: readonly BoardId[];
}

export interface ResolvedPanioConfig {
  readonly board: BoardId;
  readonly entry: string;
  readonly serial: Required<SerialConfig>;
  /** Every configured board, `board` first. */
  readonly targets: readonly BoardId[];
}

export function defineConfig(config: PanioConfig): PanioConfig {
  return config;
}
