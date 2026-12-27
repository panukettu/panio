import { describeType, isString } from "./ctypes.ts";
import { coreOf } from "./emit/devices.ts";
import { assetFiles, assetSize } from "./emit/http.ts";
import type {
  Codegen,
  DeviceReport,
  ExecutorSizing,
  Features,
  HttpReport,
  MemoryReport,
  ProgramModel,
  ProgramOutline,
  ProgramReport,
} from "./types.ts";

function reportDevices(codegen: Codegen): readonly DeviceReport[] {
  return [...codegen.model.devices.values()].map((device) => ({
    name: device.name,
    kind: device.kind,
    core: coreOf(codegen, device),
    pins: device.pins.map(({ pin }) => pin.name),
  }));
}

function reportHttp({ http }: ProgramModel): HttpReport | undefined {
  const { routes, assets, server } = http;
  if (server === undefined) {
    return undefined;
  }
  const { maxConnections, rxBufferSize, txBufferSize } = server;
  let assetBytes = 0;
  for (const asset of assetFiles(http)) {
    assetBytes += assetSize(asset);
  }
  return {
    routes: routes.length,
    assets: assets.length,
    assetBytes,
    maxConnections,
    rxBufferSize,
    txBufferSize,
  };
}

/** Everything that is known before the memory of the program is measured. */
export function outlineProgram(
  codegen: Codegen,
  sizing: ExecutorSizing,
  features: Features,
): ProgramOutline {
  const { channels, model } = codegen;
  const usesCore1 = model.registrations.some(({ kind }) => kind === "spawn1");
  const http = reportHttp(model);
  return {
    ...sizing,
    cores: usesCore1 ? 2 : 1,
    features,
    ...(http && { http }),
    devices: reportDevices(codegen),
    channels: [...channels.values()].map(({ name, element, capacity }) => ({
      name,
      element: isString(element) ? "string" : describeType(element),
      capacity,
    })),
  };
}

export function reportProgram(outline: ProgramOutline, memory: MemoryReport): ProgramReport {
  const { totalSramBytes, sramLimitBytes, sramPct, fits } = memory;
  return { ...outline, memory: { totalSramBytes, sramLimitBytes, sramPct, fits } };
}
