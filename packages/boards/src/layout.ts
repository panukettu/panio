import type { PinCapability } from "@0xp/panio/hal";

import type { PinLabel, PinLayout, PinMap } from "./types.ts";

export function range(first: number, last: number): readonly number[] {
  return Array.from({ length: last - first + 1 }, (_, index) => first + index);
}

export function labelPins(
  prefix: string,
  first: number,
  last: number,
  firstNumber = first,
): readonly PinLabel[] {
  return range(first, last).map((id) => ({ id, name: `${prefix}${id - first + firstNumber}` }));
}

function pinsByCapability({
  functions,
  pwm,
  buses: { i2c, spi, uart },
}: PinLayout): ReadonlyMap<PinCapability, readonly number[]> {
  return new Map<PinCapability, readonly number[]>([
    ["gpio", functions.gpio],
    ["pwm", Object.keys(pwm.pins).map(Number)],
    ["adc", functions.adc],
    ["i2c_sda", i2c.flatMap(({ pins }) => pins.i2c_sda)],
    ["i2c_scl", i2c.flatMap(({ pins }) => pins.i2c_scl)],
    ["spi_mosi", spi.flatMap(({ pins }) => pins.spi_mosi)],
    ["spi_miso", spi.flatMap(({ pins }) => pins.spi_miso)],
    ["spi_sck", spi.flatMap(({ pins }) => pins.spi_sck)],
    ["spi_cs", spi.flatMap(({ pins }) => pins.spi_cs)],
    ["uart_tx", uart.flatMap(({ pins }) => pins.uart_tx)],
    ["uart_rx", uart.flatMap(({ pins }) => pins.uart_rx)],
    ["neopixel", functions.neopixel],
    ["led", functions.led],
  ]);
}

export function definePins(layout: PinLayout): PinMap {
  const { inputOnly = [], noPull = [] } = layout;
  const table = [...pinsByCapability(layout)];
  const pins = layout.labels.map(({ id, name }) => ({
    id,
    name,
    capabilities: table.filter(([, ids]) => ids.includes(id)).map(([capability]) => capability),
    ...(inputOnly.includes(id) && { inputOnly: true as const }),
    ...(noPull.includes(id) && { noPull: true as const }),
  }));
  return { pins, buses: layout.buses, pwm: layout.pwm };
}
