/** As typed in a task or selected by the user; `panio` validates them. */
interface TargetFlags {
  readonly board?: string | undefined;
  readonly port?: string | undefined;
}

export function boardFlags({ board }: TargetFlags): readonly string[] {
  return board === undefined ? [] : ["--board", board];
}

export function portFlags({ port }: TargetFlags): readonly string[] {
  return port === undefined ? [] : ["--port", port];
}

/** `--dir` also works when a package script changes the working directory. */
export function projectArguments(
  command: string,
  root: string,
  target: TargetFlags,
): readonly string[] {
  return [command, "--dir", root, ...boardFlags(target)];
}
