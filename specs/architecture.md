# Panio Architecture

Event-driven, zero-`loop()`, zero-GC TypeScript toolchain and runtime for 8-bit AVR and 32-bit ARM/RISC-V/Xtensa microcontrollers.

## 1. Design Goals & Non-Goals

**Goals**

- **No `loop()` paradigm**: `async`/`await`, concurrent static tasks, timers, and hardware-IRQ events across every board.
- **Unified across MCU tiers**: Same language, stdlib, and async model from ATmega328P (2 KB SRAM) to ESP32-S3 / Pico 2 W (512 KB SRAM).
- **Zero GC, deterministic memory**: Stackless AOT state machines; static SRAM usage known at compile time. No heap unless a project reserves one (§3 Arrays).
- **Zero Python**: Bun (TypeScript) host + Rust native flasher/serial + C11 device runtime.
- **Native VS Code DX**: Standard TypeScript LSP provides typed pin autocomplete and compile-time pin capability checks without a custom IDE.
- **Tiny HAL, TS-native stdlib**: Drivers (GFX, displays, sensors, inputs) are written once in Panio TS against `@0xp/panio/hal`; firmware uses the C11 equivalents that `#compiler` emits for them.
- **Headless core**: CLI wraps programmatic APIs so the Electrobun 2 desktop UI plugs in later without architectural rework.

**Non-Goals**

- Running arbitrary dynamic JavaScript or untyped npm packages on MCUs.
- Arduino Core / C++ library compatibility (e.g. Adafruit GFX, FastLED).
- On-device bytecode VM / live REPL in v0.

---

## 2. System Overview

```mermaid
flowchart LR
  User["User TS + panio.config.ts"] --> Compiler["compiler (Bun TS)"]
  Std["@0xp/panio/std (TS)"] -->|"types"| Compiler
  Boards["boards (TS)"] --> Compiler
  Compiler -->|"app.c + RAM report"| Builder["builder (Bun TS)"]
  Cache["Prebuilt HAL .a + GCC Toolchains"] --> Builder
  Builder -->|"ELF / BIN / UF2 / HEX"| Flasher["flasher (Rust)"]
  Flasher -->|"USB / Serial / UF2 / UPDI"| MCU["MCU: panio-rt + hal-{avr,rp2,esp32} (C11)"]
```

### Monorepo Layout

Everything ships as one npm package, `@0xp/panio`, whose only manifest is the root `package.json`. Its `exports` are the public entries: `@0xp/panio` (`packages/core`), `@0xp/panio/std/*`, `@0xp/panio/hal`, `@0xp/panio/hal-sim` and `@0xp/panio/tsconfig.base.json`. Its `imports` are the internal ones: `#boards`, `#builder`, `#cli`, `#compiler`, `#flasher`. `@0xp/panio/board` is generated per project.

| Path                | Language         | Allowed Package Deps                              | Responsibility                                                                                                                                              |
| ------------------- | ---------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/hal`      | TypeScript       | _(none)_                                          | Typed `@0xp/panio/hal` contracts, sized primitives, fixed containers (pure leaf; simulator swap seam).                                                      |
| `packages/boards`   | TypeScript       | `hal`                                             | Declarative specs for all target boards (MCU arch, pin map, capabilities, memory limits, SDK/flasher config).                                               |
| `packages/std`      | TypeScript       | `hal`                                             | Portable embedded stdlib built purely on `@0xp/panio/hal` (time, input, LEDs, GFX framebuffer, display/sensor drivers, Wi-Fi, BLE).                         |
| `packages/compiler` | TypeScript (Bun) | `hal`, `boards`                                   | TS AST loader, static-TS validator, async state-machine lowering, C11 emitter + device drivers, static RAM/task analyzer, `.panio/board.d.ts` gen.          |
| `packages/builder`  | TypeScript (Bun) | `boards`                                          | Managed toolchain/SDK cache, HAL `.a` compilation, incremental GCC compile & link.                                                                          |
| `packages/flasher`  | TypeScript (Bun) | `boards`                                          | Thin TS wrapper spawning Rust `native/flasher` (NDJSON over stdio) (port detection, flashing, serial stream).                                               |
| `packages/core`     | TypeScript (Bun) | `hal`, `boards`, `compiler`, `builder`, `flasher` | Headless orchestrator & public API (config loader, typed event/diagnostic stream). Shared by CLI and future Electrobun 2 app.                               |
| `packages/cli`      | TypeScript (Bun) | `core`                                            | Thin CLI wrapper over `@0xp/panio` (zero business logic).                                                                                                   |
| `packages/hal-sim`  | TypeScript (Bun) | `hal`, `boards`                                   | Virtual `Hal` that runs user TS on the host (clock, pins, buses, device models, Wi-Fi, BLE), project runner and live web workbench (`bun run sim`).         |
| `runtime/include`   | C11              | —                                                 | `panio_hal.h`: the async HAL ABI every `runtime/hal-*` implements, plus the `panio_rt_isr_push` upcall for ISR events.                                      |
| `runtime/rt`        | C11              | —                                                 | Cooperative executor, timer queue, lock-free ISR event ring buffer, static sleep/wake loop (~300–500 LOC).                                                  |
| `runtime/hal-avr`   | C11              | —                                                 | Bare-register HAL over `avr-libc` (ATmega328P, ATmega32U4, ATmega4809).                                                                                     |
| `runtime/hal-rp2`   | C11              | —                                                 | HAL over Pico SDK + PIO/DMA (RP2040, RP2350); Wi-Fi and BLE over CYW43 + lwIP + BTstack.                                                                    |
| `runtime/hal-esp32` | C11              | —                                                 | HAL over ESP-IDF C drivers + DMA/RMT, one FreeRTOS task per executor (ESP32-S3, C3, C6, C5); Wi-Fi and BLE over ESP-IDF Wi-Fi + `esp_http_client` + NimBLE. |
| `native/flasher`    | Rust             | —                                                 | Port discovery, board reset/bootloader entry, flashing, and serial streaming (`panio-flasher` binary, on npm as `@0xp/panio-flasher-<platform>-<arch>`).    |

Package boundaries are enforced mechanically via `no-restricted-imports` overrides in `oxlint.config.mts` (blocking forbidden package deps, deep `/src` or `/dist` imports, relative cross-package escapes, and `node:*`/`bun:*` in pure packages).

---

## 3. Language Model ("Static Panio TS")

Panio compiles a strict, statically analyzable TypeScript subset so standard TS tooling works in VS Code while codegen stays predictable and zero-GC.

### Supported Constructs

- **Program model**: Single declarative `new Program(board, { state, devices })` encapsulating all static reactive `state`, hardware `devices`, tasks (`spawn`, dual-core `spawn1`), timers (`every(ms(n), cb)`), hardware event handlers (`on(event, cb)`), and reactive state watchers (`watch("key", cb)`).
- **Sized primitives**: `u8`, `i8`, `u16`, `i16`, `u32`, `i32`, `f32`, `bool` (branded TS number types mapping 1:1 to C11 `uint8_t`..`float`; plain `number` literals coerce via contextual typing).
- **Mixed signs**: no 32-bit type holds both a `u32` and `-1`, so `#compiler` calculates in 64 bits where a `u32` meets a number that can be negative, and for every `-` with a `u32`. `cond ? value : -1`, `value - 10` and `Math.min(value, n)` log the same as in Bun. `(now - since) >>> 0` stays 32-bit and is the way to subtract times of a clock that wraps. Variables, arrays, parameters and results of plain numbers take the smallest size that holds every value the program stores in them, also through helpers. Struct fields of type `number` are `i32`, as are the elements of a `number[]` field, and so are single numbers in `program.state`, or `f32` if they start with a fraction. Two differences to Bun remain: `+` and `*` wrap past the size of their type (array indices with a `u32` do not, and the total of a `reduce` takes 64 bits where a `u32` could wrap), and so does a value stored in a sized place that cannot hold it, e.g. `const x: u32 = value - 10`.
- **Duration helpers**: Zero-cost compile-time helpers `us(n)`, `ms(n)`, `sec(n)`, `hz(n)` lowered to constant integer ticks.
- **Value types**: `interface` / `type` plain structs, discriminated unions of them (see Unions below), `Result<T, E>`.
- **Arrays**: ordinary `T[]`, of a fixed length or growing up to a limit that `#compiler` proves, with `for...of`, spread, methods and callbacks, as parameters, as results and in `program.state`, and storage chosen at compile time (see Arrays below).
- **Strings**: literals, which stay in flash, and strings that the program builds with templates, `+`, `+=` and `xs.join(separator)` (see Strings below).
- **Optional values**: `T | undefined` for variables, parameters and results, with `??`, `?.`, `!` and comparison to `undefined`.
- **Fixed-capacity containers**: `Bytes<N>`, `FixedString<N>`, `Channel<T, N>` (lock-free SPSC ring buffer). A channel copies its elements to the other core, so their type cannot contain arrays, nor strings in a program that builds and keeps some, also not inside structs and unions.
- **Concurrency**: `async function`, `await`, `program.spawn(...)`, `program.spawn1(...)` (dual-core boards only), `program.on(event, handler)`, `program.watch(stateKey, handler)`, `program.every(duration, handler)`, `sleep(duration)`.
- **Modules**: Static ES `import`/`export` across project files, `@0xp/panio/std`, and `@0xp/panio/hal`. Project modules are bundled; `@0xp/panio/*` imports are compiler intrinsics and must be named imports.

**Not lowered yet** (typechecks, but `#compiler` rejects it): array methods other than those below, `Bytes` / `FixedString`, `Channel.length` / `isFull` / `isEmpty`, `timeout`, direct `board.hal.*` calls, a `Canvas` that does not belong to a display, and `break` anywhere but last in a `case`.

### Arrays

Users write plain `T[]`; `#compiler` picks the storage. Done: arrays written as a literal, also with `...xs` in it, or as `new Array<T>(length).fill(value)`, with `length`, reads, writes, `for...of`, `const` aliases, parameters, results of functions and `program.state`. The methods `at`, `forEach`, `find`, `findIndex`, `some`, `every`, `includes`, `indexOf` and `reduce`; `map`, `filter`, `slice` and `concat`, which create arrays; `fill`, `reverse` and `sort`, which change theirs; growth with an inferred limit: `push`, `pop`, `shift`, `unshift`, `splice` and `xs.length = 0`; and `join`. With `memory.heap` also growth without a limit, `let` arrays, `cond ? a : b`, and arrays inside arrays, structs and unions. Phases and details: `.agents/handoff-arrays.md`.

| Array                                                       | Storage                                                          |
| ----------------------------------------------------------- | ---------------------------------------------------------------- |
| Module-level `readonly T[]` / `as const`, constant elements | Flash                                                            |
| Fixed length, or a proven limit; also in `program.state`    | Static SRAM; the task frame for locals of functions that `await` |
| No limit proven, or created again while a pointer has it    | Heap if `memory.heap` is configured, otherwise an error          |
| Inside another array, a struct or a union                   | Heap if `memory.heap` is configured, otherwise an error          |

- **Length analysis** keeps one upper limit per array and follows it through branches, loops, helpers, callbacks and `await`. `push` followed by `if (xs.length > 32) xs.shift()` reserves 33 slots, and `xs = [...xs.slice(-31), v]` on a state array 32. New arrays get a limit from the arrays that they are made of, so `history.filter(...)` has at most as many slots as `history`. `for` loops with a constant number of rounds count; in any other loop, a `push` needs a length check. A handler keeps the limit of an array that only it changes across `await`; if several repeating handlers grow one array, each needs a length check right before its `push`. A `push` without a limit is `ARRAY_UNBOUNDED`, a limit above 32,767 elements `LIMIT_EXCEEDED`.
- **Growth**: `push` and `unshift` take elements and `...xs`, and return the new length. `splice` cannot add elements of its own array; it needs no room for the removed elements if nothing uses them. `pop` and `shift` return `T | undefined`. `0` is the only length that can be assigned, and `xs[xs.length] = v` is an error that suggests `push`. An array must keep its length while a `for...of` or a callback goes over it, also in helpers, and in other handlers if the loop can `await` (`ARRAY_ITERATION`); writes to its elements are fine. Everything that adds elements also checks the capacity at run time: a full array logs `panio: array capacity exceeded at <file>:<line>` and resets the device.
- **Queues**: `shift` moves no elements if the array has static room, is never built by a function, passed to one or held by a pointer, and never gets an `unshift`, `splice` or `sort`. A 2-byte index then tells which slot has the first element, and the elements go around the end of the slots.
- **References and values**: arrays are shared by reference, and a name stands for one array at compile time. Elements are values, so an element is replaced (`xs[i] = { ...r, temp: 1 }`), not changed in place.
- **Parameters**: `xs: number[]` takes every array that TypeScript accepts. The function is compiled once per element type it is called with; flash and SRAM share one copy. A plain `number` next to an array takes any integer in the same copy, and a fraction in a separate `f32` one. An array that grows or is passed to a function gets a header of 8 bytes on AVR (`data`, `length`, `capacity`, `flags`, `watch`), and functions get a pointer to it. A `readonly` array cannot be passed where the function could change it.
- **Results**: a function returns either a new array every time, or always the same existing one, which can be a parameter; anything else, such as `cond ? a : b`, needs a heap. The caller has the room for a new array and passes a pointer to it, and the function builds the array right there if every `return` gives the same one. Every call in the source has a slot of its own, so two results of one function stay apart; a loop uses the slot again in every round. Slots without a name appear in the memory report as `getHot()` or `history.filter()`. There are two exceptions: `xs.filter(f)` has no slot if the program only reads its `length`, also through a `const` in the same function, and an array without a name uses the slot of the `map`, `filter` or `slice` called on it, if the element types are the same. `async` functions work the same way, with the slot in the frame of the caller.
- **Sorting**: `sort` needs a comparator and is a stable insertion sort in place, without extra memory. The comparator cannot change any array, because Bun and the device call it a different number of times.
- **Callbacks** are inline functions or names of functions, with `(element, index)`, or `(result, element, index)` for `reduce`, which needs an initial value. Inline ones run in place, as part of a loop, and can change the variables around them. `async` callbacks, `thisArg` and the parameter for the array itself are errors. `includes` and `indexOf` do not take objects.
- **Order**: C does not define the order of operands, so an expression where it matters is an error. Passing an array along is not a read of its elements.
- **Bounds**: every index is checked. `xs[i]` is `T | undefined`; using it unchecked, also in a template, is a compile error. `xs[i]!` out of range gives the zero value. A constant index outside the capacity is a compile error; any other write out of range is dropped, also between the length and the capacity, where Bun would make the array longer.
- **State**: `program.state` can hold arrays, written where the state is declared. `program.watch("xs", (xs) => ...)` fires after any write to an element and any change of the length, also through an alias or a helper and also of an equal value, at most once per cycle. It gets no previous value. A write that is dropped does not fire, nor does `pop` on an empty array. `fill`, `reverse` and `sort` fire if they had anything to change.
- **Replacing**: `program.state.xs = value` takes a new array only, builds it next to the old one, copies it over and always fires. C has one place for both, so nothing may hold the old array across the assignment: `ARRAY_REPLACED` reports names, parameters, loops, callbacks and unfinished expressions that use it afterwards, also through helpers, and across any `await` if a handler replaces the field. Read `program.state.xs` again instead, or configure a heap.
- **Local arrays** have one static slot per function, or live in the frame of a task that can pause. A function with such a slot cannot call itself. Functions of one core of which neither can run the other share the room for these arrays, in a C `union`; arrays with a header only share it with others of the same element type, and arrays whose elements hold references never do.
- **Elements**: sized primitives, `bool`, strings, fixed-shape objects, discriminated unions and arrays. Never `any`, index signatures, or types that contain themselves, such as `type Tree = (Tree | number)[]`.
- **Arrays inside other values** (heap only): elements and fields hold a reference to an array, as in JavaScript, so `rows[0]!.push(1)` changes the array for everything that shares it. The inner arrays of `number[][]` all have one element type, which holds every number that the program stores in them. `rows[i]?.[j]` and `rows[i]?.length` work, and `rows[i]!` out of range is an empty array. `program.watch("rows", ...)` fires for changes of the outer array only.
- **Heap**: `memory: { heap: <bytes> }` in `panio.config.ts` reserves a static region that counts as SRAM, if the program puts anything in it. Without that setting, `app.c` does not refer to the allocator. On the heap are arrays without a proven limit, and arrays that a `let`, a `cond ? a : b`, a function that chooses between arrays or a state field can stand for, if the code that creates them can run more than once, arrays inside other values, and strings that the program builds and keeps. All others stay static or in flash. When the region is full, the firmware logs `panio: out of heap at <file>:<line>` with the needed, used and peak bytes, and resets.
- **Pointers** (heap only): a `let` array, `cond ? a : b` and the result of a function that chooses between arrays are pointers to array headers, static ones included. All arrays that one pointer can stand for need the same element type. Parameters cannot get another array.
- **Reference counts**: a header and its elements are separate allocations, so growing never moves the header. Variables, state fields and results hold a reference; parameters borrow the one of the caller, which keeps the array of a `let` or a state field alive for the whole call. A handler holds the array that it watches until its run ends. References are given back at the end of the statement or block, also by `break`, `continue` and `return`. An array, static ones included, or a struct holds a reference to every array and string in it. Replacing or removing an element, and freeing the array, gives those back; in a union only those of the variant that it is. A new value is counted before the old one is given back. There are no cycles, because no type can contain itself, so there is no GC.
- **Changes in place** (heap only): `xs = xs.filter(f)`, also with `map` and `slice`, changes the array itself if a look at its count shows no other reference, and otherwise makes a new one. It always makes a new one if `xs` is `readonly`, if the types of the elements differ, or if anything else in the new value, such as the callback, uses `xs`. A watched field fires either way.
- **State on the heap**: a field that code can still use after it is replaced, or that gets an array with a name, holds a pointer, and `ARRAY_REPLACED` does not apply to it. `program.state.xs = ys` shares `ys`; assigning the array that it already has does nothing. The old array lives on for its names, and no longer fires `watch`. One array cannot be the value of two watched fields. As in Bun, writes through a name that never stands for an array read from `program.state` do not fire; if a name can stand for both, C fires `watch` for every write while the field has the array.
- **Heap and dual-core**: the allocator and the counts are not atomic, so core 1 can neither create, change nor read an array on the heap, nor use a state field that holds a pointer (`CROSS_CORE_ARRAY`). In a program that builds and keeps strings, core 1 can neither build one nor use a state field with a string (`DYNAMIC_ALLOC`).
- **Dual-core**: an array that anything changes belongs to one core, also through `readonly` names; the others can be read from both.

### Unions

- **Shape**: a union of plain structs that one property with literal types tells apart, e.g. `{ kind: "temp"; at: u32; celsius: f32 } | { kind: "reset" }`. The literals can be strings, booleans or numbers. Other unions of structs are an error.
- **Layout**: `struct { tag; <shared fields>; union { ... } as; }`. Fields that all variants have with the same type are next to the tag, so they can be read without a check. A variant without other fields has no member in `as`.
- **Narrowing** follows TypeScript: `if (e.kind === "temp")` and `switch (e.kind)` give access to the fields of the variant, and `e` can then be passed on as that variant. A variant can be stored wherever the union is expected.
- **Zero value**: the first variant with zeros, empty strings and empty arrays. It is what `xs[i]!` gives out of range.

### Strings

- **Two forms**: in a program that keeps no built string, a string is a `const char *` and needs no heap. If a program keeps one (in a variable, element, field, result or argument), every string in it is a `panio_string_t` of `chars`, `length` and `flags`. The flags tell flash from heap, which AVR cannot see from the address. Literals stay in flash in both forms, and an empty string is never `NULL`.
- **Built strings** have a reference count and live on the heap, without a limit of their own. Without `memory.heap` they are `DYNAMIC_ALLOC`. Those that go straight to `log` or a device need no heap: `log` writes the parts of a `join` one after the other, whatever their length, and devices format them into a buffer of a fixed size, which cuts off the rest.
- **Order**: every part is evaluated once, from left to right. If a later part of a `log` has side effects, all parts are evaluated before the first is written. Without a heap, a `join` of an array that a later part changes is `EVALUATION_ORDER`.
- **Operations**: `===`, `!==`, `switch`, `includes` and `indexOf` of a `string[]` compare the text. `length` counts UTF-16 units, as in JavaScript, although the text is stored as UTF-8.

### Disallowed (Hard Compile Errors with Source Spans)

- `any`, dynamic property access/mutation, prototypes, `eval`, runtime reflection.
- Structs that change while another variable or an array holds a part of them.
- `for` counters that wrap before they reach their limit, e.g. a `u8` below 256.
- Heap allocation: closures that escape their stack or task frame. Arrays that grow without a limit, arrays inside other values and strings that the program builds and keeps, unless the project reserves a heap (see Arrays and Strings).
- Exceptions (`try`/`catch`/`throw`) — use explicit `Result<T, E>`.
- Recursion in `async` functions (prohibits static frame sizing).
- Registrations (`spawn`, `on`, `every`, `watch`) and `new` outside module level.
- Promises that are neither awaited nor spawned.
- Expressions whose result depends on operand order, which C11 leaves unspecified, or that `await` after another operand was read.

---

## 4. Async Lowering & C11 Executor (`panio-rt`)

Panio lowers `async` TypeScript into **explicit C11 `switch (state)` stackless state machines** (not C++20 `co_await`), ensuring identical compilation without a heap across `avr-gcc`, `arm-none-eabi-gcc`, `xtensa-esp32s3-elf-gcc`, and `riscv32-esp-elf-gcc`.

### Lowering Shape

Each `Program` and `async function` compiles to:

1. A flat `panio_state_t` struct for `program.state` plus a **1-bit dirty bitmask per watched field** — assignments `program.state.x = v` lower to compare-and-set + dirty-bit emission (zero `Proxy`, zero heap, no polling loop). Array fields (§3 Arrays) set the bit on every write to an element instead of comparing; a helper finds the bit in the header of the array. In Bun, `@0xp/panio/std` wraps `program.state` and its arrays in a `Proxy` that does the same.
2. Static peripheral instances for `program.devices` with compile-time pin collision and cross-core peripheral ownership checks, plus only the C11 driver functions the app uses.
3. For each `async function`, a flat frame `struct` containing `uint8_t state`, locals live across `await` points, and a `union` of awaited child frames, paired with `panio_poll_t fn_poll(void *frame, const panio_ctx_t *ctx)`.
4. Every `program.spawn(...)`, `program.spawn1(...)`, `program.on(...)`, `program.watch(...)`, and `program.every(...)` registration emits statically allocated frames in BSS.
5. An `async` handler has one frame, so its runs never overlap. While it runs, `on` handlers without a parameter queue every trigger (up to 255); `on` handlers that take the value, `every`, and `watch` coalesce into one more run with the latest value.

### Dual-Core Execution (`spawn1`)

On dual-core boards (`pico`, `picow`, `pico2`, `pico2w`, `esp32-s3`), `.panio/board.d.ts` exposes `program.spawn1(...)` (compile error on single-core boards):

- **RP2040 / RP2350**: Launches a second bare-metal `panio-rt` executor via `multicore_launch_core1()`; cross-core wakeups use the SIO FIFO IRQ waking `__WFI()`.
- **ESP32-S3**: Pins Core 1 executor via `xTaskCreatePinnedToCore(..., 1)`; cross-core wakeups use `xTaskNotifyGive()`.
- **Safety**: Primitive `program.state` fields touched by Core 1 are automatically promoted by `#compiler` to C11 `_Atomic` with cross-core dirty-bit wakeup; multi-field streams use lock-free `Channel<T, N>`. Accessing the same hardware peripheral from both cores is a compile error.

### Static Memory Budget

Because all task frames and buffers are statically sized, `#compiler` computes and reports static SRAM usage (exact for tasks and buffers, estimated for the HAL) against the board's SRAM limit **before** invoking GCC. Growing arrays count with their full capacity, local arrays that share their room only with the largest one, and the heap with all of its bytes. On AVR, where nothing checks the stack, 256 bytes are kept free for it; deep calls that build long texts can need more.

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

### Executor Sizing

`#builder` passes these as `-D` flags; `#compiler` checks programs against them and counts their SRAM.

| HAL            | `PANIO_MAX_TASKS` | `PANIO_MAX_WATCHERS` | `PANIO_MAX_EVENTS` | `PANIO_MAX_TIMERS` | `PANIO_ISR_RING_CAP` | `sizeof(panio_rt_t)` |
| -------------- | ----------------- | -------------------- | ------------------ | ------------------ | -------------------- | -------------------- |
| `avr`          | 8                 | 8                    | 8                  | 4                  | 16                   | 313 B                |
| `rp2`, `esp32` | 16                | 16                   | 16                 | 8                  | 32                   | 916 B per core       |

Each `spawn`, `async` handler, and `Button` takes one task slot. Each of these takes one event slot:

- a `Button`
- a `Wifi` or `Ble` device with an `on` handler for `connected` or `disconnected`; both events share the slot
- a BLE characteristic with an `on` handler for `write`, however many handlers it has

### Hard Real-Time Boundary

Timing-critical waveforms never execute in user TS:

- Hardware timers, PWM, WS2812/NeoPixel bit-timing (RP2 PIO, ESP32 RMT, AVR cycle-accurate C/asm), and SPI/I2C DMA live inside `runtime/hal-*`.
- User TS only initiates transfers and `await`s IRQ completion.

---

## 5. HAL Boundary (`@0xp/panio/hal` ↔ `panio_hal_*`)

Every MCU family implements the same minimal async C11 surface:

| Primitive                    | Async / IRQ Mechanism                                                   |
| ---------------------------- | ----------------------------------------------------------------------- |
| `clock`                      | Monotonic `u32` ms/us tick + one-shot hardware alarm IRQ                |
| `gpio`                       | Digital in/out, pull-up/down, edge-triggered IRQ (`rise`/`fall`/`both`) |
| `pwm`                        | Duty cycle & frequency via HW timer/PWM slices                          |
| `adc`                        | Single-shot async sample (IRQ/DMA completion)                           |
| `i2c`                        | Async master `write`, `read`, `writeRead` (IRQ/DMA)                     |
| `spi`                        | Async master `transfer` / `write` (DMA on RP2/ESP32, IRQ on AVR)        |
| `uart`                       | Ring-buffered async TX/RX + structured `log()` sink                     |
| `neopixel` _(opt primitive)_ | Raw RGB/RGBW buffer transmit via PIO / RMT / AVR asm                    |
| `wifi` _(capability-gated)_  | Station join, link events, one HTTP GET/POST at a time                  |
| `ble` _(capability-gated)_   | GATT server with a static characteristic table, notify, write events    |

Wi-Fi and BLE work on `picow`, `pico2w`, `esp32-s3`, `esp32-c3`, `esp32-c6`, `esp32-c5` and in `hal-sim`; on other boards `#compiler` reports `NO_RADIO`:

- **Types**: `Hal.wifi` and `Hal.ble` are optional. `WifiRef` and `BleRef` are distinct types, so `new Wifi(...)` and `new Ble(...)` take only their own radio. A program has at most one of each.
- **Opt-in**: `#compiler` reports the radios a program uses as `features`, and `packages/core` passes them to `#builder`, which compiles with `-DPANIO_USE_WIFI=1` / `-DPANIO_USE_BLE=1` and links only those stacks. The C11 functions do not exist without their flag, and an app without radios pays nothing for them.
- **Core 0 owns the radios**: `Wifi` and `Ble` cannot be used in `spawn1` (`CROSS_CORE_DEVICE`); the HAL functions that start an operation return `PANIO_ERR_INVALID` on core 1.
- **Events**: Link changes arrive as `PANIO_EVENT_WIFI` / `PANIO_EVENT_BLE`, writes by a central as `PANIO_EVENT_BLE_WRITE`; none of them changes `sizeof(panio_rt_t)`.
- **HTTP**: `hal-esp32` uses `esp_http_client`, with HTTPS against the certificate bundle of ESP-IDF (`esp_crt_bundle`). `hal-rp2` has its own HTTP/1.0 client over raw lwIP TCP; `https://` fails with `tls_unsupported`.
- **GATT server**: `hal-esp32` registers a static NimBLE table, `hal-rp2` builds its table with BTstack's `att_db_util`. Bonds are not stored.
- **Static BLE limits**, checked by `#compiler`: 16 characteristics, 1024 bytes for all values together, 244 bytes per `text`, and a device name of 1 to 29 bytes of UTF-8, which is what a scan response holds.
- **Values**: The HAL owns them. `bool` is one byte, numbers are 4 bytes little-endian, `text` is UTF-8 without a NUL.
- **SRAM report**: `wifiOverheadBytes` and `bleOverheadBytes` in `BoardManifest` estimate the SRAM of each stack. Boards without a usable radio omit them.

`log()` ends every message with a line break and writes to USART0 on Nano, USART1 (D0/D1) on Micro, USART3 behind the mEDBG bridge on Uno WiFi Rev2, USB CDC on RP2, and UART0 plus USB-Serial-JTAG on ESP32. RP2 firmware also accepts the 1200-baud reset into BOOTSEL on its USB port; Micro firmware has no USB stack.

On ESP32 the GPIO and PWM calls drive the on-board WS2812 LED like a plain LED, until `neopixel` or an input takes its pin over.

### Compile-Time Pin Safety

`#boards` defines each board's physical pins with capability intersections (e.g., `Pin<26, "gpio" | "adc" | "pwm">`). Running `panio init` or modifying `panio.config.ts` regenerates `.panio/board.d.ts`, so invalid pin assignments (e.g. reading ADC from a digital-only pin) surface immediately as TS errors in VS Code.

---

## 6. Build, Toolchain & Cache Architecture

Zero reliance on Python, SCons, or PlatformIO Core.

- **Cache root**: `$PANIO_CACHE_DIR`, default `~/.panio/cache/`
  - `toolchains/`: Managed prebuilt GCC archives (`avr-gcc`, `arm-none-eabi-gcc`, `xtensa-esp32s3-elf-gcc`, `riscv32-esp-elf-gcc`).
  - `sdks/`: Pinned `pico-sdk` (with TinyUSB, the CYW43 driver, lwIP and BTstack) and prebuilt `esp-idf` static component archives. `avr-libc` ships inside the `avr-gcc` archive.
  - `bin/`: The `panio-flasher` binary, which `dist/panio` extracts when it embeds one. A release build in `native/flasher` and then the npm package `@0xp/panio-flasher-<platform>-<arch>` come before it, `PATH` after it; `$PANIO_FLASHER_BIN` replaces the whole lookup.
  - `runtime/`, `tsgo/`, `sim-pkgs/`: What standalone binaries extract (see below). Unused when running from source.
  - `hal/`: Content-hash cached static libraries (`libpanio_hal_<board>_<hash12>.a`), holding the HAL, `panio-rt` and, on RP2, the Pico SDK sources. The hash covers `runtime/include`, `runtime/rt`, `runtime/hal-<family>`, all flags and the toolchain and SDK in use. The radio flags are among them and `hal_*_{wifi,ble}.c` count only when used, so each combination of radios has its own archive.
- **Lookup order**: cache, then `PATH` (`PICO_SDK_PATH` for the Pico SDK), then existing arduino-cli / Homebrew installations. Downloads are pinned by SHA-256.
- **No vendor build system**: `#builder` calls GCC directly. It generates the Pico SDK version headers, linker regions and boot2 checksum, and converts ELF to UF2, Intel HEX and ESP32 images (bootloader, partition table, application) in TypeScript.
- **Incremental build path**:
  1. Parse & check user TS → emit single `build/<board>/app.c` + `build/<board>/panio_gen.h`.
  2. Compile only `app.c`, which defines `int main(void)` on every board, with target GCC (`-std=c11 -Os -ffunction-sections -fdata-sections`).
  3. Link against cached `libpanio_hal_<board>_<hash>.a` (`--gc-sections`).
  4. Convert ELF to target artifact (`.uf2` for RP2, merged `.bin` flash image for ESP32, `.hex` for AVR).
  - Target incremental compile+link time: **< 1.5 s**.
- **Staleness**: `build/<board>/manifest.json` records the artifact, its target, the radio `features` and a content hash of `panio.config.*` and `src/**/*.ts`. `flash` rebuilds when the hash differs; `dev` ignores file events that leave it unchanged.
- **Standalone binaries**: `bun run build:aot` (`scripts/build-aot.ts`) compiles `dist/panio` (CLI) and `dist/panio-sim` (simulator and workbench) with Bun 1.5.0 `--compile --aot --trim`. `--aot-allow-code-from-disk` stays on because both import `panio.config.ts` at run time, and the simulator also the modules of the app. GCC, the OS and apps cannot use files inside the executable, so the first use extracts them:
  - `runtime/` → `runtime/<hash12>/`, by content hash.
  - The TypeScript compiler and its `lib.*.d.ts` → `tsgo/<version>-<platform>-<arch>-<size>/`. `$PANIO_TSGO_BIN` replaces it.
  - `panio-flasher`, when `native/flasher` was built → `bin/`, replaced when its content differs. Otherwise the binary looks beside itself, then in `bin/` and `PATH`.
  - `package.json` and `packages/{hal,std}/src/` (`dist/panio-sim` only) → `sim-pkgs/<hash12>/node_modules/@0xp/panio/`, by content hash.

---

## 7. Flashing & Serial (`native/flasher`, Rust)

Single Rust binary `panio-flasher` handles all USB/Serial/bootloader protocols without Python (`esptool.py` is never used). `packages/flasher` drives it over NDJSON on stdin/stdout; the contract is `native/flasher/PROTOCOL.md`:

| Family                     | Protocol / Crate                              | Auto-Reset / Bootloader Entry                         |
| -------------------------- | --------------------------------------------- | ----------------------------------------------------- |
| **ESP32 (S3, C3, C6, C5)** | ROM bootloader over `serialport`              | DTR/RTS or USB-Serial-JTAG reset                      |
| **RP2040 / RP2350**        | UF2 copy + BOOTSEL USB presence (`nusb`)      | 1200-baud touch or BOOTSEL button                     |
| **Arduino Nano (328P)**    | STK500v1 over UART                            | DTR pulse                                             |
| **Arduino Micro (32U4)**   | AVR109 / Caterina                             | 1200-baud open/close touch + wait for bootloader port |
| **Arduino Uno v2 (4809)**  | UPDI via mEDBG (`hidapi`) or jtag2updi serial | Programmer sign-on                                    |

Serial monitor shares the same Rust port layer to release/reacquire ports cleanly across `panio dev` flash cycles.

---

## 8. Extension Seams

Two strict boundaries are enforced from day 1 so later phases require zero core rewrites. The desktop app is not built yet:

1. **Electrobun 2 Desktop App**: Imports `@0xp/panio` directly. All compiler diagnostics, RAM/flash breakdowns, build progress, flash progress, and serial frames are typed structured events — never scraped from CLI stdout.
2. **Virtual Hardware Simulator**: Because `@0xp/panio/std` and user apps depend only on `@0xp/panio/hal`, `@0xp/panio/hal-sim` runs the same user TS on the host. `createSimBoard(boardId, options?)` returns the `board` for `new Program(board, ...)` and a `SimController`:
   - **Time**: `stepped` (moves only through `advance` / `advanceUs`) or `realtime` (follows the host clock times `speed`; `pause`, `resume`, `setSpeed`). HAL transfers take no virtual time.
   - **Outside world**: `setPin`, `releasePin`, `pulsePin`, `setAdc`, `injectUartRx`, `attachI2c`, `attachSpi`; `onUnmatchedI2c` / `onUnmatchedSpi` supply a device for traffic that has no receiver. SPI requests name the output that the app drove low last, which is the DC pin of a display.
   - **Radios**, on boards that have them: `configureWifi` (IP address, RSSI, `joinError`, `allowRealFetch`), `setWifiRoute` (answers HTTP requests by URL prefix; others fail with `dns_failed` unless `allowRealFetch` is set), `dropWifi`, `bleConnect`, `bleDisconnect`, `bleWrite`. The one central subscribes to every notification.
   - **Devices** decode the bytes on the wire: `VirtualSSD1306` (horizontal addressing), `VirtualST7789` (16-bit color; the address window is the panel), `VirtualBME280`.
   - **State**: `snapshot()` is plain JSON; `subscribe()` streams typed `SimEvent`s.

### Live Workbench (`bun run sim`)

`bun run sim [dir] [--board <id>] [--entry <path>] [--port <n>] [--no-watch] [--no-auto-devices] [--headless]` runs an unmodified project and serves a workbench for it on `http://127.0.0.1:7264`. `--headless` prints the serial log only.

- **Runner** (`SimRunner`, `startSimProject`): runs the app in a Bun `Worker` on a `realtime` clock. The worker provides `@0xp/panio/board` and the `defineConfig` of `@0xp/panio` as virtual modules; other `@0xp/panio/*` imports resolve from the project, then from the installation of `@0xp/panio/hal-sim` (`sim-pkgs/` in the cache for `dist/panio-sim`), so a project needs no `node_modules`. A reload replaces the worker: on request, on `switchBoard`, and when sources or the config change. App errors are reported as `app_error` and end neither the runner nor the server.
- **Auto-devices** (`AutoDevices`): the first bytes of a driver attach its device. I2C `0x3c` / `0x3d` with an SSD1306 control byte (height from the multiplex ratio), I2C `0x76` / `0x77` reading the BME280 chip id, and an ST7789 `SWRESET` or `CASET` on SPI.
- **Server** (`startSimServer`): `GET /` (the workbench, `packages/hal-sim/ui/index.html`), `GET /api/snapshot`, `GET /api/boards`, and the WebSocket `/ws`, which refuses pages of other origins. A client gets `boards` and a `snapshot`, then every `SimEvent`, `app_error`, and `reloaded` followed by a new `snapshot`. It sends `SimCommand`s: `setPin`, `releasePin`, `pulsePin`, `setAdc`, `setBme280`, `injectUartRx`, `pause`, `resume`, `step`, `setSpeed`, `wifiDrop`, `wifiSetRssi`, `wifiMockHttp`, `bleConnect`, `bleDisconnect`, `bleWrite`, `reload`, `switchBoard`. Routes set by `wifiMockHttp` survive a reload.
- **Radio panels**: On wireless boards the workbench shows a Wi-Fi panel (link, SSID, IP address, RSSI slider, HTTP routes, request log, Drop Link) and a BLE panel (advertising and link state, characteristics with their values and notification counts, writes by the central).
