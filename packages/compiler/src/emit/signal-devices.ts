import { isAudioDevice } from "../drivers/signal-methods.ts";
import { AUDIO, DSHOT, OOK, PULSE_LINE, PULSE_PIN } from "../drivers/signal-structs.ts";
import type { AudioDevice, PulseDevice, SignalDevice, StaticObject } from "../types.ts";
import { type DeviceState, NO_PIN, deviceObject } from "./device-objects.ts";
import { initializer } from "./format.ts";

function pulseState(device: PulseDevice): DeviceState {
  const { pin } = device;
  switch (device.kind) {
    case "PulsePin": {
      const { tickHz, carrierHz, idleLevel } = device;
      const rates = { tick_hz: `${tickHz}u`, carrier_hz: `${carrierHz}u` };
      return [PULSE_PIN, { ...rates, pin, idle_level: idleLevel }];
    }
    case "DShot": {
      return [DSHOT, { rate_hz: `${device.rateHz}u`, pin }];
    }
    case "Ook433": {
      const { shortUs, longUs, syncLowUs } = device;
      return [OOK, { short_us: shortUs, long_us: longUs, sync_low_us: syncLowUs, pin }];
    }
    default: {
      return [PULSE_LINE, { pin }];
    }
  }
}

function audioState({ slot, mode, clk, ws, data, ...format }: AudioDevice): DeviceState {
  const cfg = initializer({
    mode: `PANIO_AUDIO_${mode.toUpperCase()}`,
    sample_rate_hz: `${format.sampleRateHz}u`,
    channels: format.channels,
    clk_pin: clk,
    ws_pin: ws ?? NO_PIN,
    data_pin: data,
  });
  return [AUDIO, { cfg, slot }];
}

export function signalObject(device: SignalDevice): StaticObject {
  const state = isAudioDevice(device) ? audioState(device) : pulseState(device);
  return deviceObject(device, ...state);
}
