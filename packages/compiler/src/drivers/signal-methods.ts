import { BOOL, U16, U32, U8, VOID } from "../ctypes.ts";
import type {
  AudioDevice,
  MethodSpec,
  ParamSpec,
  PulseDevice,
  SignalDevice,
  StructRegistry,
  StructType,
} from "../types.ts";
import {
  dht11Op,
  ds18b20Op,
  dshotOp,
  dshotReplyOp,
  irReceiveOp,
  irSendOp,
  ookReceiveOp,
  ookSendOp,
} from "./signal-structs.ts";
import { type Methods, method, params } from "./specs.ts";

const THROTTLE = params({ throttle: U16 });
const TIMEOUT: ParamSpec = { name: "timeout_ms", type: U32, fallback: "1000u" };
const BITS: ParamSpec = { name: "bits", type: U8, fallback: "24" };

function flag(name: string): ParamSpec {
  return { name, type: BOOL, fallback: "false" };
}

/** Everything that waits for the line has its `Result` in the operation. */
function exchange(op: StructType, fn: string, specs: readonly ParamSpec[] = []): MethodSpec {
  const returns = op.fields.find(({ name }) => name === "result")?.type ?? VOID;
  return { fn, op, params: specs, returns };
}

const AUDIO_METHODS: Methods = { close: method("panio_audio_close") };

/** Methods that take or fill an array are lowered separately, and so is `open`. */
export const SIGNAL_METHODS: Readonly<
  Record<SignalDevice["kind"], (structs: StructRegistry) => Methods>
> = {
  PulsePin: () => ({}),
  DShot: (structs) => ({
    sendThrottle: exchange(dshotOp(structs), "panio_dshot_send", [...THROTTLE, flag("telemetry")]),
    sendBidirectional: exchange(dshotReplyOp(structs), "panio_dshot_ask", THROTTLE),
  }),
  IrNec: (structs) => ({
    send: exchange(irSendOp(structs), "panio_ir_send", [
      ...params({ address: U16, command: U8 }),
      flag("extended"),
    ]),
    receive: exchange(irReceiveOp(structs), "panio_ir_receive", [TIMEOUT]),
  }),
  DHT11: (structs) => ({ read: exchange(dht11Op(structs), "panio_dht11_read") }),
  DS18B20: (structs) => ({ readTempC: exchange(ds18b20Op(structs), "panio_ds18b20_read") }),
  Ook433: (structs) => ({
    send: exchange(ookSendOp(structs), "panio_ook_send", [...params({ code: U32 }), BITS]),
    receive: exchange(ookReceiveOp(structs), "panio_ook_receive", [
      ...params({ bits: U8 }),
      TIMEOUT,
    ]),
  }),
  AudioInput: () => AUDIO_METHODS,
  AudioOutput: () => AUDIO_METHODS,
};

export function isAudioDevice(device: { readonly kind: string }): device is AudioDevice {
  return device.kind === "AudioInput" || device.kind === "AudioOutput";
}

export function isSignalDevice(device: { readonly kind: string }): device is SignalDevice {
  return Object.hasOwn(SIGNAL_METHODS, device.kind);
}

export function isPulseDevice(device: { readonly kind: string }): device is PulseDevice {
  return isSignalDevice(device) && !isAudioDevice(device);
}
