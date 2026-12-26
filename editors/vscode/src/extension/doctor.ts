import * as vscode from "vscode";

import { projectArguments } from "./arguments.ts";
import { runOperation } from "./operations.ts";
import type { DoctorReport, Services } from "./types.ts";

const INSTALL = "Install Missing";

function printReport(output: vscode.OutputChannel, report: DoctorReport): void {
  const { packages, boards, flasherPath } = report;
  const lines = [
    ...packages.map(({ id, version, location }) => `${id} ${version}: ${location ?? "missing"}`),
    ...boards.map(({ board, missing }) =>
      missing.length === 0 ? `${board}: ready` : `${board}: needs ${missing.join(", ")}`,
    ),
    `panio-flasher: ${flasherPath ?? "missing"}`,
  ];
  output.appendLine(lines.join("\n"));
  output.show(true);
}

/** Returns the ids of the packages that are missing afterwards. */
async function inspect(
  services: Services,
  root: string,
  title: string,
  flags: readonly string[],
): Promise<readonly string[]> {
  const target = services.projects.target(root);
  const args = [...projectArguments("doctor", root, target), ...flags];
  const { events, failure } = await runOperation(services, { title, root, args });
  if (failure !== undefined) {
    throw new Error(failure.message);
  }
  const reports = events.flatMap((event) => (event.type === "doctor_report" ? event.report : []));
  for (const report of reports) {
    printReport(services.output, report);
  }
  return reports.flatMap(({ packages }) =>
    packages.filter(({ location }) => location === undefined).map(({ id }) => id),
  );
}

export async function runDoctor(services: Services, root: string): Promise<void> {
  const missing = await inspect(services, root, "Checking toolchains", []);
  if (missing.length === 0) {
    return;
  }
  const message = `Missing: ${missing.join(", ")}`;
  if ((await vscode.window.showWarningMessage(message, INSTALL)) === INSTALL) {
    await inspect(services, root, "Installing toolchains", ["--install"]);
  }
}
