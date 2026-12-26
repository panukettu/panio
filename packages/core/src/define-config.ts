import type { BoardId } from "#boards";

export interface SerialConfig {
  /** Default: `115_200`. */
  readonly baud?: number;
}

export interface MemoryConfig {
  /** Bytes of SRAM for arrays whose length or lifetime is only known at run time. */
  readonly heap?: number;
}

export interface PanioConfig {
  readonly board: BoardId;
  /** Entry module under `src/`. Default: `"src/main.ts"`. */
  readonly entry?: string;
  readonly serial?: SerialConfig;
  /** Without a `heap`, every array has to have a size at compile time. */
  readonly memory?: MemoryConfig;
  /** Other boards the project is built for. */
  readonly targets?: readonly BoardId[];
}

export interface ResolvedPanioConfig {
  readonly board: BoardId;
  readonly entry: string;
  readonly serial: Required<SerialConfig>;
  readonly memory?: MemoryConfig;
  /** Every configured board, `board` first. */
  readonly targets: readonly BoardId[];
}

export function defineConfig(config: PanioConfig): PanioConfig {
  return config;
}
