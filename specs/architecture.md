# panio Architecture

Event-driven, zero-`loop()`, zero-GC TypeScript toolchain and runtime for 8-bit AVR and 32-bit ARM/RISC-V/Xtensa microcontrollers.

## 1. Design Goals & Non-Goals

**Goals**

- **No `loop()` paradigm**: `async`/`await`, concurrent static tasks, timers, and hardware-IRQ events across every board.
- **One programming model** spans ATmega328P (2 KiB SRAM), ESP32-S3 (512 KiB) and Pico 2 W (520 KiB).
- **Static task frames** and reference-counted arrays and strings avoid garbage collection. The heap is opt-in (§3).
- **Zero Python**: Bun (TypeScript) host + Rust native flasher/serial + C11 device runtime.
- **VS Code** uses generated board types for pin completion and capability checks. The optional extension adds CLI commands and native completion, hover and diagnostic providers (§8).
- **Portable drivers** use `@0xp/panio/hal` in the simulator. Firmware uses C11 routines emitted by `#compiler` and the target HAL (§5).
- **Headless core**: CLI wraps programmatic APIs so the Electrobun 2 desktop UI plugs in later without architectural rework.

**Non-Goals**

- Running arbitrary dynamic JavaScript or untyped npm packages on MCUs.
- Arduino Core / C++ library compatibility (e.g. Adafruit GFX, FastLED).
- On-device bytecode VM / live REPL in v0.

---

## 2. System Overview

```mermaid
flowchart LR
  Editor["VS Code extension"] --> CLI["panio"]
  CLI --> Core["@0xp/panio (core)"]
  User["User TS + panio.config"] --> Core
  Core -->|"project + board"| Compiler["compiler (Bun TS)"]
  Std["@0xp/panio/std (TS)"] -->|"types"| Compiler
  Boards["boards (TS)"] --> Compiler
  Compiler -->|"C11 + reports"| Core
  Core -->|"app.c + features"| Builder["builder (Bun TS)"]
  Cache["Cached HAL .a + GCC toolchains"] --> Builder
  Builder -->|"firmware"| Core
  Core -->|"BIN / UF2 / HEX"| Flasher["panio-flasher (Rust)"]
  Flasher -->|"USB / Serial / UF2 / UPDI"| MCU["MCU: panio-rt + hal-{avr,rp2,esp32} (C11)"]
```

### Monorepo Layout

The root `package.json` publishes the toolchain, libraries, simulator and runtime as `@0xp/panio`. It exports the core API at the root, `/hal`, `/hal-sim`, `/std` and its listed subpaths, `/tsconfig.base.json` and `/package.json`. The internal imports are `#boards`, `#builder`, `#cli`, `#compiler` and `#flasher`. Each project gets a generated `@0xp/panio/board`. The VS Code extension has its own manifest outside the npm package.

| Path                | Language          | Allowed Package Deps                                     | Responsibility                                                                                                                                           |
| ------------------- | ----------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/hal`      | TypeScript        | _(none)_                                                 | HAL contracts, sized primitives, fixed containers and shared route matching.                                                                             |
| `packages/boards`   | TypeScript        | `hal`                                                    | Board manifests with MCU, pin and bus mappings, PWM resources, memory limits and SDK/flasher config.                                                     |
| `packages/std`      | TypeScript        | `hal`                                                    | Portable stdlib, device drivers, graphics, Wi-Fi, BLE, UDP and HTTP server API (§5).                                                                     |
| `packages/compiler` | TypeScript (Bun)  | `hal`, `boards`                                          | TS validation, async lowering, C11 drivers and route dispatch, memory and task analysis, `.panio/board.d.ts` generation.                                 |
| `packages/builder`  | TypeScript (Bun)  | `boards`                                                 | Managed toolchain/SDK cache, HAL `.a` compilation, incremental GCC compile & link.                                                                       |
| `packages/flasher`  | TypeScript (Bun)  | `boards`                                                 | Thin TS wrapper spawning Rust `native/flasher` (NDJSON over stdio) (port detection, flashing, serial stream).                                            |
| `packages/core`     | TypeScript (Bun)  | `hal`, `boards`, `compiler`, `builder`, `flasher`, `web` | Headless API, project config, route discovery, static assets, templates, typed events and diagnostics.                                                   |
| `packages/cli`      | TypeScript (Bun)  | `core`                                                   | Thin CLI wrapper over `@0xp/panio` (zero business logic).                                                                                                |
| `packages/hal-sim`  | TypeScript (Bun)  | `hal`, `boards`, `web`                                   | Virtual hardware, project simulator, live app server and browser workbench (§8).                                                                         |
| `packages/web`      | TypeScript (Bun)  | _(none)_                                                 | Bundles the pages of `src/web` and what they use into files for firmware and simulator.                                                                  |
| `editors/vscode/`   | TypeScript (Node) | `hal`, `boards`                                          | VS Code extension with native TS7-compatible providers. Runs panio through the CLI.                                                                      |
| `runtime/include`   | C11               | —                                                        | `panio_hal.h` defines the common and feature-specific HAL ABI and the `panio_rt_isr_push` upcall.                                                        |
| `runtime/rt`        | C11               | —                                                        | Cooperative executor, timers, ISR ring buffer, channels and optional reference-counted heap.                                                             |
| `runtime/http`      | C11               | —                                                        | HTTP parsing and framing, typed JSON helpers and optional WebSocket codec.                                                                               |
| `runtime/net`       | C11               | —                                                        | lwIP TCP server and UDP sockets, plus the RP2 SoftAP DHCP server.                                                                                        |
| `runtime/gfx`       | C11               | —                                                        | `panio_jpeg` decoder for monochrome and RGB565 canvases.                                                                                                 |
| `runtime/motion`    | C11               | —                                                        | `panio_stepper_ramp` motion planner shared by the three HALs.                                                                                            |
| `runtime/sd`        | C11               | —                                                        | `panio_sd_spi` SD block protocol used on RP2.                                                                                                            |
| `runtime/pulse`     | C11               | —                                                        | `panio_pulse_proto` pulse encoders and decoders.                                                                                                         |
| `runtime/audio`     | C11               | —                                                        | `panio_pdm_cic` PDM decimator.                                                                                                                           |
| `runtime/hal-avr`   | C11               | —                                                        | Bare-register HAL over `avr-libc` (ATmega328P, ATmega32U4, ATmega4809).                                                                                  |
| `runtime/hal-rp2`   | C11               | —                                                        | HAL over Pico SDK + PIO/DMA (RP2040, RP2350); Wi-Fi and BLE over CYW43 + lwIP + BTstack.                                                                 |
| `runtime/hal-esp32` | C11               | —                                                        | ESP-IDF C drivers, DMA/RMT, one FreeRTOS task per executor, Wi-Fi and HTTP on ESP32, S3, C3, C6 and C5. NimBLE on S3, C3, C6 and C5.                     |
| `native/flasher`    | Rust              | —                                                        | Port discovery, board reset/bootloader entry, flashing, and serial streaming (`panio-flasher` binary, on npm as `@0xp/panio-flasher-<platform>-<arch>`). |

Package boundaries are enforced mechanically via `no-restricted-imports` overrides in `oxlint.config.mts` (blocking forbidden package deps, deep `/src` or `/dist` imports, relative cross-package escapes, and `node:*`/`bun:*` in pure packages).

### Board manifests

`#boards` maps 24 IDs to three HALs. The registry combines 11 original targets, ten iStash variants, `esp32-s3-supermini`, `esp32` and `m5stickc-plus2`. Variants reuse MCU definitions and override pin maps, aliases, USB IDs or memory sizes. `sdkBoard` selects the Pico SDK board header when its name differs from the ID.

| HAL     | Architecture                       | Cores | Board IDs                                                                                       |
| ------- | ---------------------------------- | ----- | ----------------------------------------------------------------------------------------------- |
| `rp2`   | RP2040 Cortex-M0+                  | 2     | `pico`, `picow`, `pico-lipo`, `maker-pi-pico-mini-w`, `feather-rp2040`, `ws-rp2040-round`       |
| `rp2`   | RP2350 Cortex-M33                  | 2     | `pico2`, `pico2w`, `beetle-rp2350`                                                              |
| `esp32` | Xtensa LX6                         | 2     | `esp32` (WROOM-32), `m5stickc-plus2` (PICO-V3-02)                                               |
| `esp32` | Xtensa LX7                         | 2     | `esp32-s3`, `xiao-esp32-s3`, `esp32-s3-n16r8`, `esp32-s3-supermini`                             |
| `esp32` | RISC-V                             | 1     | `esp32-c3`, `esp32-c3-supermini`, `esp32-c3-oled`, `esp32-c5`, `esp32-c6`, `esp32-c6-supermini` |
| `avr`   | ATmega328P, ATmega32U4, ATmega4809 | 1     | `arduino-nano`, `arduino-micro`, `arduino-uno-v2`                                               |

`flashBytes` sizes the RP2 linker region and the ESP32 image headers, partition table and ROM flash geometry. The [board matrix](spec-v0.md#2-target-board-matrix) lists each capacity. Only `esp32-s3-n16r8` (8 MiB), `esp32-s3-supermini` and `m5stickc-plus2` (2 MiB each) declare `psramBytes`.

### Project Checks

`check()` and `build()` read the project config and refresh `.panio/board.d.ts`. `virtualFiles` maps project-relative paths to unsaved text, including routes, pages and public files, for one invocation.

When analysis completes, the core `check()` and `build()` results include two fields from `CheckResult`. Both survive `SRAM_OVERFLOW` and `FLASH_OVERFLOW` diagnostics. Earlier failures and mistakes in the pages (§5) omit both.

- `memory` holds the detailed `MemoryReport` (§4), also sent in the `memory_report` event.
- `report` holds a `ProgramReport` with the active core count, build features, optional `HttpReport` (§5), devices (name, kind, core, pins), channels (name, element type, capacity) and SRAM summary. Each of `tasks`, `watchers`, `events` and `timers` is the maximum needed on any one core.

---

## 3. Language Model ("Static panio TS")

panio compiles a strict, statically analyzable TypeScript subset so standard TS tooling works in VS Code while codegen stays predictable and zero-GC.

### Supported Constructs

- **Program model**: Single declarative `new Program(board, { state, persist, devices })` encapsulating all static reactive `state`, hardware `devices`, tasks (`spawn`, dual-core `spawn1`), timers (`every(ms(n), cb)`), hardware event handlers (`on(event, cb)`), and reactive state watchers (`watch("key", cb)`).
- **Sized primitives**: `u8`, `i8`, `u16`, `i16`, `u32`, `i32`, `f32`, `bool` (branded TS number types mapping 1:1 to C11 `uint8_t`..`float`; plain `number` literals coerce via contextual typing).
- **Mixed signs**: no 32-bit type holds both a `u32` and `-1`, so `#compiler` calculates in 64 bits where a `u32` meets a number that can be negative, and for every `-` with a `u32`. `cond ? value : -1`, `value - 10` and `Math.min(value, n)` log the same as in Bun. `(now - since) >>> 0` stays 32-bit and is the way to subtract times of a clock that wraps. Variables, arrays, parameters and results of plain numbers take the smallest size that holds every value the program stores in them, also through helpers. Struct fields of type `number` are `i32`, as are the elements of a `number[]` field, and so are single numbers in `program.state`, or `f32` if they start with a fraction. Differences from Bun: `+` and `*` wrap past the size of their type (array indices with a `u32` do not, and the total of a `reduce` takes 64 bits where a `u32` could wrap), a value stored in a sized place that cannot hold it wraps (e.g. `const x: u32 = value - 10`), integer `% 0` yields `0` rather than `NaN`, and integer types cannot represent `-0` (so `Object.is(-k, -0)` on an `i32` `0` is `false`).
- **Duration helpers**: Zero-cost compile-time helpers `us(n)`, `ms(n)`, `sec(n)`, `hz(n)` lowered to constant integer ticks.
- **Value types**: `interface` / `type` plain structs, tagged and shape-tagged unions of them (see Unions below), `Result<T, E>`, and compile-time numeric and string `enum` / `const enum` declarations (evaluated at compile time, including auto-increment, numeric constant expressions, ternaries, logicals, comparisons, string `+`, template literals, and intra-/cross-enum references; string enums lower to interned symbols and work in `program.state` and `persist`). Object literals (including local structs, spreads, flash tables, `program.state`, and `Response.json`), object destructuring, and member reads/writes (including `?.`, `??`, compound/logical/update assignments, unions, `Result`, and `program.state`) accept compile-time constant string or integer computed/bracket keys (`{ [KEY]: v }`, `obj[KEY]`, `const { [KEY]: v } = obj`); non-constant computed or bracket keys on non-arrays are `UNSUPPORTED`. Object destructuring supports renaming, short-circuiting default values, arbitrary-depth nesting on plain structs, and destructured object parameters (including default parameter values) in functions, arrow functions, `for...of` and callbacks; rest patterns (`...rest`) and array destructuring (`[a, b]`) are compile errors.
- **Compile-time constant folding**: Pure expressions on compile-time constants fold in `analysis/constants.ts`, including arithmetic, bitwise ops, unary `!`, pure unary `void` (`void 0`), pure comma sequences (`(a, b)`), conditional ternaries (`cond ? a : b`), short-circuiting logicals (`&&`, `||`, `??`), strict/loose equality (`===`, `!==`, `==`, `!=` on matching primitive types and `undefined`), relational comparisons (`<`, `<=`, `>`, `>=` on numbers and well-formed strings), string `+`, template literals whose interpolated parts are strings, booleans, non-finite numbers, or exact integers (fractional floats stay runtime `panio_text_f32`), constant-keyed bracket lookups on constant records/globals/enums, `toString(radix?)` on numbers, booleans and strings, `toFixed(digits?)` on finite floats within the `panio_text_f32` range and non-finite values, `String.fromCharCode(...)` (well-formed UTF-16 sequences; lone surrogates stay runtime), `String.fromCodePoint(...)` (valid scalar code points), `String(x)` (empty, string, boolean, `undefined`, non-finite numbers, and exact integers), and `Number(x)` (empty, numbers, booleans, `undefined`, and constant strings). Untaken short-circuit/ternary branches are not evaluated, and `f32` typing is preserved when a `const` is annotated `f32`, comes from a float-returning `Math.*` call, passes through `Number(...)`, or appears in either branch of a folded ternary.
- **Arrays** use ordinary `T[]` for parameters, results and reactive state. `#compiler` infers capacity and selects storage (see Arrays below).
- **Strings**: literals, which stay in flash, and strings that the program builds with templates, `+`, `+=`, `xs.join(separator)`, `num.toFixed(digits?)`, `num.toString(radix?)`, `String.fromCharCode(...)`, `String.fromCodePoint(...)`, and `String(num)` (see Strings below).
- **Optional values** include `T | undefined` and optional struct fields (`field?: T`). They support `??`, `?.`, `!` and comparisons to `undefined`. Short-circuit logical assignments (`&&=`, `||=`, `??=`) work as statements (not as value expressions). Comma sequence expressions (`a, b`) evaluate left to right in statements, `for` headers and expressions (they cannot evaluate to a whole array), and unary `void expr` evaluates its operand for side effects and yields `undefined` (unawaited async calls under `void` still report `FLOATING_PROMISE`).
- **Channels** use a static single-producer, single-consumer ring buffer. `Channel.length`, `isFull()` and `isEmpty()` read the queued count through `panio_channel_len`. `Channel<T, N>` copies elements between cores, so `T` cannot contain array references or managed strings, even inside structs or unions.
- **Control flow**: `if`/`else`, `switch` (including early `break` inside a `case`), `for`, `for...of`, `while`, `do...while`, and labeled statements (`break label` and `continue label`).
- **Concurrency**: `async function`, `await`, `program.spawn(...)`, `program.spawn1(...)` (dual-core boards only), `program.on(event, handler)`, `program.watch(stateKey, handler)`, `program.watch(read, handler, { interval })`, `program.when(condition, handler, { interval })`, `program.every(duration, handler)`, `program.until(condition)`, `sleep(duration)`.
- **Modules** use static ES imports and exports. Project modules are bundled. Use named imports for compiler intrinsics from `@0xp/panio/board`, `@0xp/panio/hal`, `@0xp/panio/std` and its exported subpaths.

`#compiler` **does not yet lower** array methods beyond those listed below, `Bytes<N>`, `FixedString<N>`, `timeout`, direct `board.hal.*` calls or a standalone `Canvas`.

### Arrays

Create a `T[]` with a literal (including spread) or `new Array<T>(length).fill(value)` with a constant length. `Int8Array`, `Uint8Array`, `Int16Array`, `Uint16Array`, `Int32Array`, `Uint32Array` and `Float32Array` create zeroed buffers of constant length or typed arrays from literals (`Float32Array` searches compare in `f32`), and expose static and instance `BYTES_PER_ELEMENT` plus `byteLength` (folded on fixed lengths, widened to `u32` at runtime, and supported with `?.` and destructuring). Arrays support indexing, `length`, `for...of`, `const` aliases and these methods.

- `at`, `forEach`, `find`, `findLast`, `findIndex`, `findLastIndex`, `some`, `every`, `includes`, `indexOf`, `lastIndexOf`, `reduce`, `reduceRight` and `join` read elements. If a `findLast` or `findLastIndex` callback shrinks a heap array, remaining indices down to `0` pass the element type's zero value rather than `undefined`.
- `map`, `filter`, `slice` and `concat` produce new arrays. `fill`, `reverse`, `sort` and `copyWithin` modify the receiver. `Array.isArray` returns `true` for `T[]` / tuples (and present optional `T[]`) and `false` for TypedArrays and non-arrays.
- `push`, `pop`, `shift`, `unshift`, `splice` and `xs.length = 0` change the length. `splice` returns the removed elements.

| Array                                                   | Storage                                                            |
| ------------------------------------------------------- | ------------------------------------------------------------------ |
| Constant `readonly T[]` or `as const` literal           | Flash                                                              |
| Fixed length or inferred capacity with a known lifetime | Static SRAM, including `program.state` and task frames             |
| No proven bound or a lifetime that requires allocation  | Heap with `memory.heap`, otherwise an error                        |
| Array held by another array, struct or union            | Reference requiring `memory.heap`. The target can still be static. |

- **Length analysis** follows branches, loops, helpers, callbacks and `await`. It tracks constant loop counts, guards and changes by other handlers. A `push` followed by `if (xs.length > 32) xs.shift()` needs 33 slots. Replacing a state array with `[...xs.slice(-31), v]` needs at most 32 for the result. Without `memory.heap`, growth with no proven bound gives `ARRAY_UNBOUNDED`. A proven length above 32,767 gives `LIMIT_EXCEEDED`.
- **Growth** with `push` and `unshift` accepts elements and `...xs` and returns the new length. `splice` cannot spread its own receiver into the insertion. It needs no result buffer if the caller discards the removed elements. `pop` and `shift` return `T | undefined`. Only `0` can be assigned to `length`. Use `push` to append, as `xs[xs.length] = v` is an error. Growth past static capacity logs `panio: array capacity exceeded at <file>:<line>` and calls `panio_hal_reset()`.
- **Iteration** over a statically sized array permits element writes. A length change during `for...of` or a callback, including through a helper or another handler during `await`, gives `ARRAY_ITERATION` unless the compiler can move the array to the heap.
- **Ring buffers** make `shift()` constant time on eligible static arrays. A 2-byte head index advances instead of moving elements. The compiler excludes function results, arrays passed to helpers or held by pointers, and arrays used with `unshift`, `splice`, `sort` or `copyWithin`.
- **Aliases** share an array. Struct elements are values, so change one by replacing it with `xs[i] = { ...r, temp: 1 }`.
- **Parameters**: `xs: number[]` takes every array that TypeScript accepts. The function is compiled once per element type it is called with; flash and SRAM share one copy. A plain `number` next to an array takes any integer in the same copy, and a fraction in a separate `f32` one. An array that grows or is passed to a function gets a header of 8 bytes on AVR (`data`, `length`, `capacity`, `flags`, `watch`), and functions get a pointer to it. A `readonly` array cannot be passed where the function could change it.
- **Array returns** without a heap must always produce a fresh array or always refer to the same existing array, including a parameter. Each call site reserves storage for a fresh result and passes a pointer to the callee. Loops reuse the slot between iterations. A suspending caller keeps the slot in its frame. The memory report names anonymous results after the call, e.g. `getHot()` or `history.filter()`.
- **Filter fusion** turns `xs.filter(f).length` into a count without allocating a result array. This also works for `const { length } = xs.filter(f)` and a local `const` used only for its length in the same function.
- **In-place transforms** let `map`, `filter` and `slice` reuse compatible temporary storage in a chain. The slot holds the largest intermediate result that uses it.
- **Sorting**: `sort` needs a comparator and is a stable insertion sort in place, without extra memory. The comparator cannot change any array, because Bun and the device call it a different number of times.
- **Callbacks** are inline functions or names of functions, with `(element, index)`, or `(result, element, index)` for `reduce` and `reduceRight`, which need an initial value. Inline ones run in place, as part of a loop, and can change the variables around them. `async` callbacks, `thisArg` and the parameter for the array itself are errors. `includes`, `indexOf` and `lastIndexOf` do not take objects.
- **Order**: C does not define the order of operands, so an expression where it matters is an error. Passing an array along is not a read of its elements.
- **Bounds**: every index is checked. `xs[i]` is `T | undefined`; using it unchecked, also in a template, is a compile error. `xs[i]!` out of range gives the zero value. A constant index outside the capacity is a compile error; any other write out of range is dropped, also between the length and the capacity, where Bun would make the array longer.
- **Nested state**: `state: { led: { isOn: true } }` compiles to flat fields such as `led_isOn`, to any depth. Read, assign and destructure the fields one by one. An object of fields has no value of its own, so replacing or passing it is `UNSUPPORTED`. A variable that holds the initial state only goes to `new Program`; any other use is `STATE_TYPE`.
- **State**: `program.state` can hold arrays, written where the state is declared. `program.watch("xs", (xs) => ...)` fires after any write to an element and any change of the length, also through an alias or a helper and also of an equal value, at most once per cycle. It gets no previous value. A write that is dropped does not fire, nor does `pop` on an empty array. `fill`, `reverse`, `sort` and `copyWithin` fire if they had anything to change.
- **Static state replacement** builds a fresh array next to the old one, copies it over and fires the watcher. `ARRAY_REPLACED` reports aliases that could still use the old contents, including across `await`. Read the field again after replacement or enable the heap.
- **Static local arrays** live in task frames for functions that can suspend. Otherwise the compiler pools eligible buffers in per-core C `union`s. Functions can share a pool only if neither can call the other. The compiler excludes functions used on both cores and arrays with managed elements. If either array has a header, the element types must match.
- **Elements**: sized primitives, `bool`, strings, fixed-shape objects, unions and arrays. Never `any`, index signatures, or types that contain themselves, such as `type Tree = (Tree | number)[]`.
- **Nested arrays** require `memory.heap`. Array elements and struct or union fields hold references, so `rows[0]!.push(1)` changes the row for every alias. The rows of `number[][]` share one element type wide enough for all stored values. `rows[i]?.[j]` and `rows[i]?.length` work, and `rows[i]!` out of range yields an empty array. `program.watch("rows", ...)` fires only for changes to the outer array.
- **Heap allocation** requires `memory: { heap: <bytes> }` in `panio.config.ts`. The reference-counted allocator in `runtime/rt/panio_heap.c` uses a static SRAM region only when the generated code allocates. Heap arrays grow as space permits, up to 32,767 elements. Allocation failure logs `panio: out of heap at <file>:<line>` with requested, used and peak bytes. Exceeding the length limit or exhausting the heap calls `panio_hal_reset()`.
- **Array pointers** require `memory.heap`. A `let` array, `cond ? a : b` and a function result that selects between arrays point to array headers, including static ones. All targets of a pointer must have the same element type. Array parameters cannot be reassigned.
- **Reference counts**: a header and its elements are separate allocations, so growing never moves the header. Variables, state fields and results hold a reference; parameters borrow the one of the caller, which keeps the array of a `let` or a state field alive for the whole call. A handler holds the array that it watches until its run ends. References are given back at the end of the statement or block, also by `break`, `continue` and `return`. An array, static ones included, or a struct holds a reference to every array and string in it. Replacing or removing an element, and freeing the array, gives those back; in a union only those of the variant that it is. A new value is counted before the old one is given back. There are no cycles, because no type can contain itself, so there is no GC.
- **Heap reassignment** such as `xs = xs.filter(f)` can reuse a writable heap array when its reference count is one. This also applies to `map` and `slice`. The element types must match, the assignment must not suspend and the transform must not need the old array again. A watched field fires either way.
- **State on the heap**: a field that code can still use after it is replaced, or that gets an array with a name, holds a pointer, and `ARRAY_REPLACED` does not apply to it. `program.state.xs = ys` shares `ys`; assigning the array that it already has does nothing. The old array lives on for its names, and no longer fires `watch`. One array cannot be the value of two watched fields. As in Bun, writes through a name that never stands for an array read from `program.state` do not fire; if a name can stand for both, C fires `watch` for every write while the field has the array.
- **Heap and dual-core**: the allocator and the counts are not atomic, so core 1 can neither create, change nor read an array on the heap, nor use a state field that holds a pointer (`CROSS_CORE_ARRAY`). In a program that builds and keeps strings, core 1 can neither build one nor use a state field with a string (`DYNAMIC_ALLOC`).
- **Dual-core**: an array that anything changes belongs to one core, also through `readonly` names; the others can be read from both.

### Unions

- **Shape**: a union of plain structs told apart either by one property with literal types (strings, booleans or numbers), e.g. `{ kind: "temp"; at: u32; celsius: f32 } | { kind: "reset" }`, or by their keys when every pair of distinct variants has a key required in one and absent from the other, e.g. `{ error: WifiError } | { ip: string }` (including inferred-return object literal unions). Other unions of structs are an error. `req.json<T>()` only decodes unions with a literal tag.
- **Layout**: `struct { tag; <shared fields>; union { ... } as; }`. For shape-tagged unions, `tag` is a hidden `uint8_t` (or `uint16_t` above 256 variants) and user fields named `tag` or `as` stay inside `as`. Fields that all variants have with the same type are next to the tag, so they can be read without a check. A variant without other fields has no member in `as`.
- **Narrowing** follows TypeScript: `if (e.kind === "temp")`, `switch (e.kind)` and `"key" in obj` (with a compile-time constant string key on plain structs, unions and `Result`; optional properties must be compared to `undefined`) give access to the fields of the variant, and `e` can then be passed on as that variant. `"key" in obj` reflects the struct's compiled fields (excess keys dropped from a wider `const` record or spread are absent). Reading a field present on only some variants (via `.`, `?.`, `??`, `=== undefined`, or destructuring) lowers to a tag-checked optional value when all variants that have it agree on its inner type. A variant can be stored wherever the union is expected.
- **Zero value**: the first variant in canonical (generated-type) order — not necessarily source declaration order — with zeros, empty strings and empty arrays. It is what `xs[i]!` gives out of range.

### Strings

- **Storage** defaults to `const char *`. Programs that keep runtime-built strings use `panio_string_t` with `chars`, `length` and `flags`. Literals stay in flash. Only strings flagged `PANIO_STR_HEAP` participate in reference counting.
- **Lines of a UART** share one buffer per device. With `memory.heap`, a program that reads them keeps copies. Without one, keeping a line after the next `readLine()` or in the state is `BORROWED_TEXT`.
- **AVR programs using `Uart.readLine()`** also need `panio_string_t` to distinguish RAM from flash. In unmanaged mode, `PANIO_STR_RAM` marks a borrowed view of the device’s line buffer, which the next line can overwrite. Converting a device string to a managed string copies the text to the heap.
- **Built strings** from templates, `+`, `+=`, `join`, `num.toFixed(digits?)` (constant integer `0..6`, default `0`; exact on integer types and exact IEEE 754 `f32` decimal rounding without exponential notation), `num.toString(radix?)` (default base 10; constant integer `2..36` on integers, base 10 on `f32`), `String.fromCharCode(...codes)` (wraps each number via `ToUint16`, pairs adjacent UTF-16 surrogates into 4-byte UTF-8, and replaces lone surrogates with U+FFFD), `String.fromCodePoint(...codes)` (encodes Unicode scalar values as 1–4 byte UTF-8; out-of-range or non-integer compile-time constants give `NUMBER_RANGE`, while invalid runtime values or surrogates emit U+FFFD), and `String(num)` need `memory.heap` when kept at runtime. Keeping one without a heap gives `DYNAMIC_ALLOC`. `text += part` on a local string adds in place, without a copy, when nothing else holds the string. Text sent straight to `log`, a device or a `Response` (including `Response.json`) needs no heap. Devices use bounded buffers, and `Uart.write()` reports `buffer_overflow` if the message does not fit. `bool.toString()` and `String(bool)` return flash `"true"` / `"false"`, `String()` returns `""`, `String(undefined)` returns `"undefined"`, and `str.toString()` / `String(str)` return the string directly without heap allocation (preserving borrowed-text tracking). `String(x)` rejects runtime structs and arrays with `UNSUPPORTED`.
- **Embedded NUL (`\0`)**: `panio_string_t`, `panio_http_slice_t`, JSON encoding, and compile-time string views preserve embedded `\0` bytes across `length`, `===`, `Object.is`, `<`/`>`, search methods, `charCodeAt`, `codePointAt`, and concatenation. `log()` (`panio_hal_uart_log`), `Uart.write()`, BLE text writes, and unmanaged `const char *` storage/helpers treat strings as NUL-terminated C strings and stop at the first `\0`.
- **`log`** writes each message as one line, which it formats in a stack buffer as large as its numbers, booleans and constants can get, up to 64 B on AVR and 256 B elsewhere. A longer message, e.g. with a string or a `join`, goes on in the next line. In programs that build and keep strings, it moves to the heap first, as long as that has room.
- **Order**: every part is evaluated once, from left to right. If a part of a `log` calls a function of the program, all parts run before any of the message is written. In programs that keep strings on the heap, so does every part that does more than read a value, before the message takes memory there. Without a heap, a `join` of an array that a later part changes is `EVALUATION_ORDER`.
- **Operations**: `===`, `!==`, `<`, `<=`, `>`, `>=` (in UTF-16 code unit order), `switch`, non-allocating `startsWith`, `endsWith`, `includes`, `indexOf`, `lastIndexOf` (with optional UTF-16 position/endPosition), `charCodeAt` (`f32`, `NaN` out of range; use `s.charCodeAt(i) | 0` or `s.codePointAt(i) ?? 0` for exact 32-bit integer arithmetic/hashing) and `codePointAt` (`u32 | undefined`), and `includes`, `indexOf` and `lastIndexOf` of a `string[]` compare the text. `length` counts UTF-16 units, as in JavaScript, although the text is stored as UTF-8.

### Disallowed (Hard Compile Errors with Source Spans)

- `any`, dynamic property access/mutation, prototypes, `eval`, runtime reflection, enum reverse mapping (`E[x]`), runtime enum objects (`const o = E`), non-constant enum initializers, merged enums and `declare enum`.
- Structs that change while another variable or an array holds a part of them.
- `for` counters that wrap before they reach their limit, e.g. a `u8` below 256.
- Closures that escape their stack or task frame.
- Without `memory.heap`, arrays with no proven bound, nested arrays, array fields in structs or unions and runtime-built strings that the program keeps.
- Exceptions (`try`/`catch`/`throw`) — use explicit `Result<T, E>`.
- Recursion in `async` functions (prohibits static frame sizing).
- Conditions of `when` and `until` and functions of `watch` that are not async and do more than read state and devices (`CONDITION`), or that read what changes without waking the executor: the clock, `Math.random()`, a channel, a `Stepper` position, the link of a `BleCentral`, or whether a WebSocket or a stream is open.
- Registrations (`spawn`, `spawn1`, `on`, `every`, `watch`, `when`) and device construction outside module level.
- Promises that are neither awaited nor spawned.
- Expressions whose result depends on operand order, which C11 leaves unspecified, or that `await` after another operand was read.
- Constants outside a fixed range (`NUMBER_RANGE`): a `NeoPixel` index past the strip, brightness, duty, speed or HSV ratios outside their range, `clamp` with its limits swapped, `toString` with a radix outside `2..36` or non-integer, and `String.fromCodePoint` with a non-integer or out-of-range (`0..0x10FFFF`) constant code point.

### Warnings for Likely Mistakes

These programs compile, but do not do what they say. When the compiler cannot tell, it stays silent.

| Code                 | Reported                                                                                                  | Silent                                                                                                                                              |
| -------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IGNORED_RESULT`     | The `Result` of `init`, `start`, `connect` and other setup calls is discarded                             | `const _ready = await oled.init();`, or a call of `isConnected()` or the like anywhere                                                              |
| `DEVICE_NOT_STARTED` | A device is used, or a radio or server created, and nothing calls its start method                        | Devices that need no start                                                                                                                          |
| `NOT_SHOWN`          | A canvas or strip is drawn on and nothing calls `flush()` or `show()`                                     | A canvas that another display copies                                                                                                                |
| `FLOATING_INPUT`     | `Button` without `pull`, or `In` without a pull argument                                                  | Any explicit `pull` (including `"none"`), `In` with `HIGH`/`LOW`/`NONE`, and buttons that the board itself wires                                    |
| `BLOCKING_LOOP`      | A loop without `await` that never ends, or waits for the clock, a pin, or a value only other tasks change | Waits below 1 ms, pin waits with a `nowUs()` limit, values the other core writes, a lone `spawn1` task, and clock or pin waits in module-level code |
| `CLOCK_WRAP`         | `now() < deadline` with `deadline = now() + n`, and `now() - since < n`                                   | `(now() - since) >>> 0 < n`                                                                                                                         |
| `SLOW_HANDLER`       | An `every` handler whose certain, constant sleeps last at least as long as its interval                   | Sleeps that depend on a condition or a variable                                                                                                     |
| `WATCH_CYCLE`        | A watcher that always steps, flips or rewrites its own field, or two that always step each other's        | Writes under a condition, after an `await`, or of a constant                                                                                        |
| `DIVISION_BY_ZERO`   | `/` or `%` by a constant 0                                                                                | A constant dividend such as `1 / 0`, and divisors that a condition tests                                                                            |

All of them except `DIVISION_BY_ZERO` need a program without errors.

---

## 4. Async Lowering & C11 Executor (`panio-rt`)

panio lowers `async` TypeScript into **C11 `switch (state)` stackless state machines**. The executor uses static frames on AVR, RP2 and ESP32, including in programs that opt into a heap.

### Lowering Shape

Each `Program` and `async function` compiles to:

1. A flat `panio_state_t` for `program.state` with one dirty bit per watched field. Scalar assignments compare the old and new values. Arrays (§3) mark writes through their aliases and helpers. In Bun, `@0xp/panio/std` wraps state and its arrays in a `Proxy`.
2. Static peripheral instances for `program.devices` with compile-time pin collision and cross-core peripheral ownership checks, plus only the C11 driver functions the app uses.
3. For each `async function`, a flat frame `struct` containing `uint8_t state`, locals live across `await` points, and a `union` of awaited child frames, paired with `panio_poll_t fn_poll(void *frame, const panio_ctx_t *ctx)`.
4. Every `program.spawn(...)`, `program.spawn1(...)`, `program.on(...)`, `program.watch(...)`, `program.when(...)`, and `program.every(...)` registration emits statically allocated frames in BSS.
5. An `async` handler has one frame, so its runs never overlap. Parameterless `on` handlers count up to 255 pending triggers. Value handlers, `every`, `watch` and `when` coalesce pending runs. BLE byte writes use a FIFO (§5).

### Dual-Core Execution (`spawn1`)

On all RP2 and Xtensa boards, `.panio/board.d.ts` exposes `program.spawn1(...)`. The compiler rejects it on single-core boards.

- **RP2040 / RP2350**: Launches a second bare-metal `panio-rt` executor via `multicore_launch_core1()`. Cross-core wakeups use the SIO FIFO IRQ, or the target core's alarm IRQ when `persist` reserves the FIFO for flash lockout.
- **Classic ESP32 and ESP32-S3** pin the core 1 executor via `xTaskCreatePinnedToCore(..., 1)`. Cross-core wakeups use `xTaskNotifyGive()`.
- **Cross-core access** promotes primitive `program.state` fields used on core 1 to C11 `_Atomic` with cross-core dirty-bit wakeup. Use `Channel<T, N>` for streams. The compiler rejects sharing a device, bus, ADC or the NeoPixel output between cores, even across different `Analog` pins or strips.

### Static Memory Budget

`#compiler` checks the SRAM budget before invoking GCC. `MemoryReport` counts task frames, device buffers, channels, array capacities, the largest buffer in each shared pool and the full heap region when emitted. `memory.ts` accounts for these additional costs.

- Each executor in use counts once, so the one of core 1 only with `spawn1`.
- The HAL and enabled stacks use manifest estimates. `httpOverheadBytes` (8192 B on ESP32, 16896 B on CYW43) adds to `wifiOverheadBytes` and the per-connection buffers. BLE adds `bleOverheadBytes`.
- A camera uses one frame in SRAM or two in PSRAM. Only PSRAM frames add `MemoryReport.psramBytes` and `psramLimitBytes`. Each frame costs two bytes per pixel for RGB565, one for grayscale or an estimated one per five pixels for JPEG.
- On AVR, `stackBytes` adds a 256 B stack margin to `totalSramBytes`. Deep calls that build long strings can need more.

### Cooperative Executor Loop

```
boot -> panio_hal_init() -> init devices and tasks -> repeat:
  1. Drain the ISR ring and dispatch dirty state watchers
  2. Fire due timers and wake sleeping tasks
  3. Poll runnable tasks
  4. Once no watcher and no task has anything left to do, check watched functions and the conditions of `when` and `until`
  5. Repeat while work remains
  6. Arm the next deadline, mask IRQs and recheck pending work
  7. Wait for an interrupt or task notification
```

### Conditions

- `program.when(condition, handler)` runs the handler each time that the condition becomes true, also if it holds at the start. A condition that is true for less than one cycle goes unseen.
- `await program.until(condition)` pauses a task until the condition holds. With `{ timeout }` it gives a `Result<void, "timeout">`. It always ends the current cycle first, so a loop of met conditions leaves others their turn. When time is up, the condition is checked once more.
- `program.watch(read, handler)` runs the handler with the new and the previous value when `read` gives another boolean, number or string than before, compared like `Object.is`. It does not run at the start. A value that changes and returns within a cycle goes unseen. Arrays need `watch("xs", ...)`. Without a heap, it cannot give the text of a BLE characteristic (`BORROWED_TEXT`).
- The function of `watch` and `when` can be async, and may then do whatever a handler of `every` may do. It runs as a task of its own from the start of the program: it runs to its end, its result is handled, and the next run follows after a pause. The pause is 100 ms, or the `interval` in the third argument, so a value is only as fresh as the last run. Reads that cost something, such as network requests or battery power, need a longer one. The first value of `watch` starts no handler, and a condition of `when` counts as false before its first run. What decides is that the function returns a promise, so `() => f()` with an async `f` works too. `until` takes no async condition.
- Each async function of `watch` or `when` takes one task, and an async handler another one: there are 16 on RP2 and ESP32 and 8 on AVR. On the board, the first run starts after all module-level code. In the simulator, `watch` starts it at the call, so set state before the `watch` call. Without a heap, an async `watch` cannot give a text that the next one replaces, such as a UART line, an HTTP body, or the address or network name that a `Wifi` method gives (`BORROWED_TEXT`).
- Runs of one function never overlap and block nothing else. They go on while a handler is running. That handler then runs once more with the latest value, and its `prev` is the value of its own last run. The function that `watch` and `when` return ends all of this: the result of a run that has not ended is dropped.
- Other conditions and watched functions only see settled state: a cycle checks them after its tasks and watchers, and ends with the first handler or task that one of them starts. The next check goes on from there, so one that keeps changing its own condition leaves the others their turn.
- An `In` in one of them gets an edge interrupt. Writes to state that both cores use wake the executors of both. In Bun, `@0xp/panio/std` checks conditions once everything has settled after a state change, and every millisecond.

### Persistent state

`PANIO_USE_PERSIST` adds `runtime/persist/panio_persist.c` and one core 0 task. A setter on either core moves the deadline of the save to `debounce` from now, or to `limit` after the first unsaved change if that comes first. The task sleeps until the deadline that it knows and looks again, so later changes do not wake it. It compares a snapshot with the last save and skips unchanged values. `deepSleep` finishes pending writes. Boot restores state and watcher baselines before module statements. A failed write logs once, leaves RAM intact and retries on the next change.

Each record has a format and length word, a wrapping sequence number, CRC-32 and pairs of 32-bit words. FNV-1a identifies each typed field path and each string literal by text. Other values use the numeric bits. The newest valid record stays intact until another is complete. SRAM accounting includes the record, rounded to pages on RP2, and runtime and HAL overhead.

Use this for settings. AVR EEPROM allows 100,000 writes per cell. RP2 and ESP32 flash typically allow 100,000 erases per sector, depending on the chip.

- AVR alternates EEPROM halves. The executor checks readiness between changed bytes and commits the format byte last. UPDI erases only flash pages in the image so EEPROM survives programming.
- RP2 appends 256 B pages in two 4 KiB sectors below BTstack and the RP2350-E10 reserved block. `flash_safe_execute` masks interrupts and locks out the other core in RAM. A busy DMA read from flash defers the write. Only these builds reduce the linker region and app flash limit by 16 KiB on RP2040 or 20 KiB on RP2350.
- ESP32 alternates two NVS blobs in the final 32 KiB. Only these builds shorten the factory partition and add the `panio` partition. Boot skips unreadable blobs and recreates the partition if NVS reports no free pages or an incompatible version. The merged image overwrites default NVS at `0x9000`.

### Deep sleep and wake

`deepSleep({ after, pin, level })` ends the current boot. Timer and pin wake can be armed together. Either starts a cold boot, and `wakeReason()` reports the cause. With neither source, only reset wakes the board.

- ESP32 uses ESP-IDF timer and GPIO wake sources. The compiler validates the wake pin against the chip. On M5StickC Plus2 the HAL latches `POWER_HOLD` high with pad hold through deep sleep.
- RP2 uses dormant mode for pin-only wake. Timed sleep uses `sleep_ms` (WFE) on RP2040 and a POWMAN alarm on RP2350. Watchdog scratch registers carry the reason across reboot.
- AVR uses watchdog interrupts on ATmega328P and ATmega32U4, or the RTC periodic interrupt on ATmega4809. A marker in `.noinit` survives the reset on wake.

### Executor Sizing

`#builder` passes these as `-D` flags; `#compiler` checks programs against them and counts their SRAM.

| HAL            | `PANIO_MAX_TASKS` | `PANIO_MAX_WATCHERS` | `PANIO_MAX_EVENTS` | `PANIO_MAX_TIMERS` | `PANIO_ISR_RING_CAP` | `sizeof(panio_rt_t)` |
| -------------- | ----------------- | -------------------- | ------------------ | ------------------ | -------------------- | -------------------- |
| `avr`          | 8                 | 8                    | 8                  | 4                  | 16                   | 312 B                |
| `rp2`, `esp32` | 16                | 16                   | 16                 | 8                  | 32                   | 844 B per core       |

Each `spawn`, `spawn1`, suspending handler and `Button` takes one task slot on its core. `HttpServer` reserves an additional `maxConnections` tasks on core 0. Event slots are counted per source.

- One per `Button` or `Ultrasonic` and two per `RotaryEncoder`
- One per `In` with edge handlers
- One per `Wifi` or `Ble` device with a `connected` or `disconnected` handler, shared by both events
- One per BLE characteristic with a `write` handler, shared by all its handlers

### Hard Real-Time Boundary

The HAL drives timers, PWM and NeoPixel output (RP2 PIO, ESP32 RMT, AVR cycle-timed C and assembly). Driver calls start async transfers. IRQs or worker tasks signal completion to the executor.

---

## 5. HAL Boundary (`@0xp/panio/hal` ↔ `panio_hal_*`)

All three HALs implement the common functions in `runtime/include/panio_hal.h`. A successful async start returns `PANIO_OK`. Buffers stay valid until the HAL writes the result and posts one `PANIO_EVENT_TASK_WAKE`. A rejected start produces no wake.

| API             | Implementation                                                                               |
| --------------- | -------------------------------------------------------------------------------------------- |
| Clock and sleep | Wrapping `u32` ms/µs ticks, one-shot alarm, IRQ wait, reset, deep sleep and wake reason (§4) |
| GPIO and PWM    | Digital input/output, pad-dependent pulls, edge IRQs and timer-driven duty cycles            |
| ADC             | Async single-channel read scaled to 0..65535                                                 |
| I2C and SPI     | Async master transfers. SPI lengths use `size_t` to accommodate full framebuffers.           |
| UART            | Async TX/RX and `log()`                                                                      |
| NeoPixel        | RGB/RGBW buffers via PIO, RMT or cycle-timed AVR output                                      |

### Radios

All ESP32 and CYW43 boards support Wi-Fi. The pinned ESP-IDF build lacks NimBLE on `esp32` and `m5stickc-plus2`. The other wireless boards expose both radios. The compiler reports `NO_RADIO` for missing capabilities. Core 0 supports one `Wifi`, one `HttpServer`, one `Ble`, one `BleCentral` and up to four `UdpSocket` devices per program.

- `PANIO_USE_WIFI` enables station and SoftAP modes. `wifi.setPowerSave(enabled)` selects modem sleep on ESP32 or the CYW43 power management policy. `wifi.startAp` accepts a 1..32 byte SSID, an empty password for an open AP or 8..63 UTF-8 bytes for WPA2, and channel 1..13 (default 1). `wifi.isApActive()` and `wifi.apIp()` report state. `wifi.stopAp()` shuts down the AP.
- One station connection attempt or HTTP client request runs at a time. ESP32 uses `esp_http_client` and the ESP-IDF certificate bundle for HTTPS. RP2 uses HTTP/1.0 over raw lwIP TCP and returns `tls_unsupported` for HTTPS.
- Wi-Fi texts share three buffers per device: station IP (`ip`, `connect`), AP IP and SSID (`apIp`, `startAp`), and HTTP body (`httpGet`, `httpPost`). With `memory.heap`, a program that keeps such a text gets a copy. Without one, keeping it in state, a channel or across another read of the same buffer is `BORROWED_TEXT`.
- `PANIO_USE_UDP` adds `panio_udp_lwip`, with four slots and bounded receive queues. A full queue drops new arrivals. UDP-only builds link no `panio_http_*` or `panio_hal_tcp_*` server symbols.
- `PANIO_USE_BLE` enables the GATT server. ESP32 registers a NimBLE table and RP2 builds one with BTstack’s `att_db_util`. Device names take 1..29 UTF-8 bytes. Up to 16 characteristics share 1024 B for values. A `bool` takes one byte, numbers take four little-endian bytes and `text` or `bytes` values have `maxLength` 1..244 B.
- `PANIO_EVENT_WIFI` and `PANIO_EVENT_BLE` report link changes. A central write updates the value and posts `PANIO_EVENT_BLE_WRITE`. For `bytes` characteristics with write handlers, `PANIO_BLE_PROP_WRITE_FIFO` queues each payload with a 3 B header in a shared 1024 B RX FIFO. A full FIFO or ISR ring drops the newest event. `panio_hal_ble_char_take_write` delivers queued writes in order per characteristic.
- `get()` of a `text` characteristic reads into one buffer per characteristic, and each `write` handler has its own. With `memory.heap`, a program that keeps such a text gets a copy. Without one, keeping it after the handler, or after the next `get()` of the same characteristic, is `BORROWED_TEXT`. So is a `log` with such a text in front of a function that reads the same characteristic.

### File-based web server

`packages/core/src/api.ts` discovers route modules in `api.path` and the files to serve in `web`. The compiler and simulator use `createRouteTable` from `@0xp/panio/hal`. It strips terminal `route` and `index` names, sorts literal segments before `[param]` and detects conflicts. Only modules with handler exports become routes. Firmware supports up to 255 route handlers. See the [server API and defaults](spec-v0.md#file-based-web-server).

- The files to serve are what `bundleWeb` of `#web` makes of the pages, which are all `*.html` files in `web`, and everything in `<web>/public` as it is. `check`, `build` and `size` each run the bundler once, and only for projects with pages. A bundled asset is named after its URL, such as `src/web/index.js`. Files from outside `web` have `_.._` for each folder above it. In C, two URLs share an array only if they share the bytes.
- Bun keeps what it knows of folders, packages and `tsconfig.json` files as long as a process runs. `#web` notes what each bundle has read and makes Bun read that again before the next one, so `dev` and the simulator follow upgraded packages.
- Problems of the bundler are `WEB_BUNDLE` errors with a file, line and column. So are imports in scripts inside a page that neither a URL, a public file nor an import map answers, since Bun does not bundle those scripts. A page and a public file at the same URL are a `ROUTE_CONFLICT` error. Neither reaches the compiler, so core adds them to its diagnostics and drops the output.
- `checkWebTypes` of `#compiler` typechecks the scripts in `web` in a TypeScript process of its own, at the same time as the program. Two processes take less time than one for both. There is none without `.ts`, `.tsx`, `.js` or `.jsx` files outside `public/`. Scripts inside HTML are not typechecked.
  - `<web>/tsconfig.json` decides on options and files. Without one, all scripts but `*.test.*` and `*.spec.*` are checked with the options of the device code plus DOM types, `react-jsx`, JavaScript files and imports of images, fonts, media, text and CSS modules.
  - One mistake is one error. Problems of the bundler hide type errors, a broken config hides those in the code, and what the program reports already is left out. So are errors in `node_modules` and all but the first JSX element without types.
- A config with `api.static`, and files in `src/public` unless `web` or `api.path` is there, are `CONFIG_INVALID`.
- `check` reads asset sizes. `build` embeds each file once with a MIME type and ETag, using gzip only if smaller. A directory and its `index.html` share the same bytes. `FLASH_OVERFLOW` warns for oversized raw assets and fails the build if the stored bytes exceed application flash.
- `HttpReport` counts routes and asset URLs, sums unique file bytes and reports the connection and buffer limits. The CLI prints it after `check` and `build` in text mode.
- `PANIO_USE_HTTP` adds the HTTP and JSON runtime and the lwIP TCP server. Generated C11 keeps route and asset tables in flash. Each connection owns a task, handler frame, RX/TX buffers and scratch space. Framing reserves 16 RX and 10 TX bytes, limiting `rxBufferSize` to 65519 and `txBufferSize` to 65525.
- The dispatcher matches routes before files. `GET` and `HEAD` serve flash assets directly and honor `If-None-Match`. `req.json<T>()` decodes against a compile-time schema. `Response.json` writes typed values into the reply buffer. Keeping borrowed request data beyond the request needs `memory.heap`.
- `Response.text`, `Response.html`, `Response.json`, `Response.redirect` and `Response.error` produce a single reply. `Response.stream` and `Response.sse` send chunks as the writer runs.
- An exported `WS` handler enables `PANIO_USE_WS`, which adds `panio_ws` and socket state only for those builds. With more than one slot, firmware reserves the last one for short requests and rejects excess streams or upgrades with 503.

### Optional runtime modules

`#compiler` reports the features needed by generated C11. Core passes them to `#builder`. WebSockets imply HTTP, HTTP and UDP each imply Wi-Fi, and BLE central implies BLE. `flags.ts` emits `PANIO_USE_*` defines and `runtime.ts` selects matching sources.

| Feature             | Runtime                                                                                                                                                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PANIO_USE_STEPPER` | Four STEP/DIR slots share the fixed-point trapezoidal `panio_stepper_ramp` planner. Short moves can be triangular. ESP32 uses GPTimer, RP2 uses hardware alarms, and AVR uses Timer1 or TCB2 on ATmega4809.                 |
| `PANIO_USE_PSRAM`   | The S3 N16R8 uses the `dio_opi` SDK for octal PSRAM. Quad modules use `dio_qspi` and early `ESP_SYSTEM_INIT_FN` hooks to initialize PSRAM and add it to the ESP-IDF heap. LX6 also enables the PSRAM cache workaround.      |
| `PANIO_USE_CAMERA`  | `espressif__esp32-camera` drives DVP on classic ESP32 and ESP32-S3. `Camera` uses I2C1 for OV2640, OV3660 or OV5640 sensor control. `usePsram` also enables `PANIO_USE_PSRAM`.                                              |
| `PANIO_USE_SD`      | ESP-IDF mounts FATFS over SPI on all ESP32 boards and over 1-bit SDMMC on classic ESP32 and ESP32-S3. RP2 uses pure C11 `panio_sd_spi` with CMD59 and CRC16 verification, plus ChaN FatFs from the Pico SDK’s TinyUSB tree. |
| `PANIO_USE_JPEG`    | `decodeJpegToCanvas` calls the pure C11 `panio_jpeg` decoder. It draws to `"rgb565"` or `"mono1"` with threshold or 4×4 Bayer dithering.                                                                                    |

`#compiler` also lowers the classes of three more Track B features to C11 for ESP32 and RP2. It reports `UNSUPPORTED` for pulses and audio on AVR, and `NO_RADIO` for `BleCentral` on boards without BLE.

| Feature                 | Runtime                                                                                                                                                                                              |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PANIO_USE_PULSE`       | `Pulse` TX, RX and TX/RX use ESP32 RMT or RP2 PIO. `panio_pulse_proto` covers `DShot` 150/300/600 with bidirectional GCR and extended telemetry (EDT), `IrNec`, `DHT11`, `DS18B20` and `Ook433`.     |
| `PANIO_USE_BLE_CENTRAL` | `BleCentral` uses NimBLE GATTC on ESP32 and BTstack `gatt_client` on CYW43. Peripheral-only firmware incurs 0 B of central overhead.                                                                 |
| `PANIO_USE_AUDIO`       | `AudioInput` and `AudioOutput` use ESP32 `esp_driver_i2s` or RP2 PIO with chained ping-pong DMA. I2S carries 16-bit PCM. Raw PDM input uses the shared third-order `panio_pdm_cic` decimator (64:1). |

### Board-specific I/O

`log()` ends every message with a line break and writes to USART0 on Nano, USART1 (D0/D1) on Micro, USART3 behind the mEDBG bridge on Uno WiFi Rev2, USB CDC on RP2, and UART0 on ESP32. ESP32 targets with USB-Serial-JTAG also log there. RP2 firmware accepts the 1200-baud reset into BOOTSEL on its USB port. Micro firmware has no USB stack.

On ESP32 boards with `rgbLedPin`, GPIO and PWM drive the onboard WS2812 like a plain LED until `neopixel` or an input takes its pin over.

Classic ESP32 manifests mark exposed GPIO34–39 `inputOnly` and `noPull`. They can receive SPI MISO and UART RX. The board manifests expose ADC1 pins so ADC reads work alongside Wi-Fi. On M5StickC Plus2, `powerHoldPin` sets `PANIO_ESP32_POWER_HOLD_PIN` to GPIO4. The HAL drives it high before device initialization and the compiler reserves it. SPI0 uses VSPI and leaves HSPI to PSRAM.

### Stdlib Lowering

The compiler registers [70 hardware drivers and five network devices](spec-v0.md#portable-stdlib) in `analysis/devices.ts`. These include the 11 iStash drivers and the 30 Track C drivers from Waves 1 and 2 in `analysis/wave-devices.ts`. The compiler emits only the C11 routines the program uses from `packages/compiler/src/drivers/`.

- `@0xp/panio/std/core` provides `now()` and `nowUs()` for the HAL’s wrapping `u32` millisecond and microsecond clocks. `clamp` bounds a number. `mapRange` returns an `f32` and uses `outMin` when the input endpoints coincide.
- `Math` constants (`E`, `LN2`, `LN10`, `LOG2E`, `LOG10E`, `PI`, `SQRT1_2`, `SQRT2`) and pure `Math.*` calls on constant arguments fold at compile time. Single-precision math covers `sqrt`, `cbrt`, `sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `atan2`, `sinh`, `cosh`, `tanh`, `asinh`, `acosh`, `atanh`, `pow`, `exp`, `expm1`, `log`, `log1p`, `log2`, `log10`, `hypot` and `fround` (with AVR helpers for `log2`, `expm1`, `log1p`, `asinh`, `acosh` and `atanh`). `Math.imul` and `Math.clz32` use ECMA-262 modular `ToUint32`/`ToInt32` conversion (including `f32`) without UB. `Math.abs`, `Math.min` and `Math.max` preserve IEEE 754 signed-zero semantics on `f32`. `Math.sign` handles integers and floats. `Math.random()` uses a separate xorshift generator per core.
- `Number` constants (`NaN`, `POSITIVE_INFINITY`, `NEGATIVE_INFINITY`, `MAX_SAFE_INTEGER`, `MIN_SAFE_INTEGER`), predicates (`isNaN`, `isFinite`, `isInteger`, `isSafeInteger`), conversion calls (`Number()` -> `0`, `Number(num)` preserves type, `Number(bool)` -> `u8` `0`/`1`, `Number(undefined)` -> `f32` `NaN`, `Number(optNum | optBool)` -> `f32` value or `NaN`, constant string literals fold via JS `Number(s)`; runtime strings, structs and arrays are rejected with `UNSUPPORTED`), global `isNaN`/`isFinite` (numeric and optional numeric only), `Boolean()`, and `Object.is()` (primitives and optionals; structs/arrays rejected because the device has no object identity) fold on compile-time constants and lower to C11 helpers (`panio_is_nan_f32`, `panio_is_finite_f32`, `panio_is_integer_f32`, `panio_is_safe_f32`, `panio_is_safe_i64`, `panio_f32_same`). `Number.EPSILON`, `Number.MAX_VALUE` and `Number.MIN_VALUE` are omitted because they underflow or overflow `f32`.
- `Analog` averages 1–64 ADC samples and returns a `u16` or a ratio. `Uart` reads bytes or lines and writes bytes or text using bounded buffers (§3 Strings).
- `Servo`, `Motor` and `Buzzer` use PWM. `RotaryEncoder` decodes two GPIO inputs and emits `turn` deltas. `Ultrasonic` measures echo width from the low 16 bits of the microsecond timestamp in each GPIO edge event.
- `I2cDevice` and `SpiDevice` expose raw bus transfers. `In` (`read` and polarity-aware `active`) and `Out` expose GPIO with `HIGH`, `LOW` and `NONE` constants. `Motor` accepts two PWM inputs or a separate PWM pin and two direction inputs.
- Each I2C bus runs at the lowest frequency requested by its devices. Firmware drivers including `SSD1306`, `BME280`, `MPU6050`, `DS3231`, `INA219`, `ADS1115` and `PCA9685` retry a busy bus at 1 ms intervals up to 100 times before reporting a timeout. `NeoPixel.show()` waits the same way while the HAL sends another strip, and then gives the frame up. Waiting strips have no order, so strips that show frames without a pause can keep others from their turn. The 72×40 `SSD1306` uses internal IREF and centered columns.

### Compile-Time Pin Safety

`panio init`, `check` and `build` refresh `.panio/board.d.ts` from the selected board. Pin types encode capabilities. Generated JSDoc describes the board, pin aliases and bus routes. The compiler checks bus wiring, pin ownership and duplicate I2C addresses on each bus. On Nano and Micro it warns if `Uart` and `log` share `uart0`.

`#compiler` checks `Servo` (50 Hz), `Buzzer` (variable frequency), `Motor` and LEDs using `setBrightness` against `board.pwm`. `PWM_CONFLICT` reports missing PWM outputs, fixed frequencies where the device needs to set one, conflicting timer frequencies or channels, incompatible AVR prescalers and exhausted ESP32 LEDC timers or channels. On Nano and Micro, a `Stepper` also conflicts with PWM on Timer1.

---

## 6. Build, Toolchain & Cache Architecture

Zero reliance on Python, SCons, or PlatformIO Core.

- **Cache root**: `$PANIO_CACHE_DIR`, default `~/.panio/cache/`
  - `toolchains/` holds prebuilt GCC archives for AVR, Arm, RISC-V and Xtensa. One `xtensa-esp-elf` archive supplies `xtensa-esp32-elf-gcc` and `xtensa-esp32s3-elf-gcc`. Both reuse `toolchains/xtensa-esp32s3-elf-gcc-<version>`.
  - `sdks/`: Pinned `pico-sdk` (with TinyUSB, the CYW43 driver, lwIP and BTstack) and prebuilt `esp-idf` static component archives. `avr-libc` ships inside the `avr-gcc` archive.
  - `bin/`: The `panio-flasher` binary, which `dist/panio` extracts when it embeds one. A release build in `native/flasher` and then the npm package `@0xp/panio-flasher-<platform>-<arch>` come before it, `PATH` after it; `$PANIO_FLASHER_BIN` replaces the whole lookup.
  - `runtime/`, `tsgo/`, `sim-pkgs/`: What standalone binaries extract (see below). Unused when running from source.
  - `hal/` caches static libraries (`libpanio_hal_<board>_<hash12>.a`) containing the HAL, `panio-rt` and, on RP2, Pico SDK objects. The hash covers the selected runtime sources and headers, target flags, toolchain and SDK inputs. Different feature sets use separate archives.
- **Lookup order**: cache, then `PATH` (`PICO_SDK_PATH` for the Pico SDK), then existing arduino-cli / Homebrew installations. Downloads are pinned by SHA-256.
- **No vendor build system**: `#builder` calls GCC directly. It generates the Pico SDK version headers, linker regions and boot2 checksum, and converts ELF to UF2, Intel HEX and ESP32 images (bootloader, partition table, application) in TypeScript.
- **Xtensa memory maps** depend on the target. ESP32-S3 IRAM (`0x40370000..0x403e0000`) overlaps classic ESP32 flash IROM (`0x400d0000..0x40400000`). SRAM accounting uses the architecture and image packing uses the MCU's flash windows. Classic ESP32 images put the bootloader at `0x1000`, partitions at `0x8000` and the app at `0x10000`.
- **Incremental build path**:
  1. Parse & check user TS → emit single `build/<board>/app.c` + `build/<board>/panio_gen.h`.
  2. Compile only `app.c`, which defines `int main(void)` on every board, with target GCC (`-std=c11 -Os -ffunction-sections -fdata-sections`).
  3. Link against cached `libpanio_hal_<board>_<hash>.a` (`--gc-sections`).
  4. Convert ELF to target artifact (`.uf2` for RP2, merged `.bin` flash image for ESP32, `.hex` for AVR).
  - Target incremental compile+link time: **< 1.5 s**.
- **Build freshness**: `build/<board>/manifest.json` records the artifact, target, features and two fingerprints. The first covers `panio.config.*` and `src/**/*`, including routes, pages and public files. The second covers the generated C and header, enabled features, compile and link commands, generated linker scripts and artifact format. The generated C holds the bundled pages, so a changed package that they use changes it too. The link command names the HAL archive by its content hash. `flash` regenerates the build inputs and skips GCC only when both fingerprints match and the MCU artifact exists. Older manifests trigger a rebuild. `dev` uses the project fingerprint to ignore duplicate file events, so a changed package alone starts no cycle.
- **`panio size`** rebuilds in `build/<board>/size/`. `#builder` partitions the same ELF sections as `build` by symbol and linker map input. It matches merged strings to their input objects, including archive members. A separate link with app debug information supplies inline ranges via `addr2line`. Only the ordinary link determines byte counts. `#compiler` labels functions, literals and static objects in memory. Core joins these labels to the linked bytes and combines items by group, name and source. Shared driver helpers go to the runtime. Persistent state includes its record, capture code and storage backend, including NVS on ESP32 without a radio. Unmapped gaps count as unattributed.
- **Standalone binaries**: `bun run build:aot` (`scripts/build-aot.ts`) compiles `dist/panio` (CLI) and `dist/panio-sim` (simulator and workbench) with Bun 1.5.0 `--compile --aot --trim`. `--aot-allow-code-from-disk` stays on because both import `panio.config.ts` at run time, and the simulator also the modules of the app. GCC, the OS and apps cannot use files inside the executable, so the first use extracts them:
  - `runtime/` → `runtime/<hash12>/`, by content hash.
  - The TypeScript compiler and its `lib.*.d.ts` → `tsgo/<version>-<platform>-<arch>-<size>/`. `$PANIO_TSGO_BIN` replaces it.
  - `panio-flasher`, when `native/flasher` was built → `bin/`, replaced when its content differs. Otherwise the binary looks beside itself, then in `bin/` and `PATH`.
  - `package.json` and `packages/{hal,std}/src/` (`dist/panio-sim` only) → `sim-pkgs/<hash12>/node_modules/@0xp/panio/`, by content hash.

---

## 7. Flashing & Serial (`native/flasher`, Rust)

The Rust binary `panio-flasher` handles USB, serial and bootloader protocols. `packages/flasher` drives it over [NDJSON on stdin/stdout](../native/flasher/PROTOCOL.md).

| Family                    | Protocol / Crate                              | Auto-Reset / Bootloader Entry                         |
| ------------------------- | --------------------------------------------- | ----------------------------------------------------- |
| **ESP32 family**          | ROM bootloader over `serialport`              | DTR/RTS or USB-Serial-JTAG reset                      |
| **RP2040 / RP2350**       | UF2 copy + BOOTSEL USB presence (`nusb`)      | 1200-baud touch or BOOTSEL button                     |
| **Arduino Nano (328P)**   | STK500v1 over UART                            | DTR pulse                                             |
| **Arduino Micro (32U4)**  | AVR109 / Caterina                             | 1200-baud open/close touch + wait for bootloader port |
| **Arduino Uno v2 (4809)** | UPDI via mEDBG (`hidapi`) or jtag2updi serial | Programmer sign-on                                    |

`packages/flasher` forwards `flashBytes` to the Rust flasher for the ESP ROM’s `SPI_SET_PARAMS` command. The merged image is written at offset zero. The bootloader starts at `0x1000` on classic ESP32, `0x2000` on C5 and `0x0` on S3, C3 and C6. The ROM writer rejects images over the configured capacity or 16 MiB, whichever is smaller.

On classic ESP32, the flasher reads the `SPI_PAD_CONFIG_*` eFuses for CLK, Q, D, CS and HD before `SPI_ATTACH`. It compensates for `CK_8M` drift when changing the UART baud rate and sends a four-word `FLASH_BEGIN`. Verification compares the flash MD5.

`listPorts(board?, options?)` in `@0xp/panio` asks the flasher for serial ports and UF2 volumes, optionally filtered by board. `panio ports [--board <id>]` works outside a project. With `--json` it emits one `ports` record on success. The serial monitor shares the Rust port layer across `panio dev` flash cycles.

---

## 8. Editor & Simulator

### VS Code (`editors/vscode/`)

`bun run build:vscode` bundles the optional extension for Node (and `bun run pack:vscode` packages the `.vsix`). It may import `#boards` and `@0xp/panio/hal`, and runs `panio` and `panio-sim` as processes.

- The extension runs `panio check --json` on project open and, by default, on TypeScript saves. It sends diagnostics to Problems and shows SRAM use in the status bar. It also provides board and port pickers, tasks, build and flash commands, serial monitoring and the simulator.
- Native VS Code completion, hover, and live diagnostic providers (working with TypeScript 7 without `typescriptServerPlugins`) parse via `tsrs`—connecting to the active TS 7 / `tsrs` LSP extension or falling back to a workspace `tsrs` binary—to rank pins by bus signal, show board, bus, pin and primitive hover details, and flag unsupported syntax under `src/` while typing.

### Virtual Hardware Simulator

`@0xp/panio/hal-sim` runs user TS on the host. `createSimBoard(boardId, options?)` returns the `board` for `new Program(board, ...)` and a `SimController`.

The controller defaults to a `stepped` clock (`advance`, `advanceUs`). A `realtime` clock follows the host at the selected speed. `snapshot()` includes pins, displays, sensors, peripherals, logs, sleep and available radio state. `subscribe()` streams typed `SimEvent`s.

| Controller API                 | Availability and use                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------- |
| `sim.stepper`                  | All boards. Read axis positions and stop moves.                                                   |
| `sim.camera`                   | Classic ESP32 and ESP32-S3. `setNextFrame` supplies the next capture.                             |
| `sim.sd`                       | Non-AVR. `setCardPresent` and `setCapacityBytes` control the virtual card. SDMMC requires Xtensa. |
| `sim.pulse`                    | Non-AVR. `inject`, `respond` and `loopback` drive pulse inputs.                                   |
| `sim.audio`                    | Non-AVR. `setInput` feeds PCM and `output` returns recorded samples.                              |
| `sim.bleCentral`               | BLE boards. `addPeripheral` and `pushNotification` simulate a GATT peer.                          |
| `sim.injectUdp`, `sim.udpSent` | Wi-Fi boards. Inject datagrams and inspect sent packets.                                          |
| `sim.wake(reason?)`            | All boards. Wake a sleeping board manually. Omitting the reason selects `"reset"`.                |

`deepSleep` throws `SimDeepSleepError` to end a simulated boot. The external clock keeps running. The test harness can advance time or drive the wake pin, then run the next boot. Card files, saved settings, virtual BLE peers, audio inputs and recordings survive sleep.

`new Program` reads saved settings from the same virtual board. `panio-sim` keeps them per board across worker reloads while the project runs. JavaScript can check names and primitive types. TypeScript erases numeric widths and literal union members.

- `setPin`, `releasePin`, `pulsePin`, `setAdc` and `injectUartRx` drive inputs. `attachI2c`, `attachSpi`, `attachHx711` and `attachLd2410c` wire [device models](spec-v0.md#device-drivers) explicitly.
- `configureWifi` sets IP, RSSI, join failures and `allowRealFetch`. `setWifiRoute` matches outgoing HTTP by longest URL prefix. Unmatched requests fail with `dns_failed` unless real fetch is enabled. `dropWifi` and `stopWifiAp` control the station and AP separately.
- `bleConnect`, `bleDisconnect` and `bleWrite` simulate a central interacting with the app’s GATT server. Device setters include `setMpu6050`, `setDs3231`, `setIna219`, `setIna226`, `setIna3221`, `setMt6701`, `setAs5600` and `setAds1115`.

### Live Workbench (`bun run sim`)

`bun run sim [dir] [--board <id>] [--entry <path>] [--port <n>] [--http-port <n>] [--no-watch] [--no-auto-devices] [--headless]` runs an unmodified project and serves a workbench for it on `http://127.0.0.1:7264`. `--headless` skips the workbench and keeps the serial log and app server.

The simulated app runs a separate live `Bun.serve` HTTP server on `127.0.0.1` with bundled pages, public files, streaming, SSE and WebSockets. The simulator uses the requested firmware port if it is at least 1024. For lower ports it prefers 8080, then a free port. `--http-port` overrides this choice and `--http-port 0` requests a free port. The CLI prints the URL. `snapshot().httpServer` includes the URL, routes, active connections and last 50 requests.

- `Simulator.start(options)` runs the app in a Bun worker, on a realtime clock by default, and resolves once the app is loaded. It rejects without a board to simulate, and then nothing stays running. An app that fails to load is an `appError` of a simulator that still has to be stopped. The constructor is private. `stop()` ends the simulation, and so does `await using`. Calling both is harmless.
- The worker gets virtual `@0xp/panio/board` and `defineConfig` modules and resolves stdlib imports from the project or the simulator installation. Reloading or switching boards replaces the worker. With `watch`, which only `panio-sim` turns on by itself, so does editing source, routes or config.
- `serverUrl()` resolves to the URL of the app’s HTTP server, without a slash at the end. It waits for `http_server` events, also across a reload and while a stepped clock stands still. It rejects when an `app` error came before the server was up, when the simulator is stopped, and after 4 s, reloads included. `bun test` would end the test after 5 s without a reason.
- **Pages**: on Wi-Fi boards the simulator bundles `web` with `#web` in its own thread, because it may terminate a worker at any time. It sends the files to each new worker and, with `watch`, after each change. An edit below `web`, of `package.json`, `tsconfig.json` or `bun.lock`, or of any file below `src` that is no `.ts` or `.json` keeps the app and its state. A worker that has new files answers with `assets_changed`, so the next request gets them. The 5 s that an app has to load do not include the wait for its first pages. Public files are read for every request. Like in the firmware, their names are exact on every file system and links are left out.
- **Page problems** are `app_error` messages with `source: "web"` and absolute `file:line:col` places. They also cover a public file at the URL of a bundled one. Until they are solved, routes keep working and every other request gets a 500 with the problems. `Simulator.errors` has the current errors of app and pages.
- **Live reload**: the CLI sets `liveReload` unless `--no-watch` is given. Pages then end with a script that listens to `/.panio/reload` and loads them again when their version changes, which a restart alone does not do, but one that comes with changed pages or public files does. That connection counts neither as a request nor towards `maxConnections`. Without the option, pages are served as they were bundled.
- `AutoDevices` handles unmatched bus traffic. I2C detection uses the address, opening bytes and transfer lengths. `rxLength` prevents a two-byte AT24C32 address followed by a read from matching a PCA9685 write. Internal IREF identifies the 72×40 SSD1306. SPI detection uses the last output driven low as DC and recognizes ST7789 reset or column commands and the GC9A01 unlock command.
- **Workbench** (`startWorkbench`, whose `sim` is the `Simulator`) serves its page at `/`, snapshots at `/api/snapshot`, board data at `/api/boards` and a WebSocket at `/ws`. It rejects WebSocket requests with a different origin host. Clients receive `boards` and a `snapshot`, then simulator events and `app_error` messages. A fresh `snapshot` follows `reloaded`.
- **Commands** include pin and peripheral inputs, `setBme280`, `injectUartRx`, `pause`, `resume`, `step`, `setSpeed`, `wifiDrop`, `wifiStopAp`, `wifiSetRssi`, `wifiMockHttp`, `bleConnect`, `bleDisconnect`, `bleWrite`, `reload` and `switchBoard`. Routes set by `wifiMockHttp` survive a reload.
- The workbench shows station and SoftAP state, the live server URL, routes and request log. On BLE boards it also shows advertising, link state, characteristic values and notification counts.
