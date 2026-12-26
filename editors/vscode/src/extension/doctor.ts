import * as vscode from "vscode";

import { projectArguments } from "./arguments.ts";
import { runOperation } from "./operations.ts";
import { pickBoard } from "./pickers.ts";
import type { DoctorReport, Operation, Services, Target } from "./types.ts";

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
async function inspect(services: Services, operation: Operation): Promise<readonly string[]> {
  const { events, failure } = await runOperation(services, operation);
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

/** Outside of a project, `panio doctor --install` has to be told the board. */
async function installTarget(
  services: Services,
  root: string,
): Promise<Pick<Target, "board"> | undefined> {
  const { projects } = services;
  if (projects.roots.includes(root)) {
    return projects.target(root);
  }
  const board = await pickBoard(services, root);
  return board && { board };
}

async function install(services: Services, root: string): Promise<void> {
  const target = await installTarget(services, root);
  if (target !== undefined) {
    const args = [...projectArguments("doctor", root, target), "--install"];
    await inspect(services, { title: "Installing toolchains", root, args });
  }
}

export async function runDoctor(services: Services, root: string): Promise<void> {
  const args = projectArguments("doctor", root, services.projects.target(root));
  const missing = await inspect(services, { title: "Checking toolchains", root, args });
  if (missing.length === 0) {
    return;
  }
  const message = `Missing: ${missing.join(", ")}`;
  if ((await vscode.window.showWarningMessage(message, INSTALL)) === INSTALL) {
    await install(services, root);
  }
}
