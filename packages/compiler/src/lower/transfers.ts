import type { Node } from "typescript/ast";

import type { BusTransfer } from "../analysis/transfers.ts";
import { unwrap } from "../ast.ts";
import { U16, U8, VOID, arrayPointer, resultOf } from "../ctypes.ts";
import { i2cDevOp, spiDevOp } from "../drivers/structs.ts";
import { at24c32Op, ds1307RamOp } from "../drivers/wave-structs.ts";
import { labelDriver } from "../labels.ts";
import type {
  ArrayView,
  Device,
  Expr,
  FunctionScope,
  ParamSpec,
  ScalarType,
  StructRegistry,
  StructType,
} from "../types.ts";
import { awaitWhile, childFrame } from "./await.ts";
import { arrayView, isWritable, lengthOf, markChange } from "./elements.ts";
import { lowerAs } from "./expressions.ts";
import { checkOperandOrder } from "./order.ts";
import { matchTypes } from "./sizes.ts";
import { INVALID, fail, use } from "./values.ts";

interface TransferSpec {
  readonly fn: string;
  readonly op: (structs: StructRegistry) => StructType;
  /** Where the bytes are in the memory of a chip, which moves them in several transfers. */
  readonly at?: ParamSpec;
}

const EEPROM_ADDRESS: ParamSpec = { name: "address", type: U16 };
const RAM_OFFSET: ParamSpec = { name: "offset", type: U8 };

const TRANSFERS: Readonly<Record<string, TransferSpec>> = {
  "I2cDevice.write": { fn: "panio_i2c_dev_write", op: i2cDevOp },
  "I2cDevice.read": { fn: "panio_i2c_dev_read", op: i2cDevOp },
  "I2cDevice.writeRead": { fn: "panio_i2c_dev_write_read", op: i2cDevOp },
  "SpiDevice.write": { fn: "panio_spi_dev_write", op: spiDevOp },
  "SpiDevice.transfer": { fn: "panio_spi_dev_transfer", op: spiDevOp },
  "AT24C32.write": { fn: "panio_at24c32_write", op: at24c32Op, at: EEPROM_ADDRESS },
  "AT24C32.read": { fn: "panio_at24c32_read", op: at24c32Op, at: EEPROM_ADDRESS },
  "DS1307.writeRam": { fn: "panio_ds1307_write_ram", op: ds1307RamOp, at: RAM_OFFSET },
  "DS1307.readRam": { fn: "panio_ds1307_read_ram", op: ds1307RamOp, at: RAM_OFFSET },
};

/* ---- Arrays ---- */

export function sentArray(
  scope: FunctionScope,
  node: Node,
  element: ScalarType = U8,
): ArrayView | undefined {
  scope.expected.set(unwrap(node), element);
  const view = arrayView(scope, node);
  if (view === undefined) {
    return undefined;
  }
  if (!matchTypes(scope.codegen, node, arrayPointer(element), arrayPointer(view.element))) {
    const { name } = element;
    fail(scope, node, `this takes \`${name}\` elements; declare \`${view.name}\` as \`${name}[]\``);
    return undefined;
  }
  return view;
}

export function filledArray(
  scope: FunctionScope,
  node: Node,
  element: ScalarType = U8,
): ArrayView | undefined {
  const view = sentArray(scope, node, element);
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

/** `undefined` if one of the arrays cannot be used. */
function lowerViews(scope: FunctionScope, { tx, rx }: BusTransfer): TransferViews | undefined {
  const sent = tx && sentArray(scope, tx);
  const filled = rx && filledArray(scope, rx);
  const views = { ...(sent && { tx: sent }), ...(filled && { rx: filled }) };
  const arrays = [tx, rx].filter((array) => array !== undefined);
  return Object.keys(views).length === arrays.length ? views : undefined;
}

function i2cLengths({ tx, rx }: TransferViews): readonly string[] {
  return [
    ...(tx ? [`.tx_len = ${lengthOf(tx)}`] : []),
    ...(rx ? [`.rx_len = ${lengthOf(rx)}`] : []),
  ];
}

/** An SPI bus receives a byte for each one that it sends; other devices only use one array. */
function commonLength({ tx, rx }: TransferViews): readonly string[] {
  const [length = "0", other = length] = [tx, rx].flatMap((view) => (view ? [lengthOf(view)] : []));
  const shorter = `${length} < ${other} ? ${length} : ${other}`;
  return [`.len = ${length === other ? length : shorter}`];
}

/** `position` is the field with the place in the memory of a chip. */
function startOperation(
  scope: FunctionScope,
  op: StructType,
  views: TransferViews,
  position: readonly string[],
): string {
  const { name } = op;
  const { tx, rx } = views;
  const child = childFrame(scope, name.replace(/^panio_(?<stem>\w+)_t$/u, "$<stem>"), op);
  const isI2c = op.fields.some((field) => field.name === "tx_len");
  const fields = [
    ...position,
    ...(tx ? [`.tx = ${dataOf(tx)}`, `.tx_flash = ${isInFlash(tx)}`] : []),
    ...(rx ? [`.rx = ${dataOf(rx)}`] : []),
    ...(isI2c ? i2cLengths(views) : commonLength(views)),
  ];
  scope.lines.push(`${child} = (${name}){${fields.join(", ")}};`);
  return child;
}

/** An array on the heap moves when another handler adds to it, so each poll looks again. */
function pollCode(op: string, views: TransferViews, call: string): string {
  const moved = Object.entries(views)
    .filter(([, view]) => view.storage === "param" && view.isHeap)
    .map(([key, view]) => `${op}.${key} = ${dataOf(view)}`);
  return moved.length === 0 ? call : `(${[...moved, call].join(", ")})`;
}

/** The condition for an array that got bytes, which it also can before an error. */
function filledTest({ fields }: StructType, op: string): string {
  if (fields.some(({ name }) => name === "done")) {
    return `${op}.done != 0`;
  }
  const length = fields.some(({ name }) => name === "rx_len") ? "rx_len" : "len";
  return `${op}.result.ok && ${op}.${length} != 0`;
}

function markFilled(scope: FunctionScope, { rx }: TransferViews, test: string): void {
  const mark = rx ? markChange(scope, rx) : "";
  if (mark !== "") {
    scope.lines.push(`if (${test}) ${mark};`);
  }
}

function lowerPosition(
  scope: FunctionScope,
  { call, at: node = call }: BusTransfer,
  { at }: TransferSpec,
): readonly string[] {
  return at === undefined ? [] : [`.${at.name} = ${lowerAs(scope, node, at.type)}`];
}

function runTransfer(
  scope: FunctionScope,
  transfer: BusTransfer,
  { cName }: Device,
  spec: TransferSpec,
): Expr {
  const { structs } = scope.codegen.analysis.project;
  checkOperandOrder(scope, transfer.call, [...transfer.call.arguments]);
  const position = lowerPosition(scope, transfer, spec);
  const views = lowerViews(scope, transfer);
  if (views === undefined) {
    return INVALID;
  }
  const type = spec.op(structs);
  const op = startOperation(scope, type, views, position);
  const poll = pollCode(op, views, `${use(scope.codegen, spec.fn)}(&${cName}, &${op}, ctx)`);
  awaitWhile(scope, transfer.call, `${poll} == PANIO_POLL_PENDING`);
  markFilled(scope, views, filledTest(type, op));
  return { code: `${op}.result`, type: resultOf(structs, VOID) };
}

/** The driver copies the bytes, so that the arrays can change while the bus is busy. */
export function awaitTransfer(
  scope: FunctionScope,
  transfer: BusTransfer,
  device: Device,
): Expr | undefined {
  const spec = TRANSFERS[`${device.kind}.${transfer.method}`];
  if (!spec) {
    return undefined;
  }
  labelDriver(scope.codegen, device, spec.fn);
  return runTransfer(scope, transfer, device, spec);
}

/** A shift register moves its bytes right away, so nothing has to wait for them. */
export function lowerShift(scope: FunctionScope, transfer: BusTransfer, device: Device): Expr {
  const { codegen, lines } = scope;
  const views = lowerViews(scope, transfer);
  const { tx, rx } = views ?? {};
  const view = tx ?? rx;
  if (view === undefined) {
    return INVALID;
  }
  const fn = use(codegen, tx ? "panio_shift_out_write" : "panio_shift_in_read");
  labelDriver(codegen, device, fn);
  const args = [`&${device.cName}`, dataOf(view), lengthOf(view), ...(tx ? [isInFlash(tx)] : [])];
  lines.push(`${fn}(${args.join(", ")});`);
  markFilled(scope, { ...views }, `${lengthOf(view)} != 0`);
  return { code: "", type: VOID };
}
