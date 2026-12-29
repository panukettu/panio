import { expect, test } from "bun:test";

import { createPin, err, hz, ms, ok } from "@0xp/panio/hal";
import { createSimBoard } from "@0xp/panio/hal-sim";
import { AnalogInput, Buzzer, Motor, RotaryEncoder, Servo, Uart, Ultrasonic } from "@0xp/panio/std";

import { createBoard, MockHal } from "./mock-hal.ts";

const { GP4: pwm, GP6: a, GP7: b } = createBoard(new MockHal().hal, 2).pins;

test("AnalogInput averages full-scale ADC samples and returns a unit ratio", async () => {
  const values = [0, 100, 200];
  const adc = new AnalogInput(createPin(26, "GP26", ["adc"]), { samples: 3 });
  adc.attachHal({ ...new MockHal().hal, adc: { read: async () => values.shift() ?? 65535 } });
  expect(await adc.read()).toBe(100);
  expect(await adc.readRatio()).toBe(1);
});

test("AnalogInput drops a partial average across detach and reattach", async () => {
  const adc = new AnalogInput(createPin(26, "GP26", ["adc"]), { samples: 2 });
  const hal = { ...new MockHal().hal, adc: { read: async () => 100 } };
  adc.attachHal(hal);
  const reading = adc.read();
  adc.detachHal();
  adc.attachHal(hal);
  expect(await reading).toBe(0);
});

test("UART mixes bytes with UTF-8 lines across both partial and multi-line reads", async () => {
  const { board, sim } = createSimBoard("pico");
  const uart = new Uart(board.uart0, { tx: sim.pin("GP0"), rx: sim.pin("GP1"), rxBufferSize: 4 });
  uart.attachHal(board.hal);
  sim.injectUartRx(0, Uint8Array.of(42, 0xc3));
  expect(await uart.readByte()).toEqual(ok(42));
  const line = uart.readLine();
  await sim.advance(0);
  sim.injectUartRx(0, Uint8Array.of(0xa9, 13, 10, 65, 10, 10, 66));
  expect(await line).toEqual(ok("é"));
  expect(await uart.readLine()).toEqual(ok("A"));
  expect(await uart.readLine()).toEqual(ok(""));
  expect(await uart.readByte()).toEqual(ok(66));
  sim.dispose();
});

test("UART bounds UTF-8 in bytes, ignores CRLF in the limit and recovers after overflow", async () => {
  const { board, sim } = createSimBoard("pico");
  const uart = new Uart(board.uart0, {
    tx: sim.pin("GP0"),
    rx: sim.pin("GP1"),
    rxBufferSize: 2,
    txBufferSize: 2,
  });
  uart.attachHal(board.hal);
  expect(await uart.write("€")).toEqual(err("buffer_overflow"));
  expect(await uart.write("é")).toEqual(ok(undefined));
  expect(await uart.writeByte(255)).toEqual(ok(undefined));
  expect(sim.snapshot().uarts[0]?.tx).toEqual([0xc3, 0xa9, 255]);
  sim.injectUartRx(0, new TextEncoder().encode("é\r\n12345\nok\n"));
  expect(await uart.readLine()).toEqual(ok("é"));
  expect(await uart.readLine()).toEqual(err("buffer_overflow"));
  expect(await uart.readLine()).toEqual(ok("ok"));
  sim.dispose();
});

test("UART reports an oversized line before LF and resumes at the following line", async () => {
  const { board, sim } = createSimBoard("pico");
  const uart = new Uart(board.uart0, { tx: sim.pin("GP0"), rx: sim.pin("GP1"), rxBufferSize: 2 });
  uart.attachHal(board.hal);
  sim.injectUartRx(0, Uint8Array.of(1, 2, 3));
  const result = uart.readLine();
  await sim.advance(0);
  expect(await Promise.race([result, Promise.resolve(undefined)])).toEqual(err("buffer_overflow"));
  sim.injectUartRx(0, Uint8Array.of(4, 10, 65, 10));
  expect(await uart.readLine()).toEqual(ok("A"));
  sim.dispose();
});

test("UART preserves UTF-8 across all code point widths", async () => {
  const { board, sim } = createSimBoard("pico");
  const uart = new Uart(board.uart0, { tx: sim.pin("GP0"), rx: sim.pin("GP1") });
  uart.attachHal(board.hal);
  const text = "a%\0é€🦊";
  expect(await uart.write(text)).toEqual(ok(undefined));
  const bytes = new TextEncoder().encode(text);
  expect(sim.snapshot().uarts[0]?.tx).toEqual([...bytes]);
  sim.injectUartRx(0, Uint8Array.of(...bytes, 10, 0x80, 65, 10));
  expect(await uart.readLine()).toEqual(ok(text));
  expect(await uart.readLine()).toEqual(ok("�A"));
  sim.dispose();
});

test("UART propagates a framing error mid-line", async () => {
  const { hal } = new MockHal();
  const uart = new Uart(
    { __kind: "uart", id: 0 },
    { tx: createPin(0, "TX", ["uart_tx"]), rx: createPin(1, "RX", ["uart_rx"]) },
  );
  let first = true;
  uart.attachHal({
    ...hal,
    uart: {
      ...hal.uart,
      read: async (_, bytes) => {
        if (!first) return err("framing");
        first = false;
        bytes[0] = 65;
        return ok(1);
      },
    },
  });
  expect(await uart.readLine()).toEqual(err("framing"));
});

test("UART overflows when UTF-8 repair exceeds rxBufferSize and ignores zero-byte reads", async () => {
  const { board, sim } = createSimBoard("pico");
  const uart = new Uart(board.uart0, { tx: sim.pin("GP0"), rx: sim.pin("GP1"), rxBufferSize: 4 });
  uart.attachHal(board.hal);
  sim.injectUartRx(0, Uint8Array.of(0xff, 0xff, 10, 0xff, 65, 10));
  expect(await uart.readLine()).toEqual(err("buffer_overflow"));
  expect(await uart.readLine()).toEqual(ok("\uFFFDA"));
  sim.dispose();

  const { hal } = new MockHal();
  const emptyFirst = new Uart(
    { __kind: "uart", id: 0 },
    { tx: createPin(0, "TX", ["uart_tx"]), rx: createPin(1, "RX", ["uart_rx"]) },
  );
  let calls = 0;
  emptyFirst.attachHal({
    ...hal,
    uart: {
      ...hal.uart,
      read: async (_, bytes) => {
        calls += 1;
        if (calls === 1) return ok(0);
        bytes[0] = 66;
        return ok(1);
      },
    },
  });
  expect(await emptyFirst.readByte()).toEqual(ok(66));
  expect(calls).toBe(2);
});

test("Concurrent UART lines and bytes receive consecutive input in call order", async () => {
  const { board, sim } = createSimBoard("pico");
  const uart = new Uart(board.uart0, { tx: sim.pin("GP0"), rx: sim.pin("GP1"), rxBufferSize: 3 });
  uart.attachHal(board.hal);
  const reads = Promise.all([uart.readLine(), uart.readByte(), uart.readLine()]);
  sim.injectUartRx(0, new TextEncoder().encode("ab\n!cd\n"));
  await sim.advance(0);
  expect(await Promise.race([reads, Promise.resolve(undefined)])).toEqual([
    ok("ab"),
    ok(33),
    ok("cd"),
  ]);
  sim.dispose();
});

test("UART queues complete writes in order while a read waits for input", async () => {
  const { board, sim } = createSimBoard("pico");
  const uart = new Uart(board.uart0, { tx: sim.pin("GP0"), rx: sim.pin("GP1") });
  const { hal } = board;
  uart.attachHal({
    ...hal,
    uart: {
      ...hal.uart,
      write: async (bus, bytes) => {
        await hal.clock.sleep(ms(bytes.length));
        await hal.uart.write(bus, bytes);
      },
    },
  });
  const read = uart.readByte();
  const writes = Promise.all([uart.write("AB"), uart.writeByte(33), uart.write("C")]);
  await sim.advance(4);
  expect(sim.snapshot().uarts[0]?.tx).toEqual([65, 66, 33, 67]);
  expect(await writes).toEqual([ok(undefined), ok(undefined), ok(undefined)]);
  sim.injectUartRx(0, Uint8Array.of(42));
  expect(await read).toEqual(ok(42));
  sim.dispose();
});

test("Detached UART reads cannot take input from the next session on the same port", async () => {
  const { board, sim } = createSimBoard("pico");
  const uart = new Uart(board.uart0, { tx: sim.pin("GP0"), rx: sim.pin("GP1") });
  uart.attachHal(board.hal);
  const stale = Promise.all([uart.readLine(), uart.readByte()]);
  sim.injectUartRx(0, Uint8Array.of(65));
  await sim.advance(0);
  uart.detachHal();
  await sim.advance(0);
  expect(await Promise.race([stale, Promise.resolve(undefined)])).toEqual([
    err("framing"),
    err("framing"),
  ]);
  uart.attachHal(board.hal);
  const fresh = uart.readLine();
  await sim.advance(0);
  sim.injectUartRx(0, Uint8Array.of(66, 10));
  await sim.advance(0);
  expect(await Promise.race([fresh, Promise.resolve(undefined)])).toEqual(ok("B"));
  sim.dispose();
});

test("UART readByte fails with framing when a zero-byte read finishes in the same turn as detach", async () => {
  const { board, sim } = createSimBoard("pico");
  const uart = new Uart(board.uart0, { tx: sim.pin("GP0"), rx: sim.pin("GP1") });
  let calls = 0;
  let finishRead:
    | ((result: typeof ok extends never ? never : ReturnType<typeof ok<number>>) => void)
    | undefined;
  uart.attachHal({
    ...board.hal,
    uart: {
      ...board.hal.uart,
      read: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise((resolve) => {
            finishRead = resolve;
          });
        }
        return new Promise(() => undefined);
      },
    },
  });
  const reading = uart.readByte();
  await sim.advance(0);
  finishRead?.(ok(0));
  uart.detachHal();
  await sim.advance(0);
  expect(await Promise.race([reading, Promise.resolve(undefined)])).toEqual(err("framing"));
  expect(calls).toBe(1);
  sim.dispose();
});

test("Servo first pulses on write, clamps both units and reattaches after detach", () => {
  const mock = new MockHal();
  const servo = new Servo(pwm, { minUs: 1000, maxUs: 2000, rangeDeg: 90 });
  servo.attachHal(mock.hal);
  expect(mock.pwmFrequencies.size).toBe(0);
  servo.write(45);
  expect(mock.pwmFrequencies.get(pwm.id)).toBe(50);
  expect(mock.pwmDuties.get(pwm.id)).toBe(0.075);
  servo.write(180);
  expect(mock.pwmDuties.get(pwm.id)).toBe(0.1);
  servo.write(-5);
  expect(mock.pwmDuties.get(pwm.id)).toBe(0.05);
  servo.detach();
  expect(mock.pwmFrequencies.has(pwm.id)).toBe(false);
  servo.writeUs(25000);
  expect(mock.pwmFrequencies.get(pwm.id)).toBe(50);
  expect(mock.pwmDuties.get(pwm.id)).toBe(1);
});

function bridge(mock: MockHal) {
  return [mock.level(a), mock.level(b), mock.pwmDuties.get(pwm.id)];
}

test("Motor drives an inverted bridge, clamps, brakes and coasts", () => {
  const mock = new MockHal();
  const motor = new Motor(pwm, { in1: a, in2: b, inverted: true, pwmFrequency: hz(2000) });
  motor.attachHal(mock.hal);
  expect(mock.pwmFrequencies.get(pwm.id)).toBe(2000);
  expect(bridge(mock)).toEqual([false, false, 0]);
  motor.drive(0.25);
  expect(bridge(mock)).toEqual([false, true, 0.25]);
  motor.drive(-2);
  expect(bridge(mock)).toEqual([true, false, 1]);
  motor.drive(0);
  expect(bridge(mock)).toEqual([false, false, 0]);
  motor.brake();
  expect(bridge(mock)).toEqual([true, true, 1]);
  motor.coast();
  expect(bridge(mock)).toEqual([false, false, 0]);
});

test("Buzzer volume peaks at half duty and beep stops at the deadline", async () => {
  const mock = new MockHal();
  const buzzer = new Buzzer(pwm, { volume: 0.5 });
  buzzer.attachHal(mock.hal);
  const beep = buzzer.beep(440, ms(5));
  await mock.advance(4);
  expect(mock.pwmFrequencies.get(pwm.id)).toBe(440);
  expect(mock.pwmDuties.get(pwm.id)).toBe(0.25);
  await mock.advance(1);
  await beep;
  expect(mock.pwmFrequencies.size).toBe(0);
  const loud = new Buzzer(pwm);
  loud.attachHal(mock.hal);
  loud.tone(880);
  expect(mock.pwmDuties.get(pwm.id)).toBe(0.5);
  loud.tone(0);
  expect(mock.pwmFrequencies.size).toBe(0);
});

test("A beep deadline cannot silence a newer tone", async () => {
  const mock = new MockHal();
  const buzzer = new Buzzer(pwm);
  buzzer.attachHal(mock.hal);
  const beep = buzzer.beep(440, ms(5));
  buzzer.tone(880);
  await mock.advance(5);
  await beep;
  expect(mock.pwmFrequencies.get(pwm.id)).toBe(880);
});

test("An old beep cannot stop a pin reused after detach", async () => {
  const mock = new MockHal();
  const buzzer = new Buzzer(pwm);
  buzzer.attachHal(mock.hal);
  const beep = buzzer.beep(440, ms(5));
  buzzer.detachHal();
  buzzer.attachHal(mock.hal);
  mock.hal.pwm.configure(pwm, hz(50));
  await mock.advance(5);
  await beep;
  expect(mock.pwmFrequencies.get(pwm.id)).toBe(50);
});

test("Encoder uses sampled edge payloads, cancels bounce, reverses and unsubscribes", async () => {
  const mock = new MockHal();
  const encoder = new RotaryEncoder(a, b);
  const reverse = new RotaryEncoder(a, b, { reversed: true, stepsPerDetent: 2 });
  const turns: number[] = [];
  encoder.turn.subscribe((delta) => {
    turns.push(delta);
  });
  const hal = { ...mock.hal, gpio: { ...mock.hal.gpio, read: () => true } };
  encoder.attachHal(hal);
  reverse.attachHal(hal);
  for (const pin of [a, a, a, b, a, b]) {
    await mock.drive(pin, !mock.level(pin));
  }
  expect(turns).toEqual([1]);
  expect(encoder.position()).toBe(1);
  expect(reverse.position()).toBe(-2);
  reverse.reset();
  reverse.detachHal();
  for (const pin of [b, a, b, a]) {
    await mock.drive(pin, !mock.level(pin));
  }
  expect(turns).toEqual([1, -1]);
  expect(encoder.position()).toBe(0);
  expect(reverse.position()).toBe(0);
});

test("Reattaching an encoder releases both inputs on the previous board", async () => {
  const first = new MockHal();
  const encoder = new RotaryEncoder(a, b);
  encoder.attachHal(first.hal);
  encoder.attachHal(new MockHal().hal);
  for (const pin of [a, b, a, b]) {
    await first.drive(pin, !first.level(pin));
  }
  expect(encoder.position()).toBe(0);
});

test("Detaching during an ultrasonic trigger drives it low and skips the echo", async () => {
  const mock = new MockHal();
  const sensor = new Ultrasonic(a, b);
  sensor.attachHal(mock.hal);
  const reading = sensor.read();
  sensor.detachHal();
  expect(mock.level(a)).toBe(false);
  sensor.attachHal(mock.hal);
  await mock.advance(0.01);
  expect(await Promise.race([reading, Promise.resolve(undefined)])).toEqual(err("timeout"));
});

test("Detaching while waiting for an echo unsubscribes and finishes the read immediately", async () => {
  const mock = new MockHal();
  const sensor = new Ultrasonic(a, b);
  let listening = false;
  const echo = mock.hal.gpio.edge(b, "both");
  sensor.attachHal({
    ...mock.hal,
    gpio: {
      ...mock.hal.gpio,
      edge: () => ({
        ...echo,
        subscribe: (handler) => {
          listening = true;
          const unsubscribe = echo.subscribe(handler);
          return () => {
            listening = false;
            unsubscribe();
          };
        },
      }),
    },
  });
  const reading = sensor.read();
  await mock.advance(0.01);
  expect(listening).toBe(true);
  sensor.detachHal();
  expect(listening).toBe(false);
  await mock.advance(0);
  expect(await Promise.race([reading, Promise.resolve(undefined)])).toEqual(err("timeout"));
});

test("Ultrasonic pulses for 10 µs and measures echo across a clock wrap", async () => {
  const mock = new MockHal(4294967);
  const sensor = new Ultrasonic(a, b);
  sensor.attachHal(mock.hal);
  const distance = sensor.read();
  expect(mock.level(a)).toBe(true);
  await mock.advance(0.01);
  expect(mock.level(a)).toBe(false);
  await mock.advance(0.1);
  await mock.drive(b, true);
  await mock.advance(0.58);
  await mock.drive(b, false);
  expect(await distance).toEqual(ok(10));
});

test("Ultrasonic times out when an echo pulse exceeds maxDistanceCm", async () => {
  const mock = new MockHal();
  const sensor = new Ultrasonic(a, b, { maxDistanceCm: 10 });
  sensor.attachHal(mock.hal);
  const distance = sensor.read();
  await mock.advance(0.01);
  await mock.drive(b, true);
  await mock.advance(0.6);
  await mock.drive(b, false);
  expect(await distance).toEqual(err("timeout"));
});

test.each([true, false])(
  "Ultrasonic times out with a stepped clock, echo rose = %p",
  async (rise) => {
    const { board, sim } = createSimBoard("pico");
    const sensor = new Ultrasonic(sim.pin("GP6"), sim.pin("GP7"), { maxDistanceCm: 10 });
    sensor.attachHal(board.hal);
    const result = sensor.read();
    await sim.advanceUs(10);
    if (rise) sim.setPin("GP7", true);
    await sim.advanceUs(2580);
    expect(await result).toEqual(err("timeout"));
    sim.dispose();
  },
);

test("Ultrasonic captures an echo triggered by the end of the pulse", async () => {
  const { board, sim } = createSimBoard("pico");
  const trigger = sim.pin("GP6");
  const echo = sim.pin("GP7");
  const sensor = new Ultrasonic(trigger, echo);
  sensor.attachHal(board.hal);
  sim.subscribe((event) => {
    if (event.type === "pin_change" && event.pinId === trigger.id && !event.level) {
      sim.pulsePin(echo, true, 1.16);
    }
  });
  const result = sensor.read();
  await sim.advance(26);
  expect(await result).toEqual(ok(20));
  sim.dispose();
});
