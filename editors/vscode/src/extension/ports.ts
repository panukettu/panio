import { boardFlags, projectArguments } from "./arguments.ts";
import { failureOf } from "./operations.ts";
import type { DetectedPort, DoctorReport, ErrorEvent, PanioEvent, Services } from "./types.ts";

function toPorts(
  events: readonly PanioEvent[],
  failure: ErrorEvent | undefined,
): readonly DetectedPort[] {
  if (failure !== undefined) {
    throw new Error(failure.message);
  }
  return events.flatMap((event) => (event.type === "ports" ? event.ports : []));
}

async function flasherPath({ cli, projects }: Services, root: string): Promise<string> {
  let report: DoctorReport | undefined;
  await cli.run(root, projectArguments("doctor", root, projects.target(root)), (event) => {
    if (event.type === "doctor_report") {
      ({ report } = event);
    }
  });
  if (report?.flasherPath === undefined) {
    throw new Error("panio-flasher is missing, so ports cannot be listed");
  }
  return report.flasherPath;
}

async function portsFromFlasher(
  services: Services,
  root: string,
): Promise<readonly DetectedPort[]> {
  const events: PanioEvent[] = [];
  const request = { cmd: "detect", board: services.projects.board(root) ?? null };
  const command = await flasherPath(services, root);
  const exit = await services.cli.flasher(command, request, (event) => {
    events.push(event);
  });
  return toPorts(events, failureOf(exit, events));
}

/** The connected ports that the board of the project could be on. */
export async function listPorts(
  services: Services,
  root: string,
): Promise<readonly DetectedPort[]> {
  const events: PanioEvent[] = [];
  const args = ["ports", ...boardFlags({ board: services.projects.board(root) })];
  const exit = await services.cli.run(root, args, (event) => {
    events.push(event);
  });
  const failure = failureOf(exit, events);
  /* Older versions of `panio` do not have the command. */
  return failure?.code === "INVALID_ARGS"
    ? portsFromFlasher(services, root)
    : toPorts(events, failure);
}
