# Panio v0 Specification

## 1. v0 Objective

Enable authoring, typechecking, building, flashing, and monitoring event-driven (no-`loop()`) Panio TypeScript projects from **VS Code + terminal CLI** across all 3 MCU families — with **zero Python**, **zero Arduino Core**, and **zero custom VS Code extension required**.

---

## 2. Target Board Matrix

All 11 boards are modeled in `#boards` across 3 C11 HALs. Bring-up is split into two phases so the full pipeline is proven end-to-end before expanding variants.

| Phase          | Board ID         | MCU / Arch            | SRAM   | Flash | HAL         | Flash Protocol      |
| -------------- | ---------------- | --------------------- | ------ | ----- | ----------- | ------------------- |
| **P1 (Slice)** | `pico`           | RP2040 (Cortex-M0+)   | 264 KB | 2 MB  | `hal-rp2`   | UF2 / PICOBOOT      |
| **P1 (Slice)** | `esp32-c3`       | ESP32-C3 (RISC-V)     | 400 KB | 4 MB  | `hal-esp32` | `espflash`          |
| **P1 (Slice)** | `arduino-nano`   | ATmega328P (AVR)      | 2 KB   | 32 KB | `hal-avr`   | STK500v1            |
| **P2**         | `picow`          | RP2040 + CYW43        | 264 KB | 2 MB  | `hal-rp2`   | UF2 / PICOBOOT      |
| **P2**         | `pico2`          | RP2350 (Cortex-M33)   | 520 KB | 4 MB  | `hal-rp2`   | UF2 / PICOBOOT      |
| **P2**         | `pico2w`         | RP2350 + CYW43        | 520 KB | 4 MB  | `hal-rp2`   | UF2 / PICOBOOT      |
| **P2**         | `esp32-s3`       | ESP32-S3 (Xtensa LX7) | 512 KB | 8 MB  | `hal-esp32` | `espflash`          |
| **P2**         | `esp32-c6`       | ESP32-C6 (RISC-V)     | 512 KB | 4 MB  | `hal-esp32` | `espflash`          |
| **P2**         | `esp32-c5`       | ESP32-C5 (RISC-V)     | 384 KB | 4 MB  | `hal-esp32` | `espflash`          |
| **P2**         | `arduino-micro`  | ATmega32U4 (AVR)      | 2.5 KB | 32 KB | `hal-avr`   | AVR109 (1200-touch) |
| **P2**         | `arduino-uno-v2` | ATmega4809 (megaAVR)  | 6 KB   | 48 KB | `hal-avr`   | UPDI / jtag2updi    |

_Wi-Fi and BLE are implemented on all 6 wireless boards (`picow`, `pico2w`, `esp32-s3`, `esp32-c3`, `esp32-c6`, `esp32-c5`) and in the simulator. Zigbee, Thread and OTA flashing are deferred to v1._

---

## 3. Developer Experience (VS Code + Project Format)

### Project Layout

```
my-project/
├── panio.config.ts        # or panio.config.json
├── tsconfig.json          # extends @0xp/panio/tsconfig.base.json
├── .panio/
│   └── board.d.ts         # auto-generated from active board in panio.config
└── src/
    └── main.ts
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

Optional: `memory: { heap: <bytes> }` reserves a heap on every target for arrays whose length `#compiler` cannot limit, `let` arrays, `cond ? a : b`, arrays inside arrays and objects, and strings that the program builds and keeps (see `specs/architecture.md` §3 Arrays and Strings). There is no heap by default.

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

_(On dual-core boards — `pico`, `picow`, `pico2`, `pico2w`, `esp32-s3` — `program.spawn1(async () => { ... })` is also available and type-gated by `.panio/board.d.ts`.)_

### VS Code Integration (v0)

- Standard TypeScript LSP handles autocomplete, pin capability type errors, hover docs, and go-to-definition via `tsconfig.json` + `.panio/board.d.ts`.
- Running `panio check` or `panio build` emits VS Code-clickable `file:line:col` diagnostics for subset rules (e.g. disallowed dynamic alloc, recursion in `async`, SRAM overflow).

---

## 4. CLI Commands (v0)

| Command                                                  | Behavior                                                                                                                                                                                                                                  |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `panio init [board]`                                     | Scaffolds project (`panio.config.ts`, `tsconfig.json`, `src/main.ts`, `.panio/board.d.ts`). Default board: `pico`; existing files are kept.                                                                                               |
| `panio boards [id]`                                      | Lists supported boards or prints detailed pinout/capabilities for one board.                                                                                                                                                              |
| `panio check [--board <id>]`                             | Validates Panio TS subset, generates `.panio/board.d.ts`, reports static SRAM estimate and where each array lives (no GCC required).                                                                                                      |
| `panio build [--board <id>]`                             | Transpiles TS → C11, compiles `app.c`, links cached HAL `.a`, outputs firmware + exact SRAM/Flash usage table.                                                                                                                            |
| `panio flash [--board <id>] [--port <p>] [--force]`      | Builds if stale (always with `--force`), auto-detects connected board, flashes via Rust flasher.                                                                                                                                          |
| `panio monitor [--board <id>] [--port <p>] [--baud <n>]` | Streams serial logs with UTC timestamps and clean auto-reconnect across resets.                                                                                                                                                           |
| `panio dev [--board <id>] [--port <p>]`                  | Watches `src/` + config → incremental build → flash → serial monitor.                                                                                                                                                                     |
| `panio doctor [--board <id>] [--install]`                | Checks required GCC toolchains, SDK archives and the flasher for configured boards (all boards outside a project). `--install` downloads missing toolchains and SDKs, not the flasher binary, and requires a project config or `--board`. |

- Every command except `boards` takes `--dir <path>` (default: working directory).
- Global flags, before or after the command: `--json`, `-h` / `--help`, `-v` / `--version`.
- `--json` prints one JSON object per line on stdout: the `PanioEvent`s of `@0xp/panio`, or one `BoardManifest` per board for `boards`. Failures are `{ "type": "error", "code", "message" }`; wrong usage has code `INVALID_ARGS`. Compile failures are reported by the `diagnostics` event alone, without an `error` record. `--help` and `--version` print `{ "type": "help", "text" }` and `{ "type": "version", "version" }`.
- Exit codes: `0` success, `1` failure, `2` wrong usage. Ctrl-C ends `monitor` and `dev` with `0` and interrupts every other command.

---

## 5. Compiler v0 Feature Set

**Included in v0**

- Typechecking & subset enforcement with source-mapped error diagnostics.
- Declarative `new Program(board, { state, devices })` lowering: flat `panio_state_t` + 1-bit dirty flags for `program.watch(...)`, static device table, compile-time pin collision & cross-core peripheral ownership checks.
- Sized primitives (`u8`..`i32`, `f32`, `bool`), zero-cost duration helpers (`us`, `ms`, `sec`, `hz`), structs, discriminated unions with narrowing by `if` and `switch`, `Result<T, E>`, `Channel<T, N>`, flash-resident string literals.
- Arrays (`T[]`), `for...of`, `??`, `?.`, object and array spread. Constant `readonly` arrays stay in flash.
- Growing arrays with `push`, `pop`, `shift`, `unshift`, `splice` and `xs.length = 0`. The compiler infers the capacity from length checks and constant loops, and reports `ARRAY_UNBOUNDED` where it cannot.
- Arrays as parameters (`xs: number[]` takes arrays of any number type) and in `program.state` with `program.watch(...)`; `at`, `forEach`, `find`, `findIndex`, `some`, `every`, `includes`, `indexOf` and `reduce`, with inline or named callbacks.
- New arrays from `map`, `filter`, `slice`, `concat` and functions, in memory that the caller reserves; `fill`, `reverse` and `sort` with a comparator. `program.state.xs = [...]` replaces a state array, and `ARRAY_REPLACED` reports code that still uses the old one.
- Opt-in heap (`memory.heap`) with reference-counted arrays on core 0: growth without a limit, `let` arrays, `cond ? a : b`, functions that choose between arrays, and state arrays whose old value lives on.
- With the heap also richer elements: nested arrays (`T[][]`), arrays inside structs and unions, and strings built with templates, `+` and `xs.join(separator)`. In a `log`, all of these texts work without a heap.
- `Bytes<N>`, `FixedString<N>` — _not lowered yet: `UNSUPPORTED` / `DYNAMIC_ALLOC` diagnostics (see `specs/architecture.md` §3)_.
- Static module bundling across `src/`; `@0xp/panio/std` and `@0xp/panio/hal` APIs lower as intrinsics.
- `async function` / `await` lowering to flat C11 `switch (state)` frames.
- `program.spawn(...)`, `program.spawn1(...)` (dual-core boards with automatic `_Atomic` state promotion), `program.on(event, ...)`, `program.watch(key, ...)`, `program.every(duration, ...)`, `sleep(duration)`.
- Compile-time static SRAM budget check against target board limit, which keeps 256 B free for the stack on AVR.

**Deferred Past v0**

- `select()` / `race()` multi-future combinators (v0.2).
- Closures capturing mutable outer state across tasks.
- Arbitrary user-defined generic classes/functions beyond built-in fixed containers.
- Source-level DWARF/SWD debugger integration.

---

## 6. HAL & Stdlib v0 Scope

### HAL Primitives (All 3 C11 HALs)

- `clock`: `nowMs()`, `nowUs()`, `sleep(duration)`
- `gpio`: `input`, `output`, pull resistors, async edge IRQ (`rise`/`fall`/`both`)
- `pwm`: frequency + duty (`u16` / `0..1` `f32`)
- `adc`: async single-channel read
- `i2c`: async master `write`, `read`, `writeRead`
- `spi`: async master `write`, `transfer` (DMA on RP2/ESP32, IRQ on AVR)
- `uart`: async `write`/`read` + `log(...)`
- `neopixel`: raw RGB/RGBW buffer write (PIO on RP2, RMT on ESP32, cycle-timed C/asm on AVR)

On the 6 wireless boards only (`hal-rp2` and `hal-esp32`, see `specs/architecture.md` §5):

- `wifi`: async station `connect` / `disconnect`, `rssi`, `ip`, link events, async HTTP GET/POST (HTTPS on ESP32 only)
- `ble`: GATT server with a static characteristic table, `startAdvertising` / `stopAdvertising`, notifications, link and write events

### Portable Stdlib (`@0xp/panio/std`, Pure Panio TS)

- `core`: `Program`, `Channel<T, N>`, `us`, `ms`, `sec`, `hz`, `sleep`, `timeout`, `log`, `Result` (`ok`, `err`, `isOk`, `isErr`). `timeout` is _not lowered by `#compiler` yet (see `specs/architecture.md` §3)_.
- `input`: `Button` (debounced `press`, `release`, `change`, `longPress`)
- `led`: `Led` (on/off/toggle/PWM brightness), `NeoPixel<N>` (RGB/HSV helpers)
- `wifi`: `Wifi` (`connect`, `disconnect`, `isConnected`, `rssi`, `ip`, `httpGet`, `httpPost`; `connected` / `disconnected` events)
- `ble`: `Ble` (`startAdvertising`, `stopAdvertising`, `isConnected`; `connected` / `disconnected` events; typed `chars.<name>` with `get`, `set` and a `write` event)
- `gfx`: `Canvas<W, H, Format>` (`mono1`, `rgb565`) — `clear`, `pixel`, `line`, `rect`, `fillRect`, `circle`, `text`, `blit`, built-in 5×7 bitmap font
- `drivers`:
  - `SSD1306` (I2C monochrome OLED over `gfx` `mono1` canvas)
  - `ST7789` (SPI color TFT over `gfx` `rgb565` canvas)
  - `BME280` (I2C temp/humidity/pressure sensor — proves async I2C driver pattern)

---

## 7. Explicitly Out of Scope for v0 (Planned for v1+)

- Electrobun 2 desktop IDE / pinout inspector / visual profiler. The virtual hardware simulator (`@0xp/panio/hal-sim`) and its browser workbench are already implemented: `bun run sim`, `dist/panio-sim`.
- Zigbee, Thread and OTA flashing. Wi-Fi and BLE are already implemented on all 6 wireless boards and in the simulator: `@0xp/panio/std/{wifi,ble}` (see `specs/architecture.md` §5).
- Custom VS Code extension / TS Language Service plugin.
- SWD/JTAG step debugging (`probe-rs`).

---

## 8. v0 Exit Criteria

1. **Vertical slice proven across all 3 HALs**: Same `src/main.ts` (concurrent blink + debounced button + serial log) builds, flashes, and runs unmodified on `pico`, `esp32-c3`, and `arduino-nano` (changing only `board` + pin constants).
2. **Real peripheral proof**: `SSD1306` (I2C + `gfx`) and `ST7789` (SPI DMA + `gfx`) + `NeoPixel` demo runs smoothly with concurrent async button input and zero missed presses.
3. **AVR footprint**: `arduino-nano` blink + button + UART log compiles to **< 1,024 B SRAM** (< 50% of ATmega328P) and **< 8 KB flash**.
4. **Incremental rebuild speed**: Editing `src/main.ts` and rebuilding against cached HAL `.a` completes in **< 1.5 s** on macOS.
5. **Zero Python**: Clean machine without `python` / `python3` in `PATH` completes `panio doctor`, `panio build`, `panio flash`, and `panio monitor`.
6. **All 11 boards passing build + flash smoke test** by end of Phase 2.
