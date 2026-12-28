import { BOOL, I32, U32 } from "../ctypes.ts";
import type {
  CameraDevice,
  HalDevice,
  MethodSpec,
  ParamSpec,
  SdCardDevice,
  StepperDevice,
  StructRegistry,
} from "../types.ts";
import { stepperOp } from "./hal-structs.ts";
import { type Methods, method, operation, params } from "./specs.ts";

function move(structs: StructRegistry, device: StepperDevice, fn: string): MethodSpec {
  const { maxSpeed, acceleration } = device;
  const options: readonly ParamSpec[] = [
    { name: "max_speed", key: "maxSpeed", type: U32, fallback: `${maxSpeed}u`, isOption: true },
    { name: "acceleration", type: U32, fallback: `${acceleration}u`, isOption: true },
  ];
  return {
    ...operation(structs, stepperOp(structs), fn),
    params: [...params({ steps: I32 }), ...options],
  };
}

function stepperMethods(structs: StructRegistry, device: StepperDevice): Methods {
  return {
    enable: method("panio_stepper_enable"),
    disable: method("panio_stepper_disable"),
    position: method("panio_stepper_position", {}, I32),
    setPosition: method("panio_stepper_set_position", { position: I32 }),
    move: move(structs, device, "panio_stepper_move"),
    moveTo: move(structs, device, "panio_stepper_move_to"),
    stop: {
      ...method("panio_stepper_stop"),
      params: [{ name: "smooth", type: BOOL, fallback: "false" }],
    },
  };
}

/** `init`, `setControl` and `capture` give a `Result` and are lowered separately. */
const CAMERA_METHODS: Methods = {
  deinit: { ...method("panio_hal_camera_deinit"), takesDevice: false },
};

/** Everything that waits for the card takes a path or data and is lowered separately. */
const SD_METHODS: Methods = {
  unmount: { ...method("panio_hal_sd_unmount"), takesDevice: false },
  isMounted: { ...method("panio_hal_sd_is_mounted", {}, BOOL), takesDevice: false },
};

export function isHalDevice(device: { readonly kind: string }): device is HalDevice {
  return device.kind === "Stepper" || device.kind === "Camera" || device.kind === "SdCard";
}

export function halMethods(
  structs: StructRegistry,
  device: StepperDevice | CameraDevice | SdCardDevice,
): Methods {
  switch (device.kind) {
    case "Stepper": {
      return stepperMethods(structs, device);
    }
    case "Camera": {
      return CAMERA_METHODS;
    }
    default: {
      return SD_METHODS;
    }
  }
}
