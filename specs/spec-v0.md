# panio v0 Specification

## 1. v0 Objective

Write, typecheck, build, flash and monitor event-driven panio TypeScript projects from **VS Code and the CLI** across all three MCU families. The toolchain requires neither Python nor Arduino Core. The VS Code extension is optional.

---

## 2. Target Board Matrix

`#boards` models 24 boards across 3 C11 HALs. Phase 1 covers one board per family.

| Phase          | Board ID               | MCU / Arch             | SRAM   | Flash | HAL         | Flash Protocol      |
| -------------- | ---------------------- | ---------------------- | ------ | ----- | ----------- | ------------------- |
| **P1 (Slice)** | `pico`                 | RP2040 (Cortex-M0+)    | 264 KB | 2 MB  | `hal-rp2`   | UF2 / PICOBOOT      |
| **P1 (Slice)** | `esp32-c3`             | ESP32-C3 (RISC-V)      | 400 KB | 4 MB  | `hal-esp32` | `espflash`          |
| **P1 (Slice)** | `arduino-nano`         | ATmega328P (AVR)       | 2 KB   | 32 KB | `hal-avr`   | STK500v1            |
| **P2**         | `picow`                | RP2040 + CYW43         | 264 KB | 2 MB  | `hal-rp2`   | UF2 / PICOBOOT      |
| **P2**         | `pico2`                | RP2350 (Cortex-M33)    | 520 KB | 4 MB  | `hal-rp2`   | UF2 / PICOBOOT      |
| **P2**         | `pico2w`               | RP2350 + CYW43         | 520 KB | 4 MB  | `hal-rp2`   | UF2 / PICOBOOT      |
| **P2**         | `esp32-s3`             | ESP32-S3 (Xtensa LX7)  | 512 KB | 8 MB  | `hal-esp32` | `espflash`          |
| **P2**         | `esp32-c6`             | ESP32-C6 (RISC-V)      | 512 KB | 4 MB  | `hal-esp32` | `espflash`          |
| **P2**         | `esp32-c5`             | ESP32-C5 (RISC-V)      | 384 KB | 4 MB  | `hal-esp32` | `espflash`          |
| **P2**         | `arduino-micro`        | ATmega32U4 (AVR)       | 2.5 KB | 32 KB | `hal-avr`   | AVR109 (1200-touch) |
| **P2**         | `arduino-uno-v2`       | ATmega4809 (megaAVR)   | 6 KB   | 48 KB | `hal-avr`   | UPDI / jtag2updi    |
| **P2**         | `esp32`                | ESP32-WROOM-32 (LX6)   | 320 KB | 4 MB  | `hal-esp32` | `espflash`          |
| **P2**         | `m5stickc-plus2`       | ESP32-PICO-V3-02 (LX6) | 320 KB | 8 MB  | `hal-esp32` | `espflash`          |
| **P2**         | `esp32-c3-supermini`   | ESP32-C3 (RISC-V)      | 400 KB | 4 MB  | `hal-esp32` | `espflash`          |
| **P2**         | `esp32-c3-oled`        | ESP32-C3 (RISC-V)      | 400 KB | 4 MB  | `hal-esp32` | `espflash`          |
| **P2**         | `esp32-c6-supermini`   | ESP32-C6 (RISC-V)      | 512 KB | 4 MB  | `hal-esp32` | `espflash`          |
| **P2**         | `xiao-esp32-s3`        | ESP32-S3 (Xtensa LX7)  | 512 KB | 8 MB  | `hal-esp32` | `espflash`          |
| **P2**         | `esp32-s3-n16r8`       | ESP32-S3 (Xtensa LX7)  | 512 KB | 16 MB | `hal-esp32` | `espflash`          |
| **P2**         | `esp32-s3-supermini`   | ESP32-S3 (Xtensa LX7)  | 512 KB | 4 MB  | `hal-esp32` | `espflash`          |
| **P2**         | `pico-lipo`            | RP2040 (Cortex-M0+)    | 264 KB | 16 MB | `hal-rp2`   | UF2 / PICOBOOT      |
| **P2**         | `maker-pi-pico-mini-w` | RP2040 + CYW43         | 264 KB | 2 MB  | `hal-rp2`   | UF2 / PICOBOOT      |
| **P2**         | `feather-rp2040`       | RP2040 (Cortex-M0+)    | 264 KB | 8 MB  | `hal-rp2`   | UF2 / PICOBOOT      |
| **P2**         | `beetle-rp2350`        | RP2350 (Cortex-M33)    | 520 KB | 2 MB  | `hal-rp2`   | UF2 / PICOBOOT      |
| **P2**         | `ws-rp2040-round`      | RP2040 (Cortex-M0+)    | 264 KB | 2 MB  | `hal-rp2`   | UF2 / PICOBOOT      |

All ESP32 and CYW43 boards support Wi-Fi and HTTP. Of these, `esp32` and `m5stickc-plus2` lack a NimBLE host in the pinned SDK. The other 13 wireless boards support BLE. The simulator follows the same capabilities. Zigbee, Thread and OTA flashing are deferred to v1.

On both LX6 boards, exposed GPIO34–39 accept inputs without internal pulls. Use external resistors where needed. The M5StickC Plus2 reserves GPIO4 for battery power hold and has 2 MiB of PSRAM outside the SRAM budget. Its ST7789 starter uses the onboard 135×240 panel. The `esp32` starter assumes an external panel of the same size on `SCK`, `MOSI`, `SS` and GPIO21 (DC).

---

## 3. Developer Experience (VS Code + Project Format)

### Project Layout

```
my-project/
├── package.json
├── panio.config.ts        # or panio.config.json
├── tsconfig.json          # extends @0xp/panio/tsconfig.base.json
├── .panio/
│   └── board.d.ts         # auto-generated from active board in panio.config
├── src/
│   └── main.ts
└── test/
    └── main.test.ts       # example simulator test run with `bun test`
```

### Configuration (`panio.config.ts` or `panio.config.json`)

```ts
import { defineConfig } from "@0xp/panio";

export default defineConfig({
  board: "pico",
  entry: "src/main.ts", // must be in src/
  serial: { baud: 115200 },
  // optional multi-board targets for `panio build --board esp32-c3`
  targets: ["pico", "esp32-c3", "arduino-nano"],
});
```

The heap is off by default. Set `memory.heap` to a positive integer in bytes to enable reference-counted arrays and strings on core 0. Only firmware that allocates reserves the region in SRAM (§5).

### Example User App (`src/main.ts` — Declarative `Program`, No `loop()`)

```ts
import { board } from "@0xp/panio/board";
import { Program, log, ms, sleep } from "@0xp/panio/std/core";
import { SSD1306 } from "@0xp/panio/std/drivers/ssd1306";
import { Button } from "@0xp/panio/std/input";
import { Led } from "@0xp/panio/std/led";

const program = new Program(board, {
  state: {
    ledOn: false,
    blinking: true,
  },
  devices: {
    oled: new SSD1306(board.i2c0, {
      sda: board.pins.GP4,
      scl: board.pins.GP5,
      width: 128,
      height: 64,
    }),
    btn: new Button(board.pins.GP15, { pull: "up", debounceMs: 25 }),
    led: new Led(board.pins.LED),
  },
});

program.on(program.devices.btn.press, () => {
  program.state.blinking = !program.state.blinking;
  log("toggled");
});

program.every(ms(500), () => {
  if (program.state.blinking) {
    program.state.ledOn = !program.state.ledOn;
  }
});

program.watch("ledOn", (ledOn) => {
  if (ledOn) program.devices.led.on();
  else program.devices.led.off();
});

program.spawn(async () => {
  const { oled } = program.devices;
  await oled.init();
  oled.canvas.clear();
  oled.canvas.text(8, 28, "Hello world!");
  await oled.flush();
  await sleep(ms(100));
});
```

On RP2 and dual-core Xtensa boards, `.panio/board.d.ts` also exposes `program.spawn1(async () => { ... })`.

### VS Code Integration (v0)

- TypeScript uses `tsconfig.json` and `.panio/board.d.ts` for pin completion, capability errors, hover docs and go-to-definition. `panio init`, `check` and `build` refresh the board declarations.
- `panio check` and `panio build` emit clickable `file:line:col` diagnostics.
- The optional extension in `editors/vscode/` checks on save by default, shows diagnostics and SRAM use, and provides board and port pickers, tasks, build, flash, monitor, dev and simulator commands.
- Its native VS Code providers (compatible with TypeScript 7) rank pins by bus signal, add board/bus/pin/primitive hovers, and report unsupported syntax while typing. `bun run build:vscode` builds it from the repository root.

### Core API (`@0xp/panio`)

- `check()` accepts `CheckOptions.virtualFiles`, a map of project-relative paths to unsaved source text for one check.
- `check()` and `build()` expose `CheckResult.memory` and `CheckResult.report` when analysis completes, even if the program exceeds SRAM. The `ProgramReport` summarizes active cores, radio features, devices and pins, channels, maximum executor slots needed per core and SRAM use.
- `listPorts(board?, options?)` returns the flasher result for all detected ports or those matching one board.

---

## 4. CLI Commands (v0)

| Command                                                  | Behavior                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `panio init [name] [--board <id>] [--template <id>]`     | Scaffolds project (`package.json` with scripts, `panio.config.ts`, `tsconfig.json`, `src/main.ts`, `test/main.test.ts`, `.panio/board.d.ts`) and installs `@0xp/panio`. Prompts interactively for missing name, boards and template (`empty`, `blinker`, `button`, `ssd1306`, `st7789`); default board: `pico`, default template: `blinker`; existing files are kept. |
| `panio boards [id]`                                      | Lists supported boards or prints detailed pinout/capabilities for one board.                                                                                                                                                                                                                                                                                          |
| `panio ports [--board <id>]`                             | Lists serial ports and UF2 volumes with board hints. Works outside a project.                                                                                                                                                                                                                                                                                         |
| `panio check [--board <id>]`                             | Validates panio TS subset, generates `.panio/board.d.ts`, reports static SRAM estimate and where each array lives (no GCC required).                                                                                                                                                                                                                                  |
| `panio build [--board <id>]`                             | Transpiles TS → C11, compiles `app.c`, links cached HAL `.a`, outputs firmware + exact SRAM/Flash usage table.                                                                                                                                                                                                                                                        |
| `panio flash [--board <id>] [--port <p>] [--force]`      | Builds if stale (always with `--force`), auto-detects connected board, flashes via Rust flasher.                                                                                                                                                                                                                                                                      |
| `panio monitor [--board <id>] [--port <p>] [--baud <n>]` | Streams serial logs with UTC timestamps and clean auto-reconnect across resets.                                                                                                                                                                                                                                                                                       |
| `panio dev [--board <id>] [--port <p>]`                  | Watches `src/` + config → incremental build → flash → serial monitor.                                                                                                                                                                                                                                                                                                 |
| `panio doctor [--board <id>] [--install]`                | Checks required GCC toolchains, SDK archives and the flasher for configured boards (all boards outside a project). `--install` downloads missing toolchains and SDKs, not the flasher binary, and requires a project config or `--board`.                                                                                                                             |

- Every command except `boards` and `ports` takes `--dir <path>` and defaults to the working directory.
- Global flags, before or after the command: `--json`, `-h` / `--help`, `-v` / `--version`.
- `--json` prints one JSON object per line on stdout. Project commands emit `PanioEvent`s. `boards` prints one `BoardManifest` per board. `ports` prints one `{ "type": "ports", "ports": [...] }` record, even when the list is empty.
- Failures emit `{ "type": "error", "code", "message" }` with `INVALID_ARGS` for wrong usage. Compile failures use the `diagnostics` event alone. `--help` and `--version` print `{ "type": "help", "text" }` and `{ "type": "version", "version" }`.
- Exit codes: `0` success, `1` failure, `2` wrong usage. Ctrl-C ends `monitor` and `dev` with `0` and interrupts every other command.

---

## 5. Compiler v0 Feature Set

**Included in v0**

- Typechecking & subset enforcement with source-mapped error diagnostics.
- Declarative `new Program(board, { state, devices })` lowers to flat state, one dirty bit per watched field and static devices. The compiler checks pin collisions, bus wiring, I2C addresses and cross-core peripheral ownership.
- The compiler checks `Servo`, `Buzzer`, `Motor` and `Led.setBrightness` against `board.pwm`. Missing PWM outputs, incompatible frequencies, channel or prescaler conflicts and exhausted LEDC resources give `PWM_CONFLICT`.
- Sized primitives (`u8`..`i32`, `f32`, `bool`), duration and frequency helpers (`us`, `ms`, `sec`, `hz`), structs, discriminated unions narrowed by `if` and `switch`, `Result<T, E>` and flash-resident string literals.
- `Channel<T, N>` supports `send`, `recv`, `trySend`, `tryRecv`, `length`, `isFull()` and `isEmpty()`. The three queries use `panio_channel_len`.
- `Math` support includes `exp`, `log`, `log10`, `asin`, `acos`, `atan`, `hypot`, `sign` and `random`.
- Plain `T[]` replaces `FixedArray`. Arrays support `for...of` and spread. Constant `readonly` literals stay in flash. Optional values support `??` and `?.`, including on array reads.
- `push`, `pop`, `shift`, `unshift`, `splice` and `xs.length = 0` change length. The compiler infers capacity from loops, length checks and calls. Without a heap, unbounded growth gives `ARRAY_UNBOUNDED`. Exceeding static capacity at runtime logs the source location and calls `panio_hal_reset()`.
- Arrays work as parameters and in `program.state` with `program.watch(...)`. Read methods include `at`, `forEach`, `find`, `findIndex`, `some`, `every`, `includes`, `indexOf` and `reduce`. Callbacks can be inline or named.
- `map`, `filter`, `slice`, `concat` and functions can return new arrays in caller-provided storage. `fill`, `reverse` and `sort` with a comparator mutate the array. Static state replacement reports `ARRAY_REPLACED` if an alias can still use the old value.
- `memory.heap` enables growth without a compile-time bound, `let` and conditional arrays, functions that choose between arrays, and state replacements that keep the old array alive. Arrays have at most 32,767 elements, including on the heap.
- Nested arrays and array fields in structs or unions require `memory.heap`. Runtime strings built with templates, `+`, `+=` or `join` need a heap only when kept. `log` can stream them directly.
- The compiler uses ring buffers for eligible `shift()` queues, fuses `filter(f).length` into a count, runs `map`, `filter` and `slice` in place on compatible temporaries or uniquely held heap arrays, and pools static local buffers in per-core C `union`s.
- `Bytes<N>` and `FixedString<N>` typecheck but have no firmware lowering.
- Static module bundling across `src/` with compiler intrinsics for `@0xp/panio/hal`, `@0xp/panio/std` and its supported subpaths.
- `async function` / `await` lowering to flat C11 `switch (state)` frames.
- `program.spawn(...)`, `program.spawn1(...)` (dual-core boards with automatic `_Atomic` state promotion), `program.on(event, ...)`, `program.watch(key, ...)`, `program.every(duration, ...)`, `sleep(duration)`.
- The SRAM check includes the heap region when used and a 256 B stack margin on AVR.

**Deferred Past v0**

- `select()` / `race()` multi-future combinators (v0.2).
- Closures capturing mutable outer state across tasks.
- Arbitrary user-defined generic classes/functions beyond built-in fixed containers.
- Source-level DWARF/SWD debugger integration.

---

## 6. HAL & Stdlib v0 Scope

### HAL Primitives (All 3 C11 HALs)

- `clock`: `nowMs()`, `nowUs()`, `sleep(duration)`
- `gpio` supports inputs, outputs, pull resistors and edge IRQs (`rise`/`fall`/`both`). C11 edge events carry the pin level and low 16 bits of the microsecond timestamp.
- `pwm` supports frequency, duty (`u16` or `0..1` `f32`) and `stop`.
- `adc` reads one channel asynchronously and scales the sample to `0..65535`.
- `i2c`: async master `write`, `read`, `writeRead`
- `spi`: async master `write`, `transfer` (DMA on RP2/ESP32, IRQ on AVR)
- `uart`: async `write`/`read` + `log(...)`
- `neopixel`: raw RGB/RGBW buffer write (PIO on RP2, RMT on ESP32, cycle-timed C/asm on AVR)

The board matrix in §2 determines which radio APIs are available.

- `wifi`: async station `connect` / `disconnect`, `rssi`, `ip`, link events, async HTTP GET/POST (HTTPS on ESP32 only)
- `ble`: GATT server with a static characteristic table, `startAdvertising` / `stopAdvertising`, notifications, link and write events

### Portable Stdlib (`@0xp/panio/std`)

Use named imports from `@0xp/panio/std` or its exported subpaths, e.g. `@0xp/panio/std/motor` and `@0xp/panio/std/drivers/mpu6050`.

| Subpath       | API                                                                                                                                                                                             |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/core`       | `Program`, `Channel<T, N>`, `us`, `ms`, `sec`, `hz`, `sleep`, `now` (ms), `nowUs` (µs), `clamp`, `mapRange`, `log`, `Result`, `ok`, `err`, `isOk`, `isErr`. `timeout` has no firmware lowering. |
| `/input`      | `Button` (debounced `press`, `release`, `change`, `longPress`), `RotaryEncoder` (`turn` event, `position`, `reset`)                                                                             |
| `/led`        | `Led` (on/off/toggle/PWM brightness), `NeoPixel<N>` (RGB/HSV helpers)                                                                                                                           |
| `/analog`     | `AnalogInput` (`read`, `readRatio`, optional sample averaging)                                                                                                                                  |
| `/uart`       | `Uart` (`write`, `writeByte`, `readByte`, `readLine`)                                                                                                                                           |
| `/motor`      | `Servo` (`write`, `writeUs`, `detach`), `Motor` (`drive`, `brake`, `coast`)                                                                                                                     |
| `/buzzer`     | `Buzzer` (`tone`, `off`, async `beep`)                                                                                                                                                          |
| `/ultrasonic` | `Ultrasonic` (`read` returns distance in cm or `timeout`)                                                                                                                                       |
| `/wifi`       | `Wifi` (`connect`, `disconnect`, `isConnected`, `rssi`, `ip`, `httpGet`, `httpPost`, `connected` / `disconnected` events)                                                                       |
| `/ble`        | `Ble` (`startAdvertising`, `stopAdvertising`, `isConnected`, link events, typed `chars.<name>` with `get`, `set` and a `write` event)                                                           |
| `/gfx`        | `Canvas<W, H, Format>` (`mono1`, `rgb565`) with pixel, line, rectangle, circle, text and blit operations, built-in 5×7 font and `rgb565` helper                                                 |

On AVR, `Uart.readLine()` can return an unmanaged `PANIO_STR_RAM` view of the reusable line buffer. Managed strings copy received text to the reference-counted heap.

### Display and I2C Drivers

| Subpath under `@0xp/panio/std` | Device                                             | Model in `@0xp/panio/hal-sim` |
| ------------------------------ | -------------------------------------------------- | ----------------------------- |
| `/drivers/ssd1306`             | `SSD1306` I2C monochrome OLED (`mono1`)            | `VirtualSSD1306`              |
| `/drivers/st7789`              | `ST7789` SPI color TFT (`rgb565`)                  | `VirtualST7789`               |
| `/drivers/bme280`              | `BME280` temperature, humidity and pressure        | `VirtualBME280`               |
| `/drivers/mpu6050`             | `MPU6050` accelerometer, gyroscope and temperature | `VirtualMPU6050`              |
| `/drivers/ds3231`              | `DS3231` real-time clock (`read`, `set`)           | `VirtualDS3231`               |
| `/drivers/ina219`              | `INA219` bus and shunt voltage, current and power  | `VirtualINA219`               |
| `/drivers/ads1115`             | `ADS1115` four-channel ADC (`read` in volts)       | `VirtualADS1115`              |
| `/drivers/pca9685`             | `PCA9685` 16-channel PWM (`setDuty`, `setPulseUs`) | `VirtualPCA9685`              |

`SimController` can attach models explicitly with `attachI2c` or `attachSpi`. The browser workbench (`panio-sim` or `bun run sim`) uses `AutoDevices` to recognize drivers from bus traffic.

---

## 7. Explicitly Out of Scope for v0 (Planned for v1+)

- Electrobun 2 desktop IDE / pinout inspector / visual profiler.
- Zigbee, Thread and OTA flashing.
- SWD/JTAG step debugging (`probe-rs`).

---

## 8. v0 Exit Criteria

1. **Vertical slice proven across all 3 HALs**: Same `src/main.ts` (concurrent blink + debounced button + serial log) builds, flashes, and runs unmodified on `pico`, `esp32-c3`, and `arduino-nano` (changing only `board` + pin constants).
2. **Real peripheral proof**: `SSD1306` (I2C + `gfx`) and `ST7789` (SPI DMA + `gfx`) + `NeoPixel` demo runs smoothly with concurrent async button input and zero missed presses.
3. **AVR footprint**: `arduino-nano` blink + button + UART log compiles to **< 1,024 B SRAM** (< 50% of ATmega328P) and **< 8 KB flash**.
4. **Incremental rebuild speed**: Editing `src/main.ts` and rebuilding against cached HAL `.a` completes in **< 1.5 s** on macOS.
5. **Zero Python**: Clean machine without `python` / `python3` in `PATH` completes `panio doctor`, `panio build`, `panio flash`, and `panio monitor`.
6. **All 24 boards passing build + flash smoke test** by end of Phase 2.
