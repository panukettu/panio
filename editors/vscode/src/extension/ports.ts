import { boardFlags, projectArguments } from "./arguments.ts";
import type { DetectedPort, DoctorReport, PanioEvent, Services } from "./types.ts";

/** Undefined for versions of `panio` without the command. */
async function portsFromCli(
  { cli, projects }: Services,
  root: string,
): Promise<readonly DetectedPort[] | undefined> {
  let ports: readonly DetectedPort[] | undefined;
  const args = ["ports", ...boardFlags({ board: projects.board(root) })];
  await cli.run(root, args, (event) => {
    if (event.type === "ports") {
      ({ ports } = event);
    }
  });
  return ports;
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

/** The connected ports that the board of the project could be on. */
export async function listPorts(
  services: Services,
  root: string,
): Promise<readonly DetectedPort[]> {
  const known = await portsFromCli(services, root);
  if (known !== undefined) {
    return known;
  }
  const events: PanioEvent[] = [];
  const request = { cmd: "detect", board: services.projects.board(root) ?? null };
  await services.cli.flasher(await flasherPath(services, root), request, (event) => {
    events.push(event);
  });
  return events.flatMap((event) => (event.type === "ports" ? event.ports : []));
}
