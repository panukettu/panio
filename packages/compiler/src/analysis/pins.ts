import type { PinDefinition } from "@0xp/panio/hal";
import { isCallExpression } from "typescript/ast";

import type {
  Analysis,
  BusRef,
  Device,
  I2cSettings,
  PinClaim,
  PinRole,
  SpiUser,
} from "../types.ts";
import { resolveRef } from "./refs.ts";
import { projectNodes } from "./resizes.ts";

interface BusPort {
  readonly id: number;
  readonly pins: Readonly<Partial<Record<string, readonly number[]>>>;
}

interface OwnedClaim {
  readonly device: Device;
  readonly claim: PinClaim;
}

/** Bus lines several devices may sit on; every other role needs the pin for itself. */
const SHARED_ROLES = new Set<PinRole>(["i2c_sda", "i2c_scl", "spi_sck", "spi_mosi", "spi_miso"]);

/** Wired to the radio chip, which offers no input or edge interrupts. */
const RADIO_LED = "WL_LED";

function busName({ bus, id }: BusRef): string {
  return `${bus}${id}`;
}

function isSameBus(a: BusRef | undefined, b: BusRef | undefined): boolean {
  return a !== undefined && b !== undefined && busName(a) === busName(b);
}

function routablePins({ project }: Analysis, bus: BusRef, role: PinRole): readonly PinDefinition[] {
  const ports: readonly BusPort[] = project.board.buses[bus.bus];
  const routable = ports.find(({ id }) => id === bus.id)?.pins[role];
  return project.board.pins.filter(({ id }) => routable?.includes(id));
}

function checkRouting(analysis: Analysis, { bus, pin, role, node }: PinClaim): void {
  const pins = bus === undefined ? [pin] : routablePins(analysis, bus, role);
  if (bus !== undefined && !pins.some(({ id }) => id === pin.id)) {
    const options = pins.map(({ name }) => name).join(", ");
    const message = `${pin.name} cannot be ${role} of ${busName(bus)}; use one of ${options}`;
    analysis.reporter.error(node, "BUS_PIN", message);
  }
}

function checkInput({ reporter }: Analysis, { pin, role, node }: PinClaim): void {
  if (role === "input" && pin.name === RADIO_LED) {
    const message = `${RADIO_LED} is an output of the radio chip and cannot be read`;
    reporter.error(node, "INPUT_UNSUPPORTED", message);
  }
  if (role === "adc" && !pin.capabilities.includes("adc")) {
    reporter.error(node, "INPUT_UNSUPPORTED", `${pin.name} has no analog input`);
  }
}

function checkClaim(analysis: Analysis, claim: PinClaim): void {
  checkRouting(analysis, claim);
  checkInput(analysis, claim);
}

function isShared(a: PinClaim, b: PinClaim): boolean {
  return a.role === b.role && SHARED_ROLES.has(a.role) && isSameBus(a.bus, b.bus);
}

function checkCollision({ reporter }: Analysis, first: OwnedClaim, second: OwnedClaim): void {
  if (first.claim.pin.id === second.claim.pin.id && !isShared(first.claim, second.claim)) {
    const { name } = first.claim.pin;
    const message = `${name} is already used by \`${first.device.name}\` as ${first.claim.role}`;
    reporter.error(second.claim.node, "PIN_CONFLICT", message);
  }
}

/** One bus has one pin per line, so devices on it must agree on the wiring. */
function checkBusWiring({ reporter }: Analysis, first: OwnedClaim, second: OwnedClaim): void {
  const { claim, device } = first;
  const isSameLine =
    SHARED_ROLES.has(claim.role) &&
    claim.role === second.claim.role &&
    isSameBus(claim.bus, second.claim.bus);
  if (isSameLine && claim.pin.id !== second.claim.pin.id) {
    const message = `\`${device.name}\` already routes ${claim.role} of this bus to ${claim.pin.name}`;
    reporter.error(second.claim.node, "BUS_PIN", message);
  }
}

export function pairs<T>(items: readonly T[]): readonly (readonly [T, T])[] {
  return items.flatMap((first, index) =>
    items.slice(index + 1).map((second): readonly [T, T] => [first, second]),
  );
}

function i2cOf(device: Device): I2cSettings | undefined {
  return "i2c" in device ? device.i2c : undefined;
}

function checkAddress({ reporter }: Analysis, first: Device, second: Device): void {
  const a = i2cOf(first);
  const b = i2cOf(second);
  if (a !== undefined && a.address === b?.address && isSameBus(a.bus, b.bus)) {
    const address = `0x${a.address.toString(16)}`;
    const message = `\`${first.name}\` already uses address ${address} on ${busName(a.bus)}`;
    reporter.error(second.node, "I2C_ADDRESS_CONFLICT", message);
  }
}

/** All devices on an SPI bus, whatever their kind. */
export function isSpiDevice(device: Device): device is SpiUser {
  return "wiring" in device;
}

function checkChipSelect({ reporter }: Analysis, first: Device, second: Device): void {
  if (!isSpiDevice(first) || !isSpiDevice(second) || !isSameBus(first.bus, second.bus)) {
    return;
  }
  if (first.wiring.cs === undefined || second.wiring.cs === undefined) {
    const message = `\`${first.name}\` and \`${second.name}\` share ${busName(first.bus)}, so each needs its own \`cs\``;
    reporter.error(second.node, "PIN_CONFLICT", message);
  }
}

function serialBus(device: Device): BusRef | undefined {
  return "bus" in device && device.bus.bus === "uart" ? device.bus : undefined;
}

/** A UART connects two chips, so it has one device. */
function checkSerial({ reporter }: Analysis, first: Device, second: Device): void {
  const bus = serialBus(first);
  if (bus !== undefined && isSameBus(bus, serialBus(second))) {
    const message = `\`${first.name}\` already uses ${busName(bus)}`;
    reporter.error(second.node, "PIN_CONFLICT", message);
  }
}

/** The SPI hardware of an ATmega328P keeps D10 high and stops its PWM, whichever pin is the `cs`. */
const ATMEGA328P_SS = 10;

function checkHardwareSelect(analysis: Analysis, claims: readonly OwnedClaim[]): void {
  const { project, reporter } = analysis;
  const user = claims.find(({ device }) => isSpiDevice(device))?.device;
  if (user === undefined || project.board.mcu !== "atmega328p") {
    return;
  }
  for (const { device, claim } of claims.filter((owned) => owned.claim.pin.id === ATMEGA328P_SS)) {
    if (!isSpiDevice(device) || device.wiring.cs !== ATMEGA328P_SS) {
      const message = `\`${user.name}\` uses SPI, which keeps ${claim.pin.name} high; it can only be a \`cs\``;
      reporter.error(claim.node, "PIN_CONFLICT", message);
    }
  }
}

/** The classic AVRs log through the same USART; the ATmega4809 has one of its own for that. */
function checkLogPort(analysis: Analysis, devices: readonly Device[]): void {
  const { project, reporter } = analysis;
  const { hal, mcu } = project.board;
  const serial = devices.find((device) => serialBus(device)?.id === 0);
  if (serial === undefined || hal !== "avr" || mcu === "atmega4809") {
    return;
  }
  const isLog = projectNodes(analysis)
    .filter(isCallExpression)
    .some((call) => {
      const callee = resolveRef(analysis, call.expression);
      return callee?.kind === "builtin" && callee.name === "log";
    });
  if (isLog) {
    const message = `\`log\` writes to uart0 too, so its lines mix with those of \`${serial.name}\``;
    reporter.warn(serial.node, "PIN_CONFLICT", message);
  }
}

/** Pins are compared by id, so aliases such as `LED` and `GP25` count as one pin. */
export function checkPins(analysis: Analysis, devices: readonly Device[]): void {
  const claims = devices.flatMap((device) => device.pins.map((claim) => ({ device, claim })));
  for (const { claim } of claims) {
    checkClaim(analysis, claim);
  }
  for (const [first, second] of pairs(claims)) {
    checkCollision(analysis, first, second);
    checkBusWiring(analysis, first, second);
  }
  for (const [first, second] of pairs(devices)) {
    checkAddress(analysis, first, second);
    checkChipSelect(analysis, first, second);
    checkSerial(analysis, first, second);
  }
  checkHardwareSelect(analysis, claims);
  checkLogPort(analysis, devices);
}
