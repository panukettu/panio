# Panio Orchestrator Handoff

## 1. Current Repository State

Greenfield specs and guardrails are committed and synced on `main`:
- `specs/architecture.md` — full system architecture, static Panio TS model, `Program` reactive lowering, C11 `panio-rt` executor, dual-core `spawn1`, 8-primitive HAL, toolchain cache, Rust flasher, and v1 Electrobun 2 / simulator seams.
- `specs/spec-v0.md` — v0 scope, 11-board matrix (P1 slice + P2 expansion), project layout, CLI surface, stdlib v0, v0 exit criteria.
- `AGENTS.md` — Bun conventions, strict code style (`CS1`–`CS10`, `CG1`–`CG5`, `CT1`–`CT4`), and package boundary ownership table.
- `oxlint.config.mts` — strict lint + type-aware checks + `no-restricted-imports` unidirectional package DAG enforcement.
- `oxfmt.config.mts`, `tsconfig.json`, `.gitignore` — formatting, strict TS config, ignores.

*No `package.json`, source packages, C11 runtime, or Rust flasher code exist yet.*

---

## 2. Hard Invariants (Do Not Drift)

1. **Zero Python anywhere** (host = Bun TS, flasher/serial = Rust, MCU = C11).
2. **Zero Arduino Core / zero C++** on MCU — pure C11 (`-std=c11 -Os`) over bare `avr-libc`, Pico SDK, and ESP-IDF C components.
3. **No `loop()` paradigm** — declarative `new Program(board, { state, devices })` with zero-cost reactive `program.watch(...)` (1-bit dirty mask), `program.on(...)`, `program.every(ms(...), ...)`, `program.spawn(...)`, and dual-core `program.spawn1(...)` (type-gated to `pico`, `picow`, `pico2`, `pico2w`, `esp32-s3`).
4. **Strict package boundaries** enforced by `oxlint.config.mts`:
   - `hal` (0 deps, no `node:*`/`bun:*`)
   - `boards` → `hal` (no `node:*`/`bun:*`)
   - `std` → `hal` (no `node:*`/`bun:*`)
   - `compiler` → `hal`, `boards` (no `node:child_process`, no `bun:ffi`)
   - `builder` → `boards` (no `bun:ffi`)
   - `flasher` → `boards`
   - `core` → `hal`, `boards`, `compiler`, `builder`, `flasher` (no `bun:ffi`)
   - `cli` → `core` ONLY (no `node:child_process`, no `bun:ffi`)
   - Never bypass `@0xp/panio/<pkg>` public entries with `/src`, `/dist`, or relative `../../` imports.
5. **Keep v1 seams intact** (do not build Electrobun 2, simulator, or Wi-Fi/BLE in v0):
   - All CLI/build/flash/monitor operations emit structured typed events from `@0xp/panio`.
   - `@0xp/panio/std` depends strictly on `@0xp/panio/hal`.
6. **Before any handoff/merge**: `bun run lint`, `bun run fmt`, drift-check `specs/architecture.md` & `specs/spec-v0.md`, targeted `bun test <file>...`.

---

## 3. Recommended Orchestration Plan (Parallelizable Workstreams)

Execute in staged waves so contracts freeze before fan-out:

### Wave 0 — Monorepo Bootstrap *(single sequential worker)*
- Create root `package.json` with Bun workspaces (`packages/*`) and scripts (`lint`, `fmt`, `fmt:check`, `check`, `panio`).
- Install devDeps (`oxlint`, `oxlint-tsgolint`, `oxfmt`, `typescript`, `@types/bun`).
- Scaffold minimal `package.json` + `src/index.ts` stubs for all 8 v0 packages (`hal`, `boards`, `std`, `compiler`, `builder`, `flasher`, `core`, `cli`).
- Verify `bun run lint && bun run fmt:check && bun run check` pass on empty workspace.

### Wave 1 — Leaf Contracts & C11 Executor *(3 parallel workers after Wave 0)*
- **Worker 1A (`packages/hal`)**: Define sized primitives (`u8`..`f32`, `bool`), duration types (`Duration`, `ms`/`sec`/`hz`), `Bytes<N>`, `FixedArray<T, N>`, `FixedString<N>`, `Channel<T, N>`, `Result<T, E>`, `Pin<N, Caps>`, `BoardSpec` capability types, and the 8 async HAL interfaces (`clock`, `gpio`, `pwm`, `adc`, `i2c`, `spi`, `uart`, `neopixel`).
- **Worker 1B (`packages/boards`)**: Define declarative board manifests for all 11 boards (`pico`, `picow`, `pico2`, `pico2w`, `esp32-s3`, `esp32-c3`, `esp32-c6`, `esp32-c5`, `arduino-nano`, `arduino-micro`, `arduino-uno-v2`) with pin capabilities, SRAM/Flash budgets, core count, toolchain ID, and flash protocol metadata.
- **Worker 1C (`runtime/rt`)**: Build pure C11 cooperative executor (`panio_rt.h`/`panio_rt.c`): task table, `switch(state)` poll contract, timer queue, lock-free SPSC ISR ring buffer, reactive state dirty bitmask, lock-free `Channel<T, N>`, and host-compilable C unit/smoke test (`cc -std=c11` with mock HAL) proving async tasks + timers + state watchers + channels execute with zero heap.

### Wave 2 — Compiler, P1 HALs/Builder, Flasher, Stdlib *(4 parallel workers after Wave 1 contracts freeze)*
- **Worker 2A (`packages/compiler`)**:
  - `.panio/board.d.ts` generator (pin capabilities + `spawn1` gating for dual-core boards).
  - Static Panio TS validator (reject `any`, dynamic alloc, `try/catch`, async recursion, pin collisions, dual-core peripheral conflicts).
  - `Program(board, { state, devices })` extractor + reactive `watch` dirty-bit lowering + `async`/`await` → C11 `switch(state)` emitter + static SRAM budget report.
  - Prove by compiling button-blinker + OLED `"Hello world!"` fixtures and compiling generated C11 with host `cc` against `runtime/rt` mock HAL!
- **Worker 2B (`packages/builder` + P1 `runtime/hal-{rp2,esp32,avr}`)**:
  - `~/.panio/cache/` toolchain/SDK manager (`panio doctor` backend) + content-hash cached `libpanio_hal_<board>_<hash>.a` builder + incremental `app.c` compile/link (< 1.5 s target).
  - Implement P1 vertical slice HALs first: `pico` (`hal-rp2`), `esp32-c3` (`hal-esp32`), `arduino-nano` (`hal-avr`).
- **Worker 2C (`native/flasher` Rust + `packages/flasher` TS)**:
  - Rust workspace crate implementing `detect`, `flash`, `monitor`, `reset` for P1 protocols: UF2/PICOBOOT (`pico`), `espflash` (`esp32-c3`), STK500v1 (`arduino-nano`), plus clean serial reconnect.
  - Expose via `packages/flasher` (`bun:ffi` cdylib or bundled Rust binary with JSON-line protocol — pick simplest reliable cross-platform path and document in `specs/architecture.md`).
- **Worker 2D (`packages/std`)**:
  - Pure Panio TS stdlib on `@0xp/panio/hal`: `Program`, `Button` (debounced `press`/`release`/`change`/`longPress`), `Led`, `NeoPixel<N>`, `Canvas<W, H, Format>` (`mono1`, `rgb565`, 5×7 font), `SSD1306`, `ST7789`, `BME280`.

### Wave 3 — Core, CLI & P1 End-to-End Integration *(1–2 workers after Wave 2)*
- Build `packages/core` (`panio.config.ts`/`.json` loader, orchestrator wiring `compiler` + `builder` + `flasher`, typed event stream) and thin `packages/cli` (`init`, `boards`, `check`, `build`, `flash`, `monitor`, `dev`, `doctor`).
- Verify v0 P1 exit criteria:
  - Button blinker + OLED `"Hello world!"` build & pass on `pico`, `esp32-c3`, `arduino-nano`.
  - `arduino-nano` blink + button + UART log < 1,024 B SRAM and < 8 KB flash.
  - Incremental rebuild < 1.5 s; zero Python in `PATH`.

### Wave 4 — Phase 2 Board Expansion & Dual-Core
- Expand HALs + flasher to remaining 8 boards: `picow`, `pico2`, `pico2w`, `esp32-s3` (Xtensa), `esp32-c6`, `esp32-c5`, `arduino-micro` (AVR109 1200-baud touch), `arduino-uno-v2` (UPDI).
- Wire dual-core `spawn1` (`multicore_launch_core1` on RP2040/RP2350, `xTaskCreatePinnedToCore` on ESP32-S3) + automatic `_Atomic` cross-core state promotion.

---

## 4. Open Engineering Decisions for Orchestrator to Resolve Early

1. **`native/flasher` ↔ `packages/flasher` transport**: `bun:ffi` shared library (`.dylib`/`.so`) vs bundled Rust child binary speaking NDJSON over stdio. *(Bundled binary avoids C-ABI string/callback marshaling and isolates panics/serial blocking cleanly, while still keeping zero Python; note `packages/flasher` is allowed both under `oxlint.config.mts`.)*
2. **ESP-IDF without Python**: Use prebuilt ESP-IDF static component archives (`.a` + headers pinned per chip/IDF version in `~/.panio/cache/sdks/`) so `panio` never invokes `idf.py` or Python.
3. **User untracked file**: `/Users/pk/projects/panio/test.ts` exists as an untracked user scratch file on `main` — leave untouched.
