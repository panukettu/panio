import { type Node, isCallExpression } from "typescript/ast";

import type { Analysis, Device, PinClaim, PwmTiming, PwmUser } from "../types.ts";
import { isDrivable, pairs } from "./pins.ts";
import { resolveRef } from "./refs.ts";
import { projectNodes } from "./resizes.ts";

const SERVO_HZ = 50;

/** The devices whose brightness the program sets; every other LED is only switched. */
function dimmedLeds(analysis: Analysis): ReadonlySet<Node> {
  const owners = projectNodes(analysis)
    .filter(isCallExpression)
    .map((call) => resolveRef(analysis, call.expression))
    .flatMap((callee) =>
      callee?.kind === "member" && callee.name === "setBrightness" ? [callee.owner] : [],
    );
  return new Set(owners.flatMap((owner) => (owner.kind === "instance" ? [owner.node] : [])));
}

function timing(device: Device, dimmed: ReadonlySet<Node>): PwmTiming | undefined {
  switch (device.kind) {
    case "Servo": {
      return { hz: SERVO_HZ, isExact: true };
    }
    case "Motor": {
      return { hz: device.pwmHz, isExact: false };
    }
    case "Buzzer": {
      return { isExact: true };
    }
    case "Led": {
      return dimmed.has(device.node) ? { hz: device.pwmHz, isExact: false } : undefined;
    }
    default: {
      return undefined;
    }
  }
}

function pwmUser(
  analysis: Analysis,
  device: Device,
  { pin, node }: PinClaim,
  needs: PwmTiming,
): PwmUser | undefined {
  const { project, reporter } = analysis;
  const { board } = project;
  const output = board.pwm.pins[pin.id];
  if (output === undefined && isDrivable(analysis, pin)) {
    const message = `${pin.name} of ${board.name} has no PWM, which \`${device.name}\` needs`;
    reporter.error(node, "PWM_CONFLICT", message);
  }
  return output && { device, pin, node, output, timing: needs };
}

/** An LED claims its pin as an output, and only a dimmed one has a `timing`. */
function carriesPwm({ kind }: Device, { role }: PinClaim): boolean {
  return role === "pwm" || kind === "Led";
}

function pwmUsers(analysis: Analysis, devices: readonly Device[]): readonly PwmUser[] {
  const dimmed = dimmedLeds(analysis);
  return devices.flatMap((device) => {
    const needs = timing(device, dimmed);
    const claims = needs ? device.pins.filter((claim) => carriesPwm(device, claim)) : [];
    return claims.flatMap((claim) => (needs && pwmUser(analysis, device, claim, needs)) ?? []);
  });
}

function checkFrequency(
  { reporter }: Analysis,
  { device, pin, node, output, timing: { isExact } }: PwmUser,
): void {
  if (isExact && !output.exactFreq) {
    const message = `${pin.name} has a fixed PWM frequency, but \`${device.name}\` needs to set it`;
    reporter.error(node, "PWM_CONFLICT", message);
  }
}

/** Why two outputs of one timer cannot work together. */
function sharedConflict(first: PwmUser, second: PwmUser): string | undefined {
  const { group, channel } = first.output;
  if (channel !== undefined && channel === second.output.channel) {
    return `are both channel ${channel} of ${group}, so they cannot have different duties`;
  }
  return first.timing.hz === undefined || first.timing.hz !== second.timing.hz
    ? `share ${group}, which has one frequency for all its pins`
    : undefined;
}

/** LEDC picks its timers and channels at runtime, so its pins only share the pool. */
function checkGroup({ reporter }: Analysis, first: PwmUser, second: PwmUser): void {
  const { group } = first.output;
  if (group === "LEDC" || group !== second.output.group) {
    return;
  }
  const conflict = sharedConflict(first, second);
  if (conflict !== undefined) {
    const message = `${second.pin.name} and ${first.pin.name} of \`${first.device.name}\` ${conflict}`;
    reporter.error(second.node, "PWM_CONFLICT", message);
  }
}

/** Some timers run from the prescaled clock of another, which its frequency can change. */
function checkPrescaler({ reporter }: Analysis, user: PwmUser, source: PwmUser): void {
  const { requiresPrescaler: needed } = user.output;
  if (needed === undefined || needed.group !== source.output.group) {
    return;
  }
  const { hz = Infinity } = source.timing;
  if (hz > needed.maxGroupHz) {
    const message = `${user.pin.name} runs from ${needed.group}, so \`${source.device.name}\` must stay at or below ${needed.maxGroupHz} Hz`;
    reporter.error(source.node, "PWM_CONFLICT", message);
  }
}

function timersOf(users: readonly PwmUser[]): number {
  const frequencies = users.map(({ timing: { hz } }) => hz);
  const fixed = frequencies.filter((hz) => hz !== undefined);
  return new Set(fixed).size + frequencies.length - fixed.length;
}

/** The clock of a camera takes a channel and a timer of the ESP32; the ESP32-S3 has others for it. */
function ledcPool({ project: { board } }: Analysis, devices: readonly Device[]) {
  const { ledc } = board.pwm;
  const isClock = board.mcu === "esp32" && devices.some(({ kind }) => kind === "Camera");
  return ledc && isClock
    ? { maxChannels: ledc.maxChannels - 1, maxTimers: ledc.maxTimers - 1 }
    : ledc;
}

function checkPool(
  analysis: Analysis,
  users: readonly PwmUser[],
  devices: readonly Device[],
): void {
  const pool = ledcPool(analysis, devices);
  const pooled = users.filter(({ output }) => output.group === "LEDC");
  const isOver = (count: number): boolean =>
    pool !== undefined &&
    (count > pool.maxChannels || timersOf(pooled.slice(0, count)) > pool.maxTimers);
  const extra = pooled.find((_, index) => isOver(index + 1));
  if (pool !== undefined && extra !== undefined) {
    const message = `\`${extra.device.name}\` needs more than the ${pool.maxChannels} PWM channels and ${pool.maxTimers} PWM frequencies of ${analysis.project.board.name}`;
    analysis.reporter.error(extra.node, "PWM_CONFLICT", message);
  }
}

/** The classic AVRs time the steps of a motor with the timer behind some of their PWM pins. */
function checkStepTimer(
  { project: { board }, reporter }: Analysis,
  users: readonly PwmUser[],
  devices: readonly Device[],
): void {
  const stepper = devices.find(({ kind }) => kind === "Stepper");
  const user = users.find(({ output }) => output.group === "T1");
  if (board.hal === "avr" && stepper !== undefined && user !== undefined) {
    const message = `${user.pin.name} needs the timer that \`${stepper.name}\` steps with`;
    reporter.error(user.node, "PWM_CONFLICT", message);
  }
}

/** Checks everything that the PWM hardware of the board cannot do at the same time. */
export function checkPwm(analysis: Analysis, devices: readonly Device[]): void {
  const users = pwmUsers(analysis, devices);
  for (const user of users) {
    checkFrequency(analysis, user);
  }
  for (const [first, second] of pairs(users)) {
    checkGroup(analysis, first, second);
    checkPrescaler(analysis, first, second);
    checkPrescaler(analysis, second, first);
  }
  checkPool(analysis, users, devices);
  checkStepTimer(analysis, users, devices);
}
