import type { BoardId } from "@panio/boards";
import {
  type BuildEvent,
  type DoctorReport,
  type SearchPaths,
  defaultSearch,
  installPackage,
  doctor as inspectToolchains,
} from "@panio/builder";
import { resolveFlasherBinary } from "@panio/flasher";

import { loadConfig } from "./config.ts";
import { discardEvent } from "./events.ts";
import type { CoreDoctorReport, DoctorOptions, EventSink } from "./types.ts";

/** Toolchains first: the avr-gcc archive also contains avr-libc. */
async function installMissing(
  { toolchains, sdks, boards }: DoctorReport,
  search: SearchPaths,
  onEvent: EventSink,
): Promise<void> {
  const packages = [...toolchains, ...sdks].map(({ id }) => id);
  for (const id of packages) {
    const user = boards.find(({ missing }) => missing.includes(id));
    if (user !== undefined) {
      const { board } = user;
      const report = (event: BuildEvent): void => onEvent({ type: "build_event", board, event });
      await installPackage(id, { search, onEvent: report });
    }
  }
}

async function configuredBoards(projectRoot: string): Promise<readonly BoardId[]> {
  const { targets } = await loadConfig(projectRoot);
  return targets;
}

async function prepareToolchains(
  { projectRoot, boards, install = false, search = defaultSearch() }: DoctorOptions,
  onEvent: EventSink,
): Promise<DoctorReport> {
  const options = { boards: boards ?? (await configuredBoards(projectRoot)), search };
  const report = await inspectToolchains(options);
  if (!install || report.ok) {
    return report;
  }
  await installMissing(report, search, onEvent);
  return inspectToolchains(options);
}

/** Reports toolchains, SDKs and the flasher binary for the configured boards. */
export async function doctor(
  options: DoctorOptions,
  onEvent: EventSink = discardEvent,
): Promise<CoreDoctorReport> {
  const toolchains = await prepareToolchains(options, onEvent);
  const flasher = resolveFlasherBinary(options.flasherOptions?.binaryPath);
  const report = { ...toolchains, ok: toolchains.ok && flasher.ok, flasher };
  onEvent({ type: "doctor_report", report });
  return report;
}
