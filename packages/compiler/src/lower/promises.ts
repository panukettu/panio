import { type CallExpression, type Node, isCallExpression } from "typescript/ast";

import { resolveRef } from "../analysis/refs.ts";
import { returnsPromise } from "../analysis/usage.ts";
import { containsAwait, ownDescendants, unwrap } from "../ast.ts";
import type { Analysis, FunctionNode, MemberRef } from "../types.ts";

const DEVICE_OPERATIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  NeoPixel: new Set(["show"]),
  SSD1306: new Set(["init", "flush", "setContrast", "setDisplayOn"]),
  ST7789: new Set(["init", "flush"]),
  BME280: new Set(["init", "read"]),
  AnalogInput: new Set(["read", "readRatio"]),
  Uart: new Set(["write", "writeByte", "readByte", "readLine"]),
  Buzzer: new Set(["beep"]),
  Ultrasonic: new Set(["read"]),
  MPU6050: new Set(["init", "read"]),
  DS3231: new Set(["read", "set"]),
  INA219: new Set(["read"]),
  ADS1115: new Set(["read"]),
  PCA9685: new Set(["init", "setDuty", "setPulseUs"]),
  Wifi: new Set(["connect", "disconnect", "startAp", "stopAp", "httpGet", "httpPost"]),
  Ble: new Set(["startAdvertising"]),
  HttpServer: new Set(["start", "stop"]),
  Channel: new Set(["send", "recv"]),
};

function isAsyncMember({ owner, name }: MemberRef): boolean {
  return owner.kind === "instance" && DEVICE_OPERATIONS[owner.className]?.has(name) === true;
}

export function isPromiseCall(analysis: Analysis, node: Node): node is CallExpression {
  const callee = isCallExpression(node) ? resolveRef(analysis, node.expression) : undefined;
  switch (callee?.kind) {
    case "function": {
      return returnsPromise(analysis, callee.node);
    }
    case "builtin": {
      return callee.name === "sleep" || callee.name === "timeout";
    }
    case "member": {
      return isAsyncMember(callee);
    }
    default: {
      return false;
    }
  }
}

/** Whether the code of `node` waits for a promise, also for one that a `return` passes on. */
export function canPause(analysis: Analysis, node: Node): boolean {
  return (
    containsAwait(node) ||
    [node, ...ownDescendants(node)].map(unwrap).some((child) => isPromiseCall(analysis, child))
  );
}

/** Whether a function can pause, and so needs a frame and a poll function. */
export function canSuspend(analysis: Analysis, node: FunctionNode): boolean {
  const { body } = node;
  return body !== undefined && returnsPromise(analysis, node) && canPause(analysis, body);
}
