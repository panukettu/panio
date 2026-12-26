interface SizedType {
  readonly cType: string;
  readonly width: string;
  readonly range: string;
}

const SIZED_TYPES: ReadonlyMap<string, SizedType> = new Map([
  ["u8", { cType: "uint8_t", width: "1 byte", range: "0 to 255" }],
  ["i8", { cType: "int8_t", width: "1 byte", range: "-128 to 127" }],
  ["u16", { cType: "uint16_t", width: "2 bytes", range: "0 to 65,535" }],
  ["i16", { cType: "int16_t", width: "2 bytes", range: "-32,768 to 32,767" }],
  ["u32", { cType: "uint32_t", width: "4 bytes", range: "0 to 4,294,967,295" }],
  ["i32", { cType: "int32_t", width: "4 bytes", range: "-2,147,483,648 to 2,147,483,647" }],
  ["f32", { cType: "float", width: "4 bytes", range: "±3.4e38, about 7 significant digits" }],
  ["bool", { cType: "bool", width: "1 byte", range: "false or true" }],
]);

const DURATION = "`uint32_t` on the device, 4 bytes, in whole milliseconds rounded up";
const TIMER_RANGE = "`every` and `sleep` accept 1 to 2,147,483,647 ms.";

const UNITS: ReadonlyMap<string, string> = new Map([
  ["us", `**us** microseconds: ${DURATION}. ${TIMER_RANGE}`],
  ["ms", `**ms** milliseconds: ${DURATION}. ${TIMER_RANGE}`],
  ["sec", `**sec** seconds: ${DURATION}. ${TIMER_RANGE}`],
  ["hz", "**hz** hertz: a compile-time constant that configures buses and PWM."],
]);

export function primitiveCard(name: string): string | undefined {
  const type = SIZED_TYPES.get(name);
  return type === undefined
    ? UNITS.get(name)
    : `**${name}** is \`${type.cType}\` on the device: ${type.width}, ${type.range}`;
}
