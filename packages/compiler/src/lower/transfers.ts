import type { Node } from "typescript/ast";

import type { BusTransfer } from "../analysis/transfers.ts";
import { unwrap } from "../ast.ts";
import { U8, VOID, arrayPointer, resultOf } from "../ctypes.ts";
import { i2cDevOp, spiDevOp } from "../drivers/structs.ts";
import type { ArrayView, Expr, FunctionScope, RawI2cDevice, RawSpiDevice } from "../types.ts";
import { awaitWhile, childFrame } from "./await.ts";
import { arrayView, isWritable, lengthOf, markChange } from "./elements.ts";
import { checkOperandOrder } from "./order.ts";
import { matchTypes } from "./sizes.ts";
import { INVALID, fail, use } from "./values.ts";

type RawDevice = RawI2cDevice | RawSpiDevice;

const FUNCTIONS: Readonly<Record<string, string>> = {
  "I2cDevice.write": "panio_i2c_dev_write",
  "I2cDevice.read": "panio_i2c_dev_read",
  "I2cDevice.writeRead": "panio_i2c_dev_write_read",
  "SpiDevice.write": "panio_spi_dev_write",
  "SpiDevice.transfer": "panio_spi_dev_transfer",
};

/* ---- Arrays ---- */

export function bytesOf(scope: FunctionScope, node: Node): ArrayView | undefined {
  scope.expected.set(unwrap(node), U8);
  const view = arrayView(scope, node);
  if (view === undefined) {
    return undefined;
  }
  if (!matchTypes(scope.codegen, node, arrayPointer(U8), arrayPointer(view.element))) {
    fail(scope, node, `only bytes can be sent or received; declare \`${view.name}\` as \`u8[]\``);
    return undefined;
  }
  return view;
}

export function filledBytes(scope: FunctionScope, node: Node): ArrayView | undefined {
  const view = bytesOf(scope, node);
  if (view !== undefined && !isWritable(scope, node, view)) {
    fail(scope, node, "this array is `readonly` or has no name, so nothing can be read into it");
    return undefined;
  }
  return view;
}

export function dataOf(view: ArrayView): string {
  return view.storage === "param" ? `${view.code}->data` : view.code;
}

/** An array that a function cannot change may be in flash, which only its header tells. */
function isInFlash(view: ArrayView): string {
  if (view.storage !== "param") {
    return String(view.storage === "flash");
  }
  return view.isReadonly ? `(${view.code}->flags & PANIO_ARR_FLASH) != 0` : "false";
}

/* ---- Operations ---- */

/** The arrays of a transfer by the field of the operation that points to their bytes. */
type TransferViews = Readonly<Partial<Record<"tx" | "rx", ArrayView>>>;

function lowerViews(scope: FunctionScope, { call, tx, rx }: BusTransfer): TransferViews {
  checkOperandOrder(scope, call, [...call.arguments]);
  const sent = tx && bytesOf(scope, tx);
  const filled = rx && filledBytes(scope, rx);
  return { ...(sent && { tx: sent }), ...(filled && { rx: filled }) };
}

function i2cLengths({ tx, rx }: TransferViews): readonly string[] {
  return [
    ...(tx ? [`.tx_len = ${lengthOf(tx)}`] : []),
    ...(rx ? [`.rx_len = ${lengthOf(rx)}`] : []),
  ];
}

/** An SPI bus receives a byte for each one that it sends. */
function spiLength({ tx, rx }: TransferViews): readonly string[] {
  const [length = "0", other = length] = [tx, rx].flatMap((view) => (view ? [lengthOf(view)] : []));
  const shorter = `${length} < ${other} ? ${length} : ${other}`;
  return [`.len = ${length === other ? length : shorter}`];
}

function startOperation(scope: FunctionScope, { kind }: RawDevice, views: TransferViews): string {
  const { structs } = scope.codegen.analysis.project;
  const { tx, rx } = views;
  const { name, ...type } = kind === "I2cDevice" ? i2cDevOp(structs) : spiDevOp(structs);
  const op = childFrame(scope, name.replace(/^panio_(?<stem>\w+)_t$/u, "$<stem>"), {
    name,
    ...type,
  });
  const fields = [
    ...(tx ? [`.tx = ${dataOf(tx)}`, `.tx_flash = ${isInFlash(tx)}`] : []),
    ...(rx ? [`.rx = ${dataOf(rx)}`] : []),
    ...(kind === "I2cDevice" ? i2cLengths(views) : spiLength(views)),
  ];
  scope.lines.push(`${op} = (${name}){${fields.join(", ")}};`);
  return op;
}

/** An array on the heap moves when another handler adds to it, so each poll looks again. */
function pollCode(op: string, views: TransferViews, call: string): string {
  const moved = Object.entries(views)
    .filter(([, view]) => view.storage === "param" && view.isHeap)
    .map(([key, view]) => `${op}.${key} = ${dataOf(view)}`);
  return moved.length === 0 ? call : `(${[...moved, call].join(", ")})`;
}

/** A transfer without bytes or with an error leaves the array as it is. */
function markFilled(
  scope: FunctionScope,
  { kind }: RawDevice,
  op: string,
  { rx }: TransferViews,
): void {
  const mark = rx ? markChange(scope, rx) : "";
  if (mark !== "") {
    const length = kind === "I2cDevice" ? "rx_len" : "len";
    scope.lines.push(`if (${op}.result.ok && ${op}.${length} != 0) ${mark};`);
  }
}

/** The driver copies the bytes, so that the arrays can change while the bus is busy. */
export function awaitTransfer(
  scope: FunctionScope,
  transfer: BusTransfer,
  device: RawDevice,
): Expr {
  const { codegen } = scope;
  const views = lowerViews(scope, transfer);
  if (Object.keys(views).length !== transfer.call.arguments.length) {
    return INVALID;
  }
  const op = startOperation(scope, device, views);
  const fn = use(codegen, FUNCTIONS[`${device.kind}.${transfer.method}`] ?? "");
  const poll = pollCode(op, views, `${fn}(&${device.cName}, &${op}, ctx)`);
  awaitWhile(scope, transfer.call, `${poll} == PANIO_POLL_PENDING`);
  markFilled(scope, device, op, views);
  return { code: `${op}.result`, type: resultOf(codegen.analysis.project.structs, VOID) };
}
