/** As typed in a task or selected by the user; `panio` validates them. */
interface TargetFlags {
  readonly board?: string | undefined;
  readonly port?: string | undefined;
  readonly portKind?: string | undefined;
}

const PORT_COMMANDS: ReadonlySet<string> = new Set(["flash", "monitor", "dev"]);
const UF2_VOLUME = "uf2_volume";

export function boardFlags({ board }: TargetFlags): readonly string[] {
  return board === undefined ? [] : ["--board", board];
}

/** A UF2 volume can be flashed, but it has no serial log. */
function portFlags(command: string, { port, portKind }: TargetFlags): readonly string[] {
  const isSerialOnly = command === "monitor";
  const isUsable = PORT_COMMANDS.has(command) && !(isSerialOnly && portKind === UF2_VOLUME);
  return port === undefined || !isUsable ? [] : ["--port", port];
}

/** `--dir` also works when a package script changes the working directory. */
export function projectArguments(
  command: string,
  root: string,
  target: TargetFlags,
): readonly string[] {
  return [command, "--dir", root, ...boardFlags(target), ...portFlags(command, target)];
}
