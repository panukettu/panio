# Panio Architecture

Event-driven, zero-`loop()`, zero-GC TypeScript toolchain and runtime for 8-bit AVR and 32-bit ARM/RISC-V/Xtensa microcontrollers.

## 1. Design Goals & Non-Goals

**Goals**
- **No `loop()` paradigm**: `async`/`await`, concurrent static tasks, timers, and hardware-IRQ events across every board.
- **Unified across MCU tiers**: Same language, stdlib, and async model from ATmega328P (2 KB SRAM) to ESP32-S3 / Pico 2 W (512 KB SRAM).
- **Zero GC, deterministic memory**: Stackless AOT state machines; static SRAM usage known at compile time.
- **Zero Python**: Bun (TypeScript) host + Rust native flasher/serial + C11 device runtime.
- **Native VS Code DX**: Standard TypeScript LSP provides typed pin autocomplete and compile-time pin capability checks without a custom IDE.
- **Tiny HAL, TS-native stdlib**: Drivers (GFX, displays, sensors, inputs) are written once in Panio TS against `@panio/hal`.
- **Headless core**: CLI wraps programmatic APIs so Electrobun 2 desktop UI and a Bun-based virtual simulator plug in later without architectural rework.

**Non-Goals**
- Running arbitrary dynamic JavaScript or untyped npm packages on MCUs.
- Arduino Core / C++ library compatibility (e.g. Adafruit GFX, FastLED).
- On-device bytecode VM / live REPL in v0.

---

## 2. System Overview

```mermaid
flowchart LR
  User["User TS + panio.config.ts"] --> Compiler["@panio/compiler (Bun TS)"]
  Std["@panio/std (TS)"] --> Compiler
  Boards["@panio/boards (TS)"] --> Compiler
  Compiler -->|"app.c + RAM report"| Builder["@panio/builder (Bun TS)"]
  Cache["Prebuilt HAL .a + GCC Toolchains"] --> Builder
  Builder -->|"ELF / BIN / UF2 / HEX"| Flasher["@panio/flasher (Rust)"]
  Flasher -->|"USB / Serial / UF2 / UPDI"| MCU["MCU: panio-rt + hal-{avr,rp2,esp32} (C11)"]
```

### Monorepo Layout

| Path | Language | Allowed `@panio/*` Deps | Responsibility |
|---|---|---|---|
| `packages/hal` | TypeScript | *(none)* | Typed `@panio/hal` contracts, sized primitives, fixed containers (pure leaf; simulator swap seam). |
| `packages/boards` | TypeScript | `hal` | Declarative specs for all target boards (MCU arch, pin map, capabilities, memory limits, SDK/flasher config). |
| `packages/std` | TypeScript | `hal` | Portable embedded stdlib built purely on `@panio/hal` (time, input, LEDs, GFX framebuffer, display/sensor drivers). |
| `packages/compiler` | TypeScript (Bun) | `hal`, `boards` | TS AST loader, static-TS validator, async state-machine lowering, C11 emitter, static RAM/task analyzer, `.panio/board.d.ts` gen. |
| `packages/builder` | TypeScript (Bun) | `boards` | Managed toolchain/SDK cache, HAL `.a` compilation, incremental GCC compile & link. |
| `packages/flasher` | TypeScript (Bun) | `boards` | Thin TS FFI/IPC wrapper over Rust `native/flasher` (port detection, flashing, serial stream). |
| `packages/core` | TypeScript (Bun) | `hal`, `boards`, `compiler`, `builder`, `flasher` | Headless orchestrator & public API (config loader, typed event/diagnostic stream). Shared by CLI and future Electrobun 2 app. |
| `packages/cli` | TypeScript (Bun) | `core` | Thin CLI wrapper over `@panio/core` (zero business logic). |
| `runtime/rt` | C11 | — | Cooperative executor, timer queue, lock-free ISR event ring buffer, static sleep/wake loop (~300–500 LOC). |
| `runtime/hal-avr` | C11 | — | Bare-register HAL over `avr-libc` (ATmega328P, ATmega32U4, ATmega4809). |
| `runtime/hal-rp2` | C11 | — | HAL over Pico SDK + PIO/DMA (RP2040, RP2350). |
| `runtime/hal-esp32` | C11 | — | HAL over ESP-IDF C components + DMA/RMT (ESP32-S3, C3, C6, C5). |
| `native/flasher` | Rust | — | Port discovery, board reset/bootloader entry, flashing, and serial streaming (`bun:ffi` cdylib or bundled binary). |

Package boundaries are enforced mechanically via `no-restricted-imports` overrides in `oxlint.config.mts` (blocking forbidden package deps, deep `/src` or `/dist` imports, relative cross-package escapes, and `node:*`/`bun:*` in pure packages).

---

## 3. Language Model ("Static Panio TS")

Panio compiles a strict, statically analyzable TypeScript subset so standard TS tooling works in VS Code while codegen stays predictable and zero-GC.

### Supported Constructs
- **Program model**: Single declarative `new Program(board, { state, devices })` encapsulating all static reactive `state`, hardware `devices`, tasks (`spawn`, dual-core `spawn1`), timers (`every(ms(n), cb)`), hardware event handlers (`on(event, cb)`), and reactive state watchers (`watch("key", cb)`).
- **Sized primitives**: `u8`, `i8`, `u16`, `i16`, `u32`, `i32`, `f32`, `bool` (branded TS number types mapping 1:1 to C11 `uint8_t`..`float`; plain `number` literals coerce via contextual typing).
- **Duration helpers**: Zero-cost compile-time helpers `ms(n)`, `sec(n)`, `hz(n)` lowered to constant integer ticks.
- **Value types**: `interface` / `type` plain structs, discriminated unions (compiled to C11 tagged `struct { enum; union; }`), `Result<T, E>`.
- **Fixed-capacity containers**: `Bytes<N>`, `FixedArray<T, N>`, `FixedString<N>`, `Channel<T, N>` (lock-free SPSC ring buffer), string literals (stored in flash/PROGMEM on AVR).
- **Concurrency**: `async function`, `await`, `program.spawn(...)`, `program.spawn1(...)` (dual-core boards only), `program.on(event, handler)`, `program.watch(stateKey, handler)`, `program.every(duration, handler)`, `sleep(duration)`.
- **Modules**: Static ES `import`/`export` across project files, `@panio/std`, and `@panio/hal`.

### Disallowed (Hard Compile Errors with Source Spans)
- `any`, dynamic property access/mutation, prototypes, `eval`, runtime reflection.
- Unbounded heap allocation (`Array.push` growth, arbitrary closures escaping stack/task frame).
- Exceptions (`try`/`catch`/`throw`) — use explicit `Result<T, E>`.
- Recursion in `async` functions (prohibits static frame sizing).

---

## 4. Async Lowering & C11 Executor (`panio-rt`)

Panio lowers `async` TypeScript into **explicit C11 `switch (state)` stackless state machines** (not C++20 `co_await`), ensuring identical, zero-heap compilation across `avr-gcc`, `arm-none-eabi-gcc`, `xtensa-esp32s3-elf-gcc`, and `riscv32-esp-elf-gcc`.

### Lowering Shape
Each `Program` and `async function` compiles to:
1. A flat `panio_state_t` struct for `program.state` plus a **1-bit dirty bitmask per watched field** — assignments `program.state.x = v` lower to compare-and-set + dirty-bit emission (zero `Proxy`, zero heap, no polling loop).
2. Static peripheral instances for `program.devices` with compile-time pin collision and cross-core peripheral ownership checks.
3. For each `async function`, a flat frame `struct` containing `uint8_t state`, locals live across `await` points, and a `union` of awaited child frames, paired with `panio_poll_t fn_poll(fn_frame_t *f, panio_ctx_t *ctx)`.
4. Every `program.spawn(...)`, `program.spawn1(...)`, `program.on(...)`, `program.watch(...)`, and `program.every(...)` registration emits statically allocated frames in BSS.

### Dual-Core Execution (`spawn1`)
On dual-core boards (`pico`, `picow`, `pico2`, `pico2w`, `esp32-s3`), `.panio/board.d.ts` exposes `program.spawn1(...)` (compile error on single-core boards):
- **RP2040 / RP2350**: Launches a second bare-metal `panio-rt` executor via `multicore_launch_core1()`; cross-core wakeups use SIO FIFO / `__SEV()` waking `__WFI()`.
- **ESP32-S3**: Pins Core 1 executor via `xTaskCreatePinnedToCore(..., 1)`; cross-core wakeups use `xTaskNotifyGive()`.
- **Safety**: Primitive `program.state` fields touched by Core 1 are automatically promoted by `@panio/compiler` to C11 `_Atomic` with cross-core dirty-bit wakeup; multi-field streams use lock-free `Channel<T, N>`. Accessing the same hardware peripheral from both cores is a compile error.

### Static Memory Budget
Because all task frames and `Bytes<N>` / `FixedArray<T, N>` buffers are statically sized, `@panio/compiler` computes and reports exact static SRAM usage (tasks + stdlib buffers + HAL overhead) against the board's SRAM limit **before** invoking GCC.

### Cooperative Executor Loop
```
boot -> hal_init() -> init devices & static tasks -> loop forever:
  1. Drain lock-free SPSC ISR ring buffer (GPIO edges, timer expiry, DMA/UART/I2C/SPI IRQs)
  2. Dispatch dirty state-watcher bitmask (from program.state.* mutations)
  3. Mark waiting tasks runnable via bitmask
  4. Poll runnable tasks until no task makes progress
  5. Arm next hardware timer wakeup
  6. Enter MCU sleep until next IRQ (AVR sleep_cpu / RP2 __WFI / ESP32 light-sleep or FreeRTOS notify)
```

### Hard Real-Time Boundary
Timing-critical waveforms never execute in user TS:
- Hardware timers, PWM, WS2812/NeoPixel bit-timing (RP2 PIO, ESP32 RMT, AVR cycle-accurate C/asm), and SPI/I2C DMA live inside `runtime/hal-*`.
- User TS only initiates transfers and `await`s IRQ completion.

---

## 5. HAL Boundary (`@panio/hal` ↔ `panio_hal_*`)

Every MCU family implements the same minimal async C11 surface:

| Primitive | Async / IRQ Mechanism |
|---|---|
| `clock` | Monotonic `u32` ms/us tick + one-shot hardware alarm IRQ |
| `gpio` | Digital in/out, pull-up/down, edge-triggered IRQ (`rise`/`fall`/`both`) |
| `pwm` | Duty cycle & frequency via HW timer/PWM slices |
| `adc` | Single-shot async sample (IRQ/DMA completion) |
| `i2c` | Async master `write`, `read`, `writeRead` (IRQ/DMA) |
| `spi` | Async master `transfer` / `write` (DMA on RP2/ESP32, IRQ on AVR) |
| `uart` | Ring-buffered async TX/RX + structured `log()` sink |
| `neopixel` *(opt primitive)* | Raw RGB/RGBW buffer transmit via PIO / RMT / AVR asm |
| `wifi` / `ble` *(v1, capability-gated)* | Async socket / GATT primitives on wireless boards only |

### Compile-Time Pin Safety
`@panio/boards` defines each board's physical pins with capability intersections (e.g., `Pin<26, "gpio" | "adc" | "pwm">`). Running `panio init` or modifying `panio.config.ts` regenerates `.panio/board.d.ts`, so invalid pin assignments (e.g. reading ADC from a digital-only pin) surface immediately as TS errors in VS Code.

---

## 6. Build, Toolchain & Cache Architecture

Zero reliance on Python, SCons, or PlatformIO Core.

- **Cache root**: `~/.panio/cache/`
  - `toolchains/`: Managed prebuilt GCC archives (`avr-gcc`, `arm-none-eabi-gcc`, `xtensa-esp32s3-elf-gcc`, `riscv32-esp-elf-gcc`).
  - `sdks/`: Pinned `avr-libc`, `pico-sdk`, and prebuilt `esp-idf` static component archives.
  - `hal/`: Content-hash cached static libraries (`libpanio_hal_<board>_<hash>.a`).
- **Incremental build path**:
  1. Parse & check user TS → emit single `build/app.c` + `build/panio_gen.h`.
  2. Compile only `app.c` with target GCC (`-std=c11 -Os -ffunction-sections -fdata-sections`).
  3. Link against cached `libpanio_hal_<board>_<hash>.a` (`--gc-sections`).
  4. Convert ELF to target artifact (`.uf2` for RP2, `.bin` image for ESP32, `.hex` for AVR).
  - Target incremental compile+link time: **< 1.5 s**.

---

## 7. Flashing & Serial (`native/flasher`, Rust)

Single Rust library/binary handles all USB/Serial/bootloader protocols without Python (`esptool.py` is never used):

| Family | Protocol / Crate | Auto-Reset / Bootloader Entry |
|---|---|---|
| **ESP32 (S3, C3, C6, C5)** | `espflash` crate | DTR/RTS or USB-Serial-JTAG reset |
| **RP2040 / RP2350** | UF2 copy + PICOBOOT USB (`nusb`) | 1200-baud touch or PICOBOOT reset to BOOTSEL |
| **Arduino Nano (328P)** | STK500v1 over UART | DTR pulse |
| **Arduino Micro (32U4)** | AVR109 / Caterina | 1200-baud open/close touch + wait for bootloader port |
| **Arduino Uno v2 (4809)** | UPDI / jtag2updi | Native mEDBG / UPDI handshake |

Serial monitor shares the same Rust port layer to release/reacquire ports cleanly across `panio dev` flash cycles.

---

## 8. Future Extension Seams (Not Built in v0)

Two strict boundaries are enforced from day 1 so later phases require zero core rewrites:

1. **Electrobun 2 Desktop App**: Imports `@panio/core` directly. All compiler diagnostics, RAM/flash breakdowns, build progress, flash progress, and serial frames are typed structured events — never scraped from CLI stdout.
2. **Virtual Hardware Simulator**: Because `@panio/std` and user apps depend only on `@panio/hal`, and `Program` declaratively lists all `state` and `devices`, a future Bun runtime package (`@panio/hal-sim`) implements the same TS interfaces against virtual GPIO states, virtual I2C/SPI devices, live state inspection, and an Electrobun 2 display canvas, executing the exact same user TS in < 50 ms.
