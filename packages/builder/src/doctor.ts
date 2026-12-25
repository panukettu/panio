import { BOARD_IDS, type BoardId, getBoard } from "@panio/boards";

import { defaultSearch, locatePackage, packageSpec } from "./cache.ts";
import { downloadsFor } from "./registry.ts";
import type {
  BoardReadiness,
  DoctorOptions,
  DoctorReport,
  PackageId,
  PackageStatus,
  SearchPaths,
} from "./types.ts";

async function packageStatus(id: PackageId, search: SearchPaths): Promise<PackageStatus> {
  const spec = packageSpec(id);
  return {
    id,
    version: spec.version,
    installed: await locatePackage(id, search),
    downloadUrls: downloadsFor(spec).map(({ url }) => url),
  };
}

async function packageStatuses(
  ids: readonly PackageId[],
  search: SearchPaths,
): Promise<PackageStatus[]> {
  return Promise.all([...new Set(ids)].map(async (id) => packageStatus(id, search)));
}

function boardReadiness(board: BoardId, statuses: readonly PackageStatus[]): BoardReadiness {
  const { toolchain, sdk } = getBoard(board);
  const missing = statuses
    .filter(({ id, installed }) => (id === toolchain || id === sdk) && installed === null)
    .map(({ id }) => id);
  return { board, ready: missing.length === 0, missing };
}

/** Reports what the given boards need. Reads the file system only; nothing is downloaded. */
export async function doctor({
  boards = BOARD_IDS,
  search = defaultSearch(),
}: DoctorOptions = {}): Promise<DoctorReport> {
  const manifests = boards.map(getBoard);
  const [toolchains, sdks] = await Promise.all([
    packageStatuses(
      manifests.map(({ toolchain }) => toolchain),
      search,
    ),
    packageStatuses(
      manifests.map(({ sdk }) => sdk),
      search,
    ),
  ]);
  const readiness = boards.map((board) => boardReadiness(board, [...toolchains, ...sdks]));
  return {
    ok: readiness.every(({ ready }) => ready),
    cacheDir: search.cacheDir,
    toolchains,
    sdks,
    boards: readiness,
  };
}
