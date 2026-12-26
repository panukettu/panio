# Handoff: `T[]` arrays

Status: P1 and P2 are implemented, the rest is designed. Spec: `specs/architecture.md` §3 "Arrays".
Designed by the user, Claude and Codex; the plan was reviewed twice by Codex and agy, the code of P1 twice
by agy only. The number rules (`i33`, `i64`) and P2 came after that and no other agent has reviewed their code. `.agents/array-lengths-prototype.ts`
implements and tests the length rules in §4.

## 1. Outcome

Users write ordinary TypeScript arrays. `#compiler` works out how long each array can get and reserves
that much memory. A heap exists only if the project reserves one.

```ts
const gamma: readonly u8[] = [0, 4, 16, 64, 255]; // flash
const history: Reading[] = []; // static, 33 slots, inferred

program.every(sec(1), () => {
  history.push({ at: now(), temp: read() });
  if (history.length > 32) history.shift();
  const hot = history.filter((r) => r.temp > 30); // static, 32 slots, inferred
  log(`${hot.length}`);
});
```

With an 8-byte `Reading` that is 33 × 8 + 32 × 8 = 520 B of elements, with no heap. The Nano has
1,543 B left after HAL (192 B) and executor (313 B).

### Rejected, do not reintroduce

| Idea                                                       | Why not                                                                                                                |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `List<T>`, `array<T>(N)`, `tryPush`, `trySet`, `ArrayPool` | Capacity is the compiler's job, not the user's                                                                         |
| Matching `if (xs.length < N) xs.push()` as a pattern       | Breaks on refactoring; follow the program (§4)                                                                         |
| Falling back to a heap the project did not ask for         | A refactor could turn working firmware into one that runs out of memory days later                                     |
| Configurable out-of-memory policies                        | One policy: log and reset. Halting could leave a motor pin on                                                          |
| Heap budget in `hal-sim`                                   | It imports user code directly (`runApp` in `packages/hal-sim/src/sim-worker.ts`) and cannot see when an array is freed |
| One C function per flash/SRAM combination of a helper      | A flag in the array header does it with one function (§3)                                                              |
| Removing the run-time check in `push`                      | It is the backstop against bugs in §4                                                                                  |

## 2. Rules

### Semantics

- **Arrays are references.** Aliases and parameters see the same array.
- **Elements are values.** `const r = xs[i]; r.temp = 1` and `xs[i].temp = 1` are errors, because C holds
  copies where JavaScript shares objects. Replace the element: `xs[i] = { ...r, temp: 1 }`. A struct
  that was pushed or stored may not change afterwards; `isUnshared`
  (`packages/compiler/src/lower/sharing.ts`) enforces that for locals.
- **Reads.** `xs[i]` is `T | undefined` (`packages/compiler/src/session.ts`) and always checked.
  `xs[i]!` out of range gives the zero value: `0`, `false`, `""`, some literal of the program for a string
  union, or a struct of those. Using `xs[i]` unchecked is an error, also in a template, where TypeScript allows
  it and JavaScript prints `undefined`.
- **Writes.** Evaluate the index, then the right side, then check the length and store. A miss writes
  nothing and does not fire `watch`.
- **Indices** are integers, also in `at`, `slice` and `splice`; an `f32` is an error. Compare before
  narrowing to `uint16_t`, so that negative and large indices miss. In `xs[i]`, a constant index that is
  negative or not below the capacity is an error. `at(-1)` counts from the end, as in JavaScript.
- **`xs[xs.length] = v`** and any assignment to `length` other than `0` are errors that suggest `push`.
- **While iterating** (`for...of` or an array callback), changing the length of that array is an error,
  also through an alias or a helper. If the body of a `for...of` contains `await`, no other handler may
  change that length either. Element writes are fine.
- **One core.** An array that anything writes to, resizes or replaces after the module body has run is used by
  one core only, whatever
  the type of the name: a `readonly` view of it is still that array. Arrays that never change work on
  both. Use `Channel` to pass data across.
- **`readonly` is final.** Changing such an array through a cast is an error, since the data may be in flash.
  When parameters come (P2), passing one where `T[]` is expected is the same error.

### Names

A name must stand for exactly one array at compile time. `const h = xs`, parameters, and
`const h = program.state.xs` do. `aliased()` treats state fields as copies today
(`aliased` in `packages/compiler/src/analysis/refs.ts`); arrays need the opposite, also when destructured.
Reassigning a `let` array and `f ? a : b` do not, and are errors until the heap exists (P5).

### Storage

| Array                                                                                                     | Storage                                                   |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Module-level `readonly T[]` / `as const`, constant elements                                               | flash                                                     |
| Module-level, or a field of `program.state`                                                               | static SRAM                                               |
| Local or temporary in a function that can pause (`canSuspend`, `packages/compiler/src/lower/promises.ts`) | task frame, never the C stack                             |
| Local or temporary in any other function, also `async` ones without `await`                               | static SRAM, one slot each, emptied at its declaration    |
| No limit proven, or stored inside another object                                                          | heap if `memory.heap` is set, otherwise `ARRAY_UNBOUNDED` |

- A function with static slots must not be recursive or reachable from both cores.
- Every array value has one owner slot: the variable that receives it, or a temporary when there is
  none. `compare(getHot(), getHot())` needs two slots, `draw(xs.filter(f))` one. Temporaries appear in
  the memory report.
- A slot is emptied whenever its declaration runs, so a loop reuses it. Names cannot outlive it, because
  `let` arrays cannot be reassigned. Once they can (P5), an array assigned to a variable outside its loop
  goes on the heap, even if its size is known.

### Returning arrays

What counts is the array that a `return` gives, followed through aliases and helpers.

- **New array**: a literal, a spread, a result of `filter`, or a local of this function, also when a helper
  passes it through: `return identity(local)`. The caller passes its owner slot. The function may build a
  local directly in it if every `return` gives that local, and copies into it otherwise. If the caller can
  pause, the slot is in its frame, outside the union of awaited child frames
  (`frameType` in `packages/compiler/src/lower/functions.ts`).
- **Existing array** (module-level, state, or a parameter): the call is a name for that array. Every
  `return` must give the same one. `fill`, `reverse` and `sort` return the array they change.
- Mixing the two, or choosing between arrays, needs the heap.

### `program.state`

```ts
const program = new Program(board, { state: { history: [] as Reading[] } });

program.watch("history", (history) => draw(history)); // no `prev`
```

- `watch` on an array fires after any change, at most once per cycle, and passes only the array. No
  contents are compared and no copy is kept. Primitive fields keep `(value, prev)`.
- A change adds, removes or writes at least one element, even if the value is equal. So `pop` on an empty
  array, `push()` without arguments and a dropped write do not fire; `reverse` and `sort` fire from two
  elements on. This matches what a Proxy sees in the simulator.
- Watchers run on core 0 (`watcher` in `packages/compiler/src/emit/handlers.ts`), so a watched array belongs to
  core 0.
- The initial value must be an array literal, not a variable: JavaScript would keep both names.
- **Replacing** (`program.state.xs = ...`, P4) takes a new array only; an existing variable is an error.
  The value is built in a temporary, then copied into the field, and fires `watch`.
- After a replacement, JavaScript lets old names keep the old array, and C cannot. So **nothing may hold the
  array of a field while the field can be replaced**.
  - Holding: an alias or parameter that is used later, the source of a `for...of` or callback that is still
    running, and the target of an unfinished expression, as in `state.xs[0] = await f()`.
  - Can be replaced: at an assignment to the field, at a call that contains one, and at every `await` if any
    handler contains one. So an `async` watcher of such a field cannot use its parameter after `await`.
  - The error suggests reading `program.state.xs` again.
  - Fields on the heap (P5) are free of this rule: the old array lives on, and no longer fires `watch`.

### Elements, callbacks and configuration

- **Elements**: sized primitives, `bool`, string unions, string literals and fixed-shape objects. Tuples
  only when all members share one element type. Nested arrays, discriminated unions and dynamic strings
  come in P6. Never `any` or index signatures.
- **Callbacks** are inline functions or names of functions, with `(element, index)`. The third
  parameter, `async` callbacks and `await` inside are errors. `reduce` has `(result, element, index)`, and its
  result is not an array. The comparator of `sort` may not change any array: how often it runs differs
  between Bun and the device.
- **Numbers**: arrays of plain numbers take the size of all values that they ever get, also through helpers,
  and 64 bits if those mix a `u32` with negative numbers (`packages/compiler/src/lower/sizes.ts`).
  Methods that calculate with elements follow the same rules. Index arithmetic with a `u32` is exact
  (`lowerIndex`), so that a sum that wrapped never names an existing element.
- **Equality**: `includes` and `indexOf` work on primitives and strings. On objects they are errors,
  since C has no object identity. `reduce` needs an initial value, since JavaScript throws without one.
- **`memory: { heap: 512 }`** in bytes, for every target. There is no default.

## 3. Representation

```c
typedef struct { T *data; uint16_t length; uint16_t capacity; uint8_t flags; uint8_t watch; } panio_array_<T>_t;
```

- One header per array and one header type per element type: 8 B on AVR. It is **always passed by
  pointer**, so every name sees the same `length`.
- `flags`: data in flash; array on the heap. `watch`: dirty bit of the state field, or none. A helper
  that changes `program.state.xs` marks the right field without knowing where the array came from.
- An array has a fixed length if nothing resizes or replaces it. It is a plain `T name[N]`, and gets a
  header only if it is passed to a function. That header is static or in the task frame, never a C
  temporary, which would die at the first `await`.
- Code that names an array directly uses its data directly. Only helpers look at `flags`, and only on AVR
  does the flash flag cost a branch. `PANIO_READ_U8` (`runtime/include/panio_hal.h`) reads bytes; add
  a `memcpy_P`-based read for wider elements.
- An array that is always empty keeps one unused slot, since C has no zero-length arrays.
- In `program.state`, a fixed-length array is a field of `g_state`; a growable one is a header there with
  its data outside, and one on the heap is a pointer. None is ever `PANIO_SHARED`.
- Flash tables of strings need one named `PROGMEM` constant per string: `PSTR` does not compile outside
  functions (`FLASH_MACROS` in `packages/compiler/src/emit/program.ts`, checked with `avr-gcc`).
- Everything that fills an array checks its capacity at run time: `push`, copies into a slot, and results of
  `map`, `filter`, `slice`, `concat` and spread.
- Limit: 32,767 elements, as for `Channel` (`packages/compiler/src/lower/channels.ts`). Compute byte
  sizes in 32 bits: 8,192 × 8 is 0 in the `size_t` of AVR.

## 4. Length analysis

New pass `packages/compiler/src/analysis/lengths.ts`, after `analyzeUsage`
(`build` in `packages/compiler/src/compile.ts`). It walks the program in evaluation order and keeps **one upper
limit per array**, never per name: `add(z, z)` grows `z` twice. The capacity is the highest limit seen at
any point.

`.agents/array-lengths-prototype.ts` implements this section. Where the two differ, the prototype is right.

### Effects

| Operation                      | Limit after                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `[a, b, ...xs]`                | 2 + limit of `xs`                                                                                      |
| `push(a, b, ...xs)`, `unshift` | + 2 + limit of `xs`                                                                                    |
| `pop()`, `shift()`             | − 1, not below 0                                                                                       |
| `xs.length = 0`                | 0                                                                                                      |
| `state.xs = value`             | limit of `value`                                                                                       |
| `map`                          | limit of the source                                                                                    |
| `filter`, `slice`              | limit of the source; `slice(-n)` for a constant n ≥ 1 and `slice(0, n)` for a constant n ≥ 0 at most n |
| `concat`                       | sum of all limits                                                                                      |
| `splice(start, n, ...items)`   | + items. Only with constant start 0 and n ≥ 0, first − n, not below 0                                  |
| result of `splice`             | limit of the source                                                                                    |
| `fill`, `reverse`, `sort`      | unchanged                                                                                              |

- Effects count wherever they appear, also inside conditions and arguments. In `a && b`, `b` starts from
  what `a` being true leaves. An argument may not resize an array that another argument reads
  (`push(...xs, clear())`): that is an `EVALUATION_ORDER` error.
- **Conditions** that compare `xs.length` with an integer constant lower the limit in each branch, or
  make a branch unreachable. `!`, `&&`, `||` and `if (xs.length)` count too. Non-integer constants change
  nothing: C compares them as `f32`, where `1 <= 0.999999999` is true.
- **Branches** join to the higher limit. `return`, `break` and `continue` carry theirs to where they land.
- **Helpers** are walked again for every call, with the arrays behind the parameters. Do not cache: the
  result also depends on the limits that other handlers leave. In recursive functions, every array that
  changes is unlimited.
- **Callbacks and `for...of`** are loops that run at most as often as the source is long, and may stop
  early. A `for...of` with `await` counts as an open-ended loop.
- **Counted loops** have a header like `for (let i = 0; i < 16; i++)` with constant start, limit and step,
  and nothing else writes the counter, callbacks included. Share one routine with `checkCounter`
  (`packages/compiler/src/lower/counters.ts`), so that a count exists only where the counter cannot wrap.
- **Other loops** repeat until stable (see below).

### Handlers

ISR events, watchers, timers and tasks all run from one step loop (`panio_rt_step` in `runtime/rt/panio_rt.c`), state
setters only mark a dirty bit (`setter` in `packages/compiler/src/emit/state.ts`), and an `async` handler never
overlaps itself. So a length changes under a handler only at `await`.

The module body runs first, once. Every registration is a handler; two registrations of one function are
two. All arrays are solved **together**, because the limit of one can depend on another: `a = [...b, 1]` in
one handler and `b = [...a, 1]` in the other grow forever.

- **Shared limits.** Each array has a limit that handlers hand to each other: the highest one at any `await`
  or handler end. A handler starts from the shared limits, and continues from them after every `await`.
- **Arrays that only this handler changes** are the exception, inside this handler only. It keeps its own
  limit for them across `await`, starts from the module body's if it is a task, and from its own end if it
  repeats. A handler that only reads the array uses the shared limit.
- **Repeating handlers**, and tasks with an `await` in an open-ended loop, run until the shared limits are
  stable.
- **Other tasks** have a known number of steps: one more than the `await`s on their longest path, with those
  in awaited helpers and in every round of a counted loop. Add up the steps of all these tasks. That many
  times, run each of them once from the shared limits, then the repeating handlers until stable again. Stop
  early when nothing rises.

### Until stable

Repeat until a full pass raises no limit. A limit may rise three times by itself; the fourth time, it goes at
least to the next constant that the program compares with that array's length, under any name, and may then
rise three times again. When no constant is left, the array is unlimited. A limit is only ever accepted
after a pass that changes nothing.

### Results

| Program                                                               | Slots |
| --------------------------------------------------------------------- | ----- |
| push, then `if (length > 32) shift`                                   | 33    |
| two pushes behind `length < 32`                                       | 33    |
| task: push, `await`, push                                             | 2     |
| one handler: `length < 4`, `await`, push                              | 4     |
| setup task pushes 3, handler pushes behind `length < 10`              | 13    |
| `helper(z, z)` that pushes to both parameters                         | 2     |
| `forEach` over 3 elements that pushes to another array                | 3     |
| copy, after `await`, of an array that another handler grows to 5      | 5     |
| two handlers: `length < 4`, `await`, push                             | error |
| trimmed push, and a second handler that only pushes                   | error |
| push in one handler, trim only in another                             | error |
| `a = [...b, 1]` and `b = [...a, 1]` in two handlers                   | error |
| awaited helper with an open-ended loop, and a second task that pushes | error |

The prototype prints these, then compares itself with brute force on random programs with up to three
arrays, aliases, helpers, callbacks, `for...of`, replacement, loops and three handlers. In 320,000 programs
no limit was too small; 90% were exact, 6% too large and 4% wrongly unlimited. Eight deliberately broken
versions of the rules were all caught. Not covered: element types, `splice`, `slice`, `concat`, conditions
with `&&` and `||`, recursion and counters. Port the comparison into the tests of the pass, and add those.

`ARRAY_UNBOUNDED` points at the `push` and says what is missing, not that the array grows forever:

```text
src/main.ts:12:3  cannot limit the length of `history` here: no check of `history.length` before this
                  `push`. Add one, or set `memory.heap` in panio.config.ts
```

## 5. Phases

Each phase leaves `panio check` consistent with the spec. Write the failing test first (CT4). Extend the
end-to-end harness in `test/compiler/compiler.test.ts` with an `arrays.ts` / `arrays.c` pair next to
`language.ts`, which compares logs of Bun and compiled C. It must not read out of range with `!`.

### P1: fixed-length arrays, used by name (done)

Literals, `new Array<T>(length).fill(value)`, `length`, reads, writes, `for...of` with destructuring, `??`,
`?.`, `!`, object spread, `const` aliases, flash tables, static and frame storage, the checks for recursion
and for both cores, and the report in `panio check`. Tests: `test/compiler/arrays.ts` runs in Bun and in C,
as `pico` and as `arduino-nano`.

`bun .agents/array-fuzz.ts <seed>` and, for arithmetic with mixed signs, `bun .agents/number-fuzz.ts <seed>`
compare random programs between Bun and C (`.agents/compare-with-bun.ts`). The first
found a bug that review had missed, so extend it with every phase.

Where to continue:

- An array is a `Ref` of kind `array` that names its literal (`analysis/refs.ts`), so aliases resolve without
  code. `analysis/arrays.ts` picks the storage, `lower/arrays.ts` creates and reads arrays, `emit/arrays.ts`
  defines them.
- `lower/optionals.ts` turns anything that may be missing into a condition and a value. `xs.pop()` and
  `xs.find(f)` should return through it.
- `xs.length` is a compile-time constant today (`arrayLength` in `analysis/constants.ts`). P3 must limit that
  to arrays whose length never changes.
- `generate.ts` lowers the whole program again until no size changes (`runPasses`). Every place without a size in
  the source (`inferredType` in `lower/sizes.ts`) records what is stored in it, and `settle` sizes it for the
  next pass. Only the last pass is emitted and reports problems. Sizes only grow, or the passes would not
  settle. Only a place can be known to hold no negative number (`isPositive`); the result of an operator on
  `i32`s never is, so that it meets a `u32` in 64 bits.
- `i33` and `i64` (`types.ts`) exist only inside the compiler; both are `int64_t`. An `i33` is a sign and 32
  bits, so it prints and divides without 64-bit division, which costs about 1 KB on AVR.
- `order.ts` treats elements of local arrays as private unless they are passed to a function, and the length
  of an array as constant. The latter ends with P3.
- Expressions that need a variable of their own put its declaration in `scope.temporaries`, never in
  `scope.lines`: lines would run too early in `a && b` and be out of scope in `do ... while`.

### P2: references, callbacks and state (done)

- Array parameters, headers as in §3. `lower/elements.ts` reads, writes and passes them; `ArrayParam` stands for
  one inside a function, `ArrayInstance` for an array with storage.
- Functions are lowered per `FunctionUnit`: a node and the types of its array arguments, or of the elements for
  a named callback (`unitOf` in `lower/functions.ts`).
- `lower/methods.ts` turns methods into loops, `lower/callbacks.ts` puts the callback inside. Expressions can
  therefore need statements before them. `capture` (`lower/values.ts`) collects those, so that `a && b`,
  `a ?? b`, conditions of loops and texts run them only when JavaScript would.
- A negative `fromIndex` counts from the end, as in JavaScript.
- In Bun, watchers run `JOBS_PER_CYCLE` promise jobs after a change (`packages/std/src/core.ts`), because a task
  that goes on after an `await` still belongs to the same cycle on the device.
- **Decided by the user: `xs: number[]` accepts every array that TypeScript accepts.** Its elements can be
  `i32`, `u32`, `f32`, `i64` or, for a `u8[]` argument, `u8`, and one C function cannot read them all. So the
  function is compiled once per element type it is called with. Most programs use one and pay nothing; every
  further one costs a copy in flash. Never reject such a call or ask for a sized type. Flash and SRAM still
  share one copy, through `flags` (§3).
- Results that add up elements (`reduce`) need the size of the sum, not of the elements.
- `find`, `findIndex`, `some`, `every`, `includes`, `indexOf`, `reduce`, `forEach`, `at`, as loops.
- `ownDescendants` stops at nested functions (`ownDescendants` in `packages/compiler/src/ast.ts`). Add a variant that enters
  inline array callbacks, and use it in `outlivesAwait`, `usage.ts`, `sharing.ts` and `order.ts`; a named
  callback is a call in `usage.ts`. Without
  it, a variable used only in a callback after `await` stays on the C stack and is garbage on resume.
- `MUTABLE_CAPTURE` (`checkCapture` in `subset.ts`): an inline callback may change variables of the function around it, not of the
  module.
- State fields: `StateField` holds one scalar (`packages/compiler/src/types.ts`), and `stateType`
  rejects the rest (`stateType` in `packages/compiler/src/analysis/program.ts`). For arrays, `notify_*` skips the
  `value == prev` test (`watcher` in `packages/compiler/src/emit/handlers.ts`), `argumentTypes` in `lower/handlers.ts` passes one
  argument, and `g_prev` disappears when only arrays are watched (`emitState` in `packages/compiler/src/emit/state.ts`).
- `@0xp/panio/std`, which the simulator runs: `reactive` sees only assignments to a field
  (`packages/std/src/core.ts`). Wrap arrays, also newly assigned ones, in a Proxy whose `set` trap
  reports every write except `length` set to its current value. Track changed fields by key, and take the
  set at the start of a dispatch, since `watch` compares values (`notify` in `core.ts`).
- `WatchHandler` (`packages/std/src/types.ts`): `(value: T) => ...` when `[T] extends [readonly
  unknown[]]`, otherwise as today. Without the brackets, `boolean` splits into two handler types.

Done when: a helper that writes to `program.state.xs` fires its watcher once per cycle in Bun and C; one
helper works with a flash table and an SRAM array on AVR; an array passed to an `async` helper is intact
after its `await`; `total(xs: number[])` logs the same in Bun and C for `[1, 2, 3]`, for a `u32` next to
`-1`, for fractions and for a `u8[]`.

### P3: growth

- `push`, `pop`, `shift`, `length = 0`, and the pass in §4. Remove `push` from `GROWING_METHODS`
  (`subset.ts`) and its rejection test.
- `push` checks its capacity at run time and faults on a miss.
- Fault path: log with source position, wait until the log has left the device, then `panio_hal_reset()`.
  No HAL has a reset today, and RP2 logs through a buffer (`runtime/hal-rp2/hal_rp2.c`). Add a stub to
  `test/runtime/mock_hal.c`.
- Stack: `fits` compares static SRAM with all SRAM (`reportMemory` in `packages/compiler/src/memory.ts`). Reserve some on
  AVR, sized from `-fstack-usage` of the Nano fixture. This is a margin, not a proof: call chains differ.
- Delete `FixedArray` from `packages/hal` and `test/hal/hal.test.ts`. Nothing else uses it.

Done when: every row under "Results" in §4 is a test, also with the `push` moved into a helper and into a
`forEach` callback; the comparison with brute force runs in the test suite.

### P4: arrays as results

- Returning arrays, `map`, `filter`, `slice`, `concat` and array spread, with temporaries.
- Replacing state fields, with the checks in §2. `state.xs = state.xs.map(f)` must not run in place: `f`
  may read `state.xs`, and `[1, 2].map((v) => v + xs[0])` would give `[2, 4]` instead of `[2, 3]`.
- `fill`, `reverse`, `sort` with a comparator, `unshift`, `splice`. `sort` is stable, as in JavaScript;
  `qsort` is not.

Done when: the example in §1 builds for `arduino-nano` without a heap and reports 33 and 32 slots; two live
results of one function stay apart; `state.xs = [...state.xs.slice(-31), v]` reports 32 slots plus its
temporaries; each way to hold an old
array in §2 is an error, also in an `async` watcher and in a `for...of` that calls a replacing helper.

### P5: opt-in heap

- `memory.heap` through `PanioConfig` (`packages/core/src/define-config.ts`), its validation and
  `ProjectOptions`. The heap is an aligned static array in `app.c`, so it counts as SRAM and the cached HAL
  library stays valid.
- One allocator in `runtime/rt` for every board, tested on the host. Two tests list the runtime files:
  `test/compiler/compiler.test.ts` and `test/builder/builder.test.ts`.
- The header and the data are separate allocations, so growing never moves the header. Grow by
  `max(4, capacity / 4)`, at most to 32,767, and in place when the next block is free.
- Only core 0 uses the heap. Arrays on core 1 need a proven limit.
- Reference counts: retain on storing and returning, release on overwrite, scope exit and frame completion.
  Retain the new array before releasing the old one. Parameters are borrowed. Only heap arrays have a count;
  `flags` tells them apart.
- Frames are reused without clearing (`loadFrame` in `packages/compiler/src/emit/handlers.ts`,
  `awaitFunction` in `packages/compiler/src/lower/await.ts`). Set heap fields to null at the start of each run, or the first
  release frees stale memory.
- No cycle collector is needed while element types stay acyclic. Keep both guards: types that contain
  themselves (`convert` in `facts.ts`), and values whose C type differs (`coerce` in `lower/values.ts`). The second stops
  `xs.push(xs)` on `{ length: number }[]`, which TypeScript accepts.
- Heap full: fault as in P3, with requested, used and peak bytes.

Done when: a build without `memory.heap` contains no allocator; a long grow/shrink/release run on the host
ends with 0 B in use; Nano flash cost is measured (a minimal prototype added about 1.5 KB).

### P6: richer elements

- Nested arrays, discriminated unions (`(Temp | Click)[]`), dynamic strings and `join`. Arrays inside
  objects live on the heap; retain and release follow them. `Channel` rejects elements that contain arrays:
  it copies them without a count (`PANIO_CHANNEL_DECL` in `runtime/rt/panio_rt.h`).

### P7: optimization, no change in behavior

- Ring buffer for push-then-`shift` arrays: `shift` moves every element until then.
- `xs.filter(f).length` without an intermediate array.
- In-place `map`, `filter` and `slice` where nothing can observe it.
- Shared static slots for locals that are never live together.

## 6. Risks

- **A limit that is too small** is caught by the check in `push`, as a reset in the field. Hence the
  comparison with brute force.
- **Differences to JavaScript that remain**: `xs[i]!` out of range (`undefined` there), dropped writes out of
  range (JavaScript extends the array). Both only show in programs with that bug.
- **The simulator** does not run `panio check` first. Code that the compiler rejects still runs there, and
  the heap never fills up.
- **Watchdog reset on old Nano bootloaders** may loop instead of restarting. From general knowledge, not
  checked here; test on hardware before relying on it.
- **Nothing here has run on a physical board.** AVR results come from compiled C snippets.
