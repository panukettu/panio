import { isCallExpression } from "typescript/ast";

import { frameBytes, textLimit } from "../analysis/hal-devices.ts";
import { projectNodes } from "../analysis/resizes.ts";
import { textDevice } from "../analysis/transfers.ts";
import { CHAR } from "../ctypes.ts";
import { CAMERA, SD_CARD, STEPPER } from "../drivers/hal-structs.ts";
import type {
  CameraDevice,
  Codegen,
  FrameBuffers,
  HalDevice,
  SdCardDevice,
  StaticObject,
  StepperDevice,
} from "../types.ts";
import { type DeviceState, NO_PIN, type Values, buffer, deviceObject } from "./device-objects.ts";
import { initializer } from "./format.ts";

/** Each motor has a slot of the HAL, whose timer moves it. */
function stepperState(device: StepperDevice, { model }: Codegen): DeviceState {
  const { step, dir, enable = NO_PIN, invertDir, invertEnable } = device;
  const steppers = [...model.devices.values()].filter(({ kind }) => kind === "Stepper");
  const pins = { step, dir, enable, invert_dir: invertDir, invert_enable: invertEnable };
  return [STEPPER, { slot: steppers.indexOf(device), ...pins }];
}

function cameraState({ port, ...settings }: CameraDevice): DeviceState {
  const { width, height, format, jpegQuality, xclkHz, usePsram } = settings;
  const { pwdn = NO_PIN, reset = NO_PIN, data, ...pins } = port;
  const values = {
    ...pins,
    pwdn,
    reset,
    data: `{${data.join(", ")}}`,
    width,
    height,
    format: `PANIO_CAM_FMT_${format.toUpperCase()}`,
    jpeg_quality: jpegQuality,
    xclk_hz: `${xclkHz}u`,
    use_psram: usePsram,
  };
  return [CAMERA, values];
}

/** The most that the program reads as a text from this card, if it does that at all. */
function longestText({ analysis }: Codegen, device: SdCardDevice): number | undefined {
  const calls = projectNodes(analysis)
    .filter(isCallExpression)
    .filter((call) => textDevice(analysis, call) === device.node);
  return calls.length === 0
    ? undefined
    : Math.max(...calls.map((call) => textLimit(analysis, call) ?? 0));
}

function cardConfig(device: SdCardDevice): Values {
  const frequency = { freq_hz: `${device.frequencyHz}u` };
  if ("cmd" in device) {
    const { cmd, clk, d0 } = device;
    return { sdmmc: true, cmd, clk, d0, ...frequency };
  }
  const { sck, mosi, miso, cs } = device.wiring;
  return { sdmmc: false, bus: device.bus.id, sck, mosi, miso, cs, ...frequency };
}

function cardObjects(device: SdCardDevice, codegen: Codegen): readonly StaticObject[] {
  const cfg = initializer(cardConfig(device));
  const limit = longestText(codegen, device);
  if (limit === undefined) {
    return [deviceObject(device, SD_CARD, { cfg })];
  }
  const text = buffer(device, "text", limit + 1, "text", CHAR);
  return [text, deviceObject(device, SD_CARD, { cfg, text: text.name })];
}

export function halObjects(device: HalDevice, codegen: Codegen): readonly StaticObject[] {
  switch (device.kind) {
    case "Stepper": {
      return [deviceObject(device, ...stepperState(device, codegen))];
    }
    case "Camera": {
      return [deviceObject(device, ...cameraState(device))];
    }
    default: {
      return cardObjects(device, codegen);
    }
  }
}

/** The driver of the camera takes the memory for its frames when it starts. */
export function frameBuffers({ model }: Codegen): FrameBuffers | undefined {
  const camera = [...model.devices.values()].find((device) => device.kind === "Camera");
  return (
    camera && {
      name: `${camera.name} frame buffers`,
      bytes: frameBytes(camera),
      isInPsram: camera.usePsram,
    }
  );
}
