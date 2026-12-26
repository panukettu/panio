import { describeType, isString } from "./ctypes.ts";
import { coreOf } from "./emit/devices.ts";
import type {
  Codegen,
  DeviceReport,
  ExecutorSizing,
  Features,
  MemoryReport,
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

/** Everything that is known before the memory of the program is measured. */
export function outlineProgram(
  codegen: Codegen,
  sizing: ExecutorSizing,
  features: Features,
): ProgramOutline {
  const { channels, model } = codegen;
  const usesCore1 = model.registrations.some(({ kind }) => kind === "spawn1");
  return {
    ...sizing,
    cores: usesCore1 ? 2 : 1,
    features,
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
