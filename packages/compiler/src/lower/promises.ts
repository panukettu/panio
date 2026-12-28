import { type CallExpression, type Node, isCallExpression } from "typescript/ast";

import { resolveRef } from "../analysis/refs.ts";
import { isSocketWait } from "../analysis/sockets.ts";
import { isWrite, liveBody, returnsResponse } from "../analysis/streams.ts";
import { returnsPromise } from "../analysis/usage.ts";
import { containsAwait, ownDescendants, unwrap } from "../ast.ts";
import type { Analysis, FunctionNode, MemberRef, Ref } from "../types.ts";

const DEVICE_OPERATIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  I2cDevice: new Set(["write", "read", "writeRead", "readReg", "writeReg"]),
  SpiDevice: new Set(["write", "transfer"]),
  NeoPixel: new Set(["show"]),
  SSD1306: new Set(["init", "flush", "setContrast", "setDisplayOn"]),
  ST7789: new Set(["init", "flush"]),
  GC9A01: new Set(["init", "flush"]),
  BME280: new Set(["init", "read"]),
  AnalogInput: new Set(["read", "readRatio"]),
  Uart: new Set(["write", "writeByte", "readByte", "readLine"]),
  Buzzer: new Set(["beep"]),
  Ultrasonic: new Set(["read"]),
  MPU6050: new Set(["init", "read"]),
  DS3231: new Set(["read", "set"]),
  INA219: new Set(["read"]),
  INA226: new Set(["read"]),
  INA3221: new Set(["read"]),
  HX711: new Set(["read", "readRaw", "tare"]),
  MT6701: new Set(["read"]),
  AS5600: new Set(["read"]),
  LD2410C: new Set(["read"]),
  ADS1115: new Set(["read"]),
  PCA9685: new Set(["init", "setDuty", "setPulseUs"]),
  Wifi: new Set(["connect", "disconnect", "startAp", "stopAp", "httpGet", "httpPost"]),
  Ble: new Set(["startAdvertising"]),
  HttpServer: new Set(["start", "stop"]),
  UdpSocket: new Set(["send", "recv"]),
  Channel: new Set(["send", "recv"]),
};

function isAsyncMember({ owner, name }: MemberRef): boolean {
  return owner.kind === "instance" && DEVICE_OPERATIONS[owner.className]?.has(name) === true;
}

function isPromiseFunction(analysis: Analysis, callee: Ref | undefined): boolean {
  switch (callee?.kind) {
    case "function": {
      return returnsPromise(analysis, callee.node) || canSuspend(analysis, callee.node);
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

export function isPromiseCall(analysis: Analysis, node: Node): node is CallExpression {
  return (
    isCallExpression(node) &&
    (isWrite(analysis.project, node) ||
      isSocketWait(analysis.project, node) ||
      isPromiseFunction(analysis, resolveRef(analysis, node.expression)))
  );
}

function isPause(analysis: Analysis, node: Node): boolean {
  return liveBody(analysis.project, node) !== undefined || isPromiseCall(analysis, node);
}

/** Whether the code of `node` waits for a promise, also for one that a `return` passes on. */
export function canPause(analysis: Analysis, node: Node): boolean {
  return (
    containsAwait(node) ||
    [node, ...ownDescendants(node)].map(unwrap).some((child) => isPause(analysis, child))
  );
}

/** Whether a function that is not `async` can still pause, because it answers piece by piece. */
function canStream(analysis: Analysis, node: FunctionNode, body: Node): boolean {
  const { project, resolving } = analysis;
  if (!returnsResponse(project, node) || resolving.has(body)) {
    return false;
  }
  resolving.add(body);
  const pauses = canPause(analysis, body);
  resolving.delete(body);
  return pauses;
}

/** Whether a function can pause, and so needs a frame and a poll function. */
export function canSuspend(analysis: Analysis, node: FunctionNode): boolean {
  const { body } = node;
  if (body === undefined) {
    return false;
  }
  return returnsPromise(analysis, node)
    ? canPause(analysis, body)
    : canStream(analysis, node, body);
}
