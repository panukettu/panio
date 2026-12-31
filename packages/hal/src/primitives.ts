import type {
  BleRef,
  CapabilityFlags,
  Duration,
  EventEmitter,
  EventHandler,
  Frequency,
  Pin,
  PinCapability,
  WifiRef,
  f32,
  i16,
  i32,
  i8,
  u16,
  u32,
  u8,
} from "./types.ts";

export const HIGH = true;
export const LOW = false;
export const NONE = "none" as const;

function saturate(value: number, min: number, max: number): number {
  return Math.trunc(Math.min(max, Math.max(min, value))) || 0;
}

export function asU8(value: number): u8 {
  return saturate(value, 0, 0xff);
}

export function asI8(value: number): i8 {
  return saturate(value, -0x80, 0x7f);
}

export function asU16(value: number): u16 {
  return saturate(value, 0, 0xff_ff);
}

export function asI16(value: number): i16 {
  return saturate(value, -0x80_00, 0x7f_ff);
}

export function asU32(value: number): u32 {
  return saturate(value, 0, 0xff_ff_ff_ff);
}

export function asI32(value: number): i32 {
  return saturate(value, -0x80_00_00_00, 0x7f_ff_ff_ff);
}

export function asF32(value: number): f32 {
  return Math.fround(value);
}

export function us(n: number): Duration {
  return { __kind: "duration", us: n };
}

export function ms(n: number): Duration {
  return us(n * 1000);
}

export function sec(n: number): Duration {
  return us(n * 1_000_000);
}

export function hz(n: number): Frequency {
  return { __kind: "frequency", hz: n };
}

function grantCapabilities<Caps extends PinCapability>(
  flags: object,
  capabilities: readonly Caps[],
): asserts flags is CapabilityFlags<Caps> {
  for (const capability of capabilities) {
    Object.assign(flags, { [capability]: true });
  }
}

export function createPin<Id extends number, Caps extends PinCapability>(
  id: Id,
  name: string,
  capabilities: readonly Caps[],
): Pin<Id, Caps> {
  const caps = {};
  grantCapabilities(caps, capabilities);
  return { id, name, caps };
}

export function createWifiRef(): WifiRef {
  return { __kind: "wifi" };
}

export function createBleRef(): BleRef {
  return { __kind: "ble" };
}

export function createEventSource<T = void>(id: string): EventEmitter<T> {
  const handlers = new Set<EventHandler<T>>();
  return {
    source: {
      __eventSource: true,
      id,
      subscribe: (handler) => {
        handlers.add(handler);
        return () => {
          handlers.delete(handler);
        };
      },
    },
    emit: async (payload) => {
      await Promise.all([...handlers].map(async (handler) => handler(payload)));
    },
  };
}
