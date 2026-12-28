import type { CallExpression, Node } from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { U16, VOID, isManaged, isSlice, resultOf } from "../ctypes.ts";
import { udpPacket, udpPacketFrame, udpSendOp } from "../drivers/structs.ts";
import type { ArrayView, Expr, FunctionScope, UdpSocketDevice } from "../types.ts";
import { awaitWhile, childFrame } from "./await.ts";
import { calledValue } from "./calls.ts";
import { lengthOf, markChange } from "./elements.ts";
import { lowerAs } from "./expressions.ts";
import { heapPlace } from "./items.ts";
import { checkOperandOrder } from "./order.ts";
import { lowerTimeout } from "./sockets.ts";
import { printParts, storedParts } from "./text.ts";
import { bytesOf, dataOf, filledBytes } from "./transfers.ts";
import { INVALID, fail, temporary, use } from "./values.ts";

/** One more than an address needs, so that a longer text is not cut to a valid one. */
const IP_TEXT_BYTES = 17;

export function lowerBind(scope: FunctionScope, { cName }: UdpSocketDevice): Expr {
  const { codegen } = scope;
  const type = resultOf(codegen.analysis.project.structs, U16);
  const bound = temporary(scope, "bound", type);
  const bind = `${use(codegen, "panio_udp_bind")}(&${cName}, &${bound}.value, &${bound}.error)`;
  scope.lines.push(`${bound}.ok = ${bind};`);
  return { code: bound, type };
}

function startSend(
  scope: FunctionScope,
  call: CallExpression,
  { cName }: UdpSocketDevice,
  op: string,
): void {
  const [ip = call, port = call, data = call] = call.arguments;
  checkOperandOrder(scope, call, [...call.arguments]);
  const address = storedParts(scope, ip);
  const target = lowerAs(scope, port, U16);
  const bytes = bytesOf(scope, data);
  if (bytes === undefined) {
    return;
  }
  const start = (chars: string): string => {
    const args = [`&${cName}`, `&${op}`, chars, target, dataOf(bytes), lengthOf(bytes), "ctx"];
    return `${use(scope.codegen, "panio_udp_send")}(${args.join(", ")})`;
  };
  const { code } = printParts(scope, address, { flash: start, ram: start }, IP_TEXT_BYTES);
  scope.lines.push(...(code === "" ? [] : [`${code};`]));
}

function awaitSend(scope: FunctionScope, call: CallExpression, device: UdpSocketDevice): Expr {
  const { codegen } = scope;
  const { structs } = codegen.analysis.project;
  const op = childFrame(scope, "udp_send", udpSendOp(structs));
  startSend(scope, call, device, op);
  awaitWhile(scope, call, `${use(codegen, "panio_udp_waits")}(&${op}.call)`);
  const finish = `${use(codegen, "panio_udp_finish")}(&${op}.call, &${op}.result.error)`;
  scope.lines.push(`${op}.result.ok = ${finish};`);
  return { code: `${op}.result`, type: resultOf(structs, VOID) };
}

/** Without a heap, the sender is only borrowed: the next packet of the socket replaces it. */
function senderOf(
  { codegen }: FunctionScope,
  call: CallExpression,
  { cName }: UdpSocketDevice,
  frame: string,
): string {
  const { text } = codegen.analysis.project.facts;
  if (isManaged(text)) {
    return `${use(codegen, "panio_string_copy")}(${frame}.op.ip, ${heapPlace(codegen, call)})`;
  }
  const sender = `${use(codegen, "panio_udp_sender")}(&${cName}, &${frame}.op)`;
  return isSlice(text) ? `${use(codegen, "panio_slice_of")}(${sender})` : sender;
}

/** Zero only looks for a packet that is there already; no other duration can be a constant zero. */
function receiveTimeout(scope: FunctionScope, node: Node | undefined): string {
  const constant = node && evaluate(scope.codegen.analysis, node);
  const isPoll = typeof constant === "object" && constant.kind === "duration" && constant.us === 0;
  return isPoll ? "0" : lowerTimeout(scope, node, "PANIO_UDP_NO_TIMEOUT");
}

function startReceive(
  scope: FunctionScope,
  call: CallExpression,
  { cName }: UdpSocketDevice,
  frame: string,
): ArrayView | undefined {
  const [into = call, timeout] = call.arguments;
  checkOperandOrder(scope, call, [...call.arguments]);
  const array = filledBytes(scope, into);
  const ms = receiveTimeout(scope, timeout);
  const args = [`&${cName}`, `&${frame}.op`, `${frame}.bytes`, `sizeof ${frame}.bytes`, ms, "ctx"];
  scope.lines.push(`${use(scope.codegen, "panio_udp_recv")}(${args.join(", ")});`);
  return array;
}

/** The packet reaches the array when the task goes on, so that no other code sees half of it. */
function fillArray(scope: FunctionScope, array: ArrayView, frame: string): void {
  const args = [`&${frame}.op`, `${frame}.bytes`, dataOf(array), lengthOf(array)];
  const received = `${use(scope.codegen, "panio_udp_received")}(${args.join(", ")})`;
  const mark = markChange(scope, array);
  scope.lines.push(mark === "" ? `${received};` : `if (${received}) ${mark};`);
}

function awaitReceive(scope: FunctionScope, call: CallExpression, device: UdpSocketDevice): Expr {
  const { codegen, lines } = scope;
  const { structs, facts } = codegen.analysis.project;
  const type = udpPacketFrame(structs, facts.text, device);
  const frame = childFrame(scope, `${device.cName}_packet`, type);
  const array = startReceive(scope, call, device, frame);
  if (array === undefined) {
    return INVALID;
  }
  awaitWhile(scope, call, `${use(codegen, "panio_udp_waits")}(&${frame}.op.call)`);
  fillArray(scope, array, frame);
  const code = `${frame}.op.result`;
  lines.push(`if (${code}.ok) ${code}.value.ip = ${senderOf(scope, call, device, frame)};`);
  return calledValue(scope, { code, type: resultOf(structs, udpPacket(structs, facts.text)) });
}

export function awaitUdp(
  scope: FunctionScope,
  call: CallExpression,
  device: UdpSocketDevice,
  name: string,
): Expr {
  switch (name) {
    case "send": {
      return awaitSend(scope, call, device);
    }
    case "recv": {
      return awaitReceive(scope, call, device);
    }
    default: {
      return fail(scope, call, `\`UdpSocket.${name}\` does not return a promise`);
    }
  }
}
