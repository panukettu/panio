import type { BoardReadiness, CoreDoctorReport, PackageStatus } from "@panio/core";

import { formatTable } from "./text.ts";
import type { Lines } from "./types.ts";

function packageRow({ id, version, installed }: PackageStatus): Lines {
  return [id, version, installed === null ? "missing" : `${installed.root} (${installed.origin})`];
}

function boardRow({ board, ready, missing }: BoardReadiness): Lines {
  return [board, ready ? "ready" : `needs ${missing.join(", ")}`];
}

export function formatDoctorReport(report: CoreDoctorReport): Lines {
  const { toolchains, sdks, boards, flasher } = report;
  return [
    ...formatTable([
      ["PACKAGE", "VERSION", "LOCATION"],
      ...[...toolchains, ...sdks].map(packageRow),
    ]),
    "",
    ...formatTable([["BOARD", "STATUS"], ...boards.map(boardRow)]),
    "",
    `Flasher: ${flasher.ok ? flasher.value : `missing, ${flasher.message}`}`,
  ];
}
