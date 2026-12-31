import type { SleepHal } from "./types.ts";

export { Bytes, Channel, FixedString } from "./containers.ts";
export {
  HIGH,
  LOW,
  NONE,
  asF32,
  asI16,
  asI32,
  asI8,
  asU16,
  asU32,
  asU8,
  createBleRef,
  createEventSource,
  createPin,
  createWifiRef,
  hz,
  ms,
  sec,
  us,
} from "./primitives.ts";
export { err, isErr, isOk, ok } from "./result.ts";
export { createRouteTable, matchRoute } from "./routes.ts";
export type * from "./types.ts";

/** Host binding for the board-wide sleep functions, which can run before Program starts. */
export let activeSleepHal: SleepHal | undefined;

export function bindSleepHal(hal: SleepHal | undefined): void {
  activeSleepHal = hal;
}
