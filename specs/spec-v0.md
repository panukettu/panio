# panio v0 Specification

## 1. v0 Objective

Write, typecheck, build, flash and monitor event-driven panio TypeScript projects from **VS Code and the CLI** across all three MCU families. The toolchain requires neither Python nor Arduino Core. The VS Code extension is optional.

---

## 2. Target Board Matrix

`panio boards --json` lists the 24 manifests in `#boards`. Flash is the full `flashBytes` capacity. The PSRAM column gives `psramBytes` in MiB. HTTP is the extra SRAM estimate (`httpOverheadBytes`) in bytes, before connection buffers. A dash means the manifest omits the field.

| Phase | Board ID               | MCU or module    | SRAM (KiB) | Flash  | PSRAM (MiB) | HTTP (B) | Protocol       |
| ----- | ---------------------- | ---------------- | ---------- | ------ | ----------- | -------- | -------------- |
| 1     | `arduino-nano`         | ATmega328P       | 2          | 32 KiB | —           | —        | `stk500v1`     |
| 1     | `esp32-c3`             | ESP32-C3         | 400        | 4 MiB  | —           | 8192     | `espflash`     |
| 1     | `pico`                 | RP2040           | 264        | 2 MiB  | —           | —        | `uf2-picoboot` |
| 2     | `arduino-micro`        | ATmega32U4       | 2.5        | 32 KiB | —           | —        | `avr109`       |
| 2     | `arduino-uno-v2`       | ATmega4809       | 6          | 48 KiB | —           | —        | `updi`         |
| 2     | `esp32`                | ESP32-WROOM-32   | 320        | 4 MiB  | —           | 8192     | `espflash`     |
| 2     | `m5stickc-plus2`       | ESP32-PICO-V3-02 | 320        | 8 MiB  | 2           | 8192     | `espflash`     |
| 2     | `esp32-c3-supermini`   | ESP32-C3         | 400        | 4 MiB  | —           | 8192     | `espflash`     |
| 2     | `esp32-c3-oled`        | ESP32-C3         | 400        | 4 MiB  | —           | 8192     | `espflash`     |
| 2     | `esp32-c5`             | ESP32-C5         | 384        | 4 MiB  | —           | 8192     | `espflash`     |
| 2     | `esp32-c6`             | ESP32-C6         | 512        | 4 MiB  | —           | 8192     | `espflash`     |
| 2     | `esp32-c6-supermini`   | ESP32-C6         | 512        | 4 MiB  | —           | 8192     | `espflash`     |
| 2     | `esp32-s3`             | ESP32-S3         | 512        | 8 MiB  | —           | 8192     | `espflash`     |
| 2     | `xiao-esp32-s3`        | ESP32-S3         | 512        | 8 MiB  | —           | 8192     | `espflash`     |
| 2     | `esp32-s3-n16r8`       | ESP32-S3         | 512        | 16 MiB | 8           | 8192     | `espflash`     |
| 2     | `esp32-s3-supermini`   | ESP32-S3         | 512        | 4 MiB  | 2           | 8192     | `espflash`     |
| 2     | `picow`                | RP2040           | 264        | 2 MiB  | —           | 16896    | `uf2-picoboot` |
| 2     | `pico-lipo`            | RP2040           | 264        | 16 MiB | —           | —        | `uf2-picoboot` |
| 2     | `maker-pi-pico-mini-w` | RP2040           | 264        | 2 MiB  | —           | 16896    | `uf2-picoboot` |
| 2     | `feather-rp2040`       | RP2040           | 264        | 8 MiB  | —           | —        | `uf2-picoboot` |
| 2     | `ws-rp2040-round`      | RP2040           | 264        | 2 MiB  | —           | —        | `uf2-picoboot` |
| 2     | `pico2`                | RP2350           | 520        | 4 MiB  | —           | —        | `uf2-picoboot` |
| 2     | `pico2w`               | RP2350           | 520        | 4 MiB  | —           | 16896    | `uf2-picoboot` |
| 2     | `beetle-rp2350`        | RP2350           | 520        | 2 MiB  | —           | —        | `uf2-picoboot` |

The three HALs are `hal-avr` (ATmega), `hal-rp2` (RP2040 and RP2350) and `hal-esp32`. Bootloaders limit application space to 30 KiB on Nano and 28 KiB on Micro. ESP32 applications start at `0x10000`.

All 12 ESP32 boards and the three CYW43 boards (`picow`, `pico2w`, `maker-pi-pico-mini-w`) support Wi-Fi and HTTP. Of these, 13 also support BLE. The pinned SDK lacks NimBLE on the classic ESP32 (`esp32` and `m5stickc-plus2`). Zigbee and Thread on C5 and C6 are manifest metadata only.

Classic ESP32 GPIO34–39, where exposed, are `inputOnly` and `noPull`. Use external pulls. The M5StickC Plus2 reserves GPIO4 (`powerHoldPin`, alias `POWER_HOLD`) for battery power. Its ST7789 starter drives the onboard 135×240 panel. The `esp32` starter uses the same dimensions on `SCK`, `MOSI`, `SS` and GPIO21 (DC).

---

## 3. Developer Experience (VS Code + Project Format)

### Project Layout

```
my-project/
├── package.json
├── panio.config.ts        # or panio.config.json
├── tsconfig.json          # extends @0xp/panio/tsconfig.base.json, which excludes src/web
├── .panio/
│   └── board.d.ts         # auto-generated from active board in panio.config
├── src/
│   ├── main.ts
│   ├── api/hello/route.ts   # api
│   ├── api/status/route.ts  # web-server
│   ├── api/led/route.ts     # web-ui
│   ├── shared/types.ts      # web-ui: types for the firmware and the page
│   └── web/                 # code for the browser
│       ├── index.html       # web-server, web-ui
│       ├── main.tsx         # web-ui, with style.css and tsconfig.json
│       └── public/          # optional, served as it is
└── test/
    ├── main.test.ts       # example simulator test run with `bun test`
    └── tsconfig.json      # extends ../tsconfig.json and adds the types of Bun
```

`test/main.test.ts` runs the app with `Simulator.start()` from `@0xp/panio/hal-sim` ([architecture](architecture.md#live-workbench-bun-run-sim)). The project folder is the working directory, so run `bun test` there. `init` adds `@types/bun` to `devDependencies` unless `package.json` names it already. Only `test/tsconfig.json` uses it, so firmware code that uses a Bun API is a type error.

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

### File-based web server

Create a project with `panio init my-web --board picow --template web-server`. The starter exports `program` from `src/main.ts`, starts a SoftAP and serves `src/web/index.html` at `/`. In `src/api/status/route.ts`, `GET` returns the LED state and `POST` toggles it. `test/main.test.ts` fetches the page and exercises both handlers against the live simulator.

The `api` template starts the same SoftAP without an LED or static files. `GET` in `src/api/hello/route.ts` returns `{"message":"Hello world!"}`, the starter logs the URL of that route and the test fetches it.

The `web-ui` template blinks the LED, and its Preact page follows the LED live and switches the blinking on and off. In `src/api/led/route.ts`, `GET` sends the latest `LedState` as a server-sent event after a change and at least every 10 s, so that the connection of a closed page is freed. A slow connection skips states in between. `PUT` takes a `BlinkRequest`. Both types are in `src/shared/types.ts`. Every open page keeps a connection, so `maxConnections` is 8. `preact` is a dependency of the project, not of `@0xp/panio`. The page is the same on every board, so it has no brightness control: the LED of the CYW43 boards is on the radio chip and has no PWM.

These optional keys control discovery. Both directories must be under `src/` and cannot overlap.

| Key          | Default     | Meaning                                                        |
| ------------ | ----------- | -------------------------------------------------------------- |
| `web`        | `"src/web"` | Pages for the browser, and files served as they are            |
| `api.path`   | `"src/api"` | Route modules                                                  |
| `api.prefix` | `"/api"`    | Slash-prefixed path without a trailing slash, or `""` for root |

Every `*.html` in the `web` folder outside its `public/` is a page. Bun bundles and minifies the pages with the scripts, styles, images and npm packages that they use. Other files in the folder are not served. `<web>/public/**` is served from `/` without changes. Links that start with `/` are left for the server to answer. Scripts written inside a page stay as they are, so they can only import URLs, public files and names in an import map. Load everything else with `<script type="module" src="./app.ts">`.

The firmware and the browser code have separate types. `tsconfig.base.json` excludes `src/web`, and `src/web/tsconfig.json` of the `web-ui` template extends `@0xp/panio/tsconfig.web.json`, which adds DOM types, JSX and types for imported images, fonts and CSS modules, so `tsc -p .` checks the firmware and `tsc -p src/web` the page. `panio check`, `build`, `size` and `flash` check both. Without a `src/web/tsconfig.json`, they check the page with the options of the firmware plus DOM types and JSX for React. `init` writes the exclusion for another configured `web` folder to a new `tsconfig.json`. An existing one needs `"exclude": ["src/<folder>"]`.

Builds store each file in flash, using gzip only when smaller. `index.html` also serves its directory URL. `api.gzip` and `api.maxAssetBytes` are not config options. The compiler checks the combined asset size against application flash.

Declare `new HttpServer(board.wifi, options)` in `program.devices`. Join a network with `wifi.connect` or start a SoftAP with `await wifi.startAp(ssid, password, { channel })`. Check the result before `await server.start()`. `wifi.apIp()` gives the AP address. `await server.stop()` and `await wifi.stopAp()` stop the services independently.

| `HttpServer` option | Default | Range                             |
| ------------------- | ------- | --------------------------------- |
| `port`              | 80      | 0..65535 (0 requests a free port) |
| `maxConnections`    | 4       | 1..8                              |
| `rxBufferSize`      | 2048    | 256..65519 B per connection       |
| `txBufferSize`      | 1024    | 256..65525 B per connection       |

Routes follow the Next.js App Router convention. `src/api/led/[id]/route.ts` matches `/api/led/1` with `ctx.params.id` equal to `"1"`. `index.ts` also names its directory, and `src/api/status.ts` names `/api/status`. Literal segments take priority over parameters. A route shadows a static file at the same URL. Discovery skips names beginning with `_` and files ending in `.d.ts`, `.test.ts` or `.spec.ts`.

- Export `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD` or `OPTIONS`. Handlers can take a `Request` and a `RouteContext<"id">` matching the path parameters. Return a `Response` or `Promise<Response>`. `HEAD` falls back to `GET`.
- `req` exposes `method`, `path`, `url`, `query(name)`, `header(name)` and `text()`. `req.json<T>()` returns `Result<T, JsonError>` synchronously. Firmware checks numbers, booleans, strings, arrays, literal or tagged unions, and structs with up to 64 fields. Optional fields such as `level?: number` can be absent. Decoded arrays need `memory.heap`.
- Import `Response` from `@0xp/panio/std/http`. Use `Response.text`, `Response.html`, `Response.json`, `Response.redirect` or `Response.error` for a single reply. `Response.error(message, status = 500)` answers like `Response.text(message, { status })`. Its status is a 4xx or 5xx code that the firmware has a reason phrase for. Unlike `Response.error()` of the web platform, it needs a message. `Response.stream` takes an async callback that awaits `writer.write(chunk)`. `Response.sse` takes one that awaits `writer.send({ data, event, id, retryMs })`. Only `data` is required.
- Export `WS(socket: WsSocket)` for WebSockets. A second parameter can take the route context. Use `receive`, `send`, `sendBytes`, `isOpen` and `close`. The handler returns `void` or `Promise<void>`. Without a `WS` route, firmware omits `PANIO_USE_WS`, its codec and per-connection WebSocket state.

`panio-sim --http-port 0` runs the app on a free loopback port. Its HTTP, SSE and WebSocket endpoints accept real clients. The workbench uses a separate port. The simulator parses JSON with `JSON.parse` and cannot check the erased type `T`.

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
  const ready = await oled.init();
  if (!ready.ok) return;
  oled.canvas.clear();
  oled.canvas.text(8, 28, "Hello world!");
  await oled.flush();
  await sleep(ms(100));
});
```

Add `persist: ["blinking"]` alongside `state` to remember the button setting across boots. On RP2 and dual-core Xtensa boards, `.panio/board.d.ts` also exposes `program.spawn1(async () => { ... })`.

### VS Code Integration (v0)

- TypeScript uses `tsconfig.json` and `.panio/board.d.ts` for pin completion, capability errors, hover docs and go-to-definition. `panio init`, `check` and `build` refresh the board declarations.
- `panio check` and `panio build` emit clickable `file:line:col` diagnostics.
- The optional extension in `editors/vscode/` checks on save by default, shows diagnostics and SRAM use, and provides board and port pickers, tasks, build, flash, monitor, dev and simulator commands.
- Its native VS Code providers (compatible with TypeScript 7) rank pins by bus signal, add board/bus/pin/primitive hovers, and report unsupported syntax while typing. They leave the `web` folder to TypeScript, and saving any of its files runs a check. `bun run build:vscode` builds it from the repository root.

### Core API (`@0xp/panio`)

- `check()` and `build()` accept `virtualFiles`, a map of project-relative paths to unsaved text, including routes and assets.
- `check()` and `build()` expose `CheckResult.memory` and `CheckResult.report` when analysis completes, including SRAM or flash overflow. The `ProgramReport` summarizes active cores, build features, devices and pins, channels, executor slots and SRAM. With an `HttpServer`, `report.http` holds an `HttpReport`. The text output of `check` and `build` shows route and asset URL counts, asset bytes, maximum connections and RX/TX sizes. Each file counts once toward bytes, before compression on `check` and as stored on `build`.
- `listPorts(board?, options?)` returns the flasher result for all detected ports or those matching one board.

---

## 4. CLI Commands (v0)

| Command                                                  | Behavior                                                                                                              |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `panio init [name] [--board <id>] [--template <id>]`     | Creates a project (§3), keeps existing files and installs its packages.                                               |
| `panio boards [id]`                                      | Lists boards or shows the pins and buses of one board.                                                                |
| `panio ports [--board <id>]`                             | Lists serial ports and UF2 volumes with board hints. Works outside a project.                                         |
| `panio check [--board <id>]`                             | Checks types and the TS subset, refreshes board declarations and reports SRAM, arrays and HTTP resources without GCC. |
| `panio build [--board <id>]`                             | Compiles generated C11, links the HAL archive and reports firmware size, SRAM and HTTP resources.                     |
| `panio size [--board <id>] [--dir <path>]`               | Rebuilds and shows flash and SRAM bytes and shares by group, then the largest items with source locations.            |
| `panio flash [--board <id>] [--port <p>] [--force]`      | Builds if stale or forced, detects the port and flashes via the Rust flasher.                                         |
| `panio monitor [--board <id>] [--port <p>] [--baud <n>]` | Streams serial logs with UTC timestamps and reconnects after resets.                                                  |
| `panio dev [--board <id>] [--port <p>]`                  | Watches `src/` and config, rebuilds, flashes and monitors.                                                            |
| `panio doctor [--board <id>] [--install]`                | Checks GCC, SDKs and the flasher for configured boards, or all boards outside a project.                              |

`init` prompts for missing choices when interactive. Defaults are `pico` and `blinker`. Templates are `empty`, `blinker`, `button`, `ssd1306`, `st7789`, `api`, `web-server` and `web-ui` (the last three need Wi-Fi). The `ssd1306` template uses `OLED_SDA` and `OLED_SCL` for the 72×40 panel on `esp32-c3-oled`.

`doctor --install` requires a project or `--board`. It downloads missing toolchains and SDKs. The flasher installs separately.

`size` shows each group’s share of the linked totals and the totals against the same limits as `build`. The flash limit excludes the first 64 KiB on ESP32 and any space reserved for `persist`. Both tables rank by the larger fraction of either limit. After the seven largest items, entries with source locations take priority for the remaining eight places. Inlined code counts toward its innermost function where debug information allows. Initialized data counts in both columns. The group totals match `build`. With `--json`, success emits one `size` event with the same `SizeReport` as `size({ projectRoot, board })` from `@0xp/panio`.

- Every command except `boards` and `ports` takes `--dir <path>` and defaults to the working directory.
- Global flags, before or after the command: `--json`, `-h` / `--help`, `-v` / `--version`.
- `--json` prints one JSON object per line on stdout. Project commands emit `PanioEvent`s. `boards` prints one `BoardManifest` per board. `ports` prints one `{ "type": "ports", "ports": [...] }` record, even when the list is empty.
- Failures emit `{ "type": "error", "code", "message" }` with `INVALID_ARGS` for wrong usage. Compile failures use the `diagnostics` event alone. `--help` and `--version` print `{ "type": "help", "text" }` and `{ "type": "version", "version" }`.
- Exit codes: `0` success, `1` failure, `2` wrong usage. Ctrl-C ends `monitor` and `dev` with `0` and interrupts every other command.

---

## 5. Compiler v0 Feature Set

**Included in v0**

- Typechecking & subset enforcement with source-mapped error diagnostics.
- Warnings for programs that compile but are likely wrong on the device, such as an ignored `init()` result, an input without `pull` or a loop that blocks other tasks (`specs/architecture.md` §3).
- Declarative `new Program(board, { state, persist, devices })` lowers to flat state, one dirty bit per watched field and static devices. The compiler checks pin collisions, bus wiring, I2C addresses and cross-core peripheral ownership.
- The compiler checks `Servo`, `Buzzer`, `Motor` and `Led.setBrightness` against `board.pwm`. Missing PWM outputs, incompatible frequencies, channel or prescaler conflicts and exhausted LEDC resources give `PWM_CONFLICT`.
- Sized primitives (`u8`..`i32`, `f32`, `bool`), compile-time numeric and string `enum` / `const enum` (without reverse mapping or runtime enum objects), duration and frequency helpers (`us`, `ms`, `sec`, `hz`), structs with optional fields (`?:`), compile-time constant string/integer computed property keys and bracket member reads/writes (including `?.`, `??`, compound/logical/update assignments, `program.state`, unions, and `Result`), object destructuring (renaming, computed constant keys, short-circuiting defaults, nested plain-struct patterns, and destructured object parameters with defaults), tagged and shape-tagged unions narrowed by `if`, `switch` and `"key" in obj`, `Result<T, E>` and flash-resident string literals.
- `Channel<T, N>` supports `send`, `recv`, `trySend`, `tryRecv`, `length`, `isFull()` and `isEmpty()`. The three queries use `panio_channel_len`.
- `Math` support includes constants (`E`, `LN2`, `LN10`, `LOG2E`, `LOG10E`, `PI`, `SQRT1_2`, `SQRT2`), functions (`abs`, `floor`, `ceil`, `round`, `trunc`, `min`, `max`, `fround`, `imul`, `clz32`, `sqrt`, `cbrt`, `sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `atan2`, `sinh`, `cosh`, `tanh`, `asinh`, `acosh`, `atanh`, `pow`, `exp`, `expm1`, `log`, `log1p`, `log2`, `log10`, `hypot`, `sign`, `random`) and compile-time folding of pure calls.
- `Number` constants (`NaN`, `POSITIVE_INFINITY`, `NEGATIVE_INFINITY`, `MAX_SAFE_INTEGER`, `MIN_SAFE_INTEGER`), predicates (`Number.isNaN`, `Number.isFinite`, `Number.isInteger`, `Number.isSafeInteger`), `Number(x)` conversion calls (empty -> `0`, numbers, booleans -> `0`/`1`, `undefined` -> `NaN`, optional numbers/booleans -> `f32` or `NaN`, constant string literals; runtime strings, structs and arrays rejected with `UNSUPPORTED`), global `isNaN`, `isFinite` (numeric and optional numeric arguments), `Boolean()`, `Object.is()` (primitives and optionals; structs and arrays are rejected), and `Array.isArray()` (returns `true` for `T[]`/tuples and present optional `T[]`, `false` for TypedArrays and non-arrays) are supported with compile-time folding on constants.
- Compile-time constant folding covers conditional ternaries (`?:`), short-circuiting logicals (`&&`, `||`, `??`), pure comma sequences (`(a, b)`), pure unary `void` (`void 0`), comparisons (`===`, `!==`, `==`, `!=`, `<`, `<=`, `>`, `>=`), string `+`, template literals with compile-time string, boolean, non-finite, or exact integer parts (fractional floats keep runtime `panio_text_f32` formatting), `toString(radix?)` / `toFixed(digits?)`, `String.fromCharCode(...)` (well-formed UTF-16), `String.fromCodePoint(...)` (valid scalar code points), `String(...)`, and `Number(...)` on constants, allowing folded values in module `const`s, array lengths, `program.state`, `enum` initializers, and flash strings without `memory.heap`.
- Arrays support `T[]`, constant-length or literal-initialized `Int8Array`, `Uint8Array`, `Int16Array`, `Uint16Array`, `Int32Array`, `Uint32Array` and `Float32Array` buffers (including static and instance `BYTES_PER_ELEMENT`, `byteLength` with `u32` range, `?.` optional chaining and destructuring), `for...of` and spread. Constant `readonly` literals and read-only typed array tables stay in flash. Optional values support `??` and `?.`, including on array reads. Short-circuit logical assignments (`&&=`, `||=`, `??=`) work as statements. Comma sequences (`a, b`) work in statements, `for` headers, and expressions (not as whole-array values), and unary `void expr` evaluates its operand for side effects and produces `undefined` (unawaited async calls still report `FLOATING_PROMISE`). `switch` supports early `break` inside a `case`, and labeled statements support `break label` and `continue label`. `Float32Array` searches compare in `f32`.
- `push`, `pop`, `shift`, `unshift`, `splice` and `xs.length = 0` change length. The compiler infers capacity from loops, length checks and calls. Without a heap, unbounded growth gives `ARRAY_UNBOUNDED`. Exceeding static capacity at runtime logs the source location and calls `panio_hal_reset()`.
- `program.state` holds booleans, numbers, strings, arrays and nested objects of these.
- Optional `persist` lists distinct top-level state keys. An object includes all its leaves. Only booleans, numbers, unions of string literals and string or numeric enums can be saved. Two copies must fit (14 leaves on Uno v2, 62 on Nano and Micro, 510 on RP2 and ESP32).
- Boot restores the newest complete save before user code, without firing `watch`. After a firmware update, fields match by path and type regardless of order. Missing fields, changed types and removed literal values start at their initial value.
- Changes on either core save together once none has come for `debounce` (2 s by default), but no later than `limit` (10 min by default) after the first unsaved one: `persist: { keys: ["level"], debounce: ms(500), limit: sec(60) }`. Both are constants of at least 1 ms, and `limit` is not shorter than `debounce` (`DURATION_RANGE`). Reverting all changes skips the write. `deepSleep` flushes pending changes. Use this for settings. Continuous changes can wear out AVR EEPROM (100,000 writes per cell) or RP2 and ESP32 flash (typically 100,000 erases per sector, depending on the chip).
- On RP2, once both sectors fill, one in 16 single-page saves erases a sector. Both cores and all interrupts pause for the erase (45 ms typical, 400 ms maximum on the [W25Q16JV](https://mm.digikey.com/Volume0/opasdata/d220001/medias/docus/6661/W25Q16JV.pdf)). `Uart` input can overrun its buffer and BLE links can time out.
- Arrays work as parameters and in `program.state` with `program.watch(...)`. Read methods include `at`, `forEach`, `find`, `findLast`, `findIndex`, `findLastIndex`, `some`, `every`, `includes`, `indexOf`, `lastIndexOf`, `reduce` and `reduceRight`. Callbacks can be inline or named.
- `map`, `filter`, `slice`, `concat` and functions can return new arrays in caller-provided storage. `fill`, `reverse`, `sort` with a comparator and `copyWithin` mutate the array. Static state replacement reports `ARRAY_REPLACED` if an alias can still use the old value.
- `memory.heap` enables growth without a compile-time bound, `let` and conditional arrays, functions that choose between arrays, and state replacements that keep the old array alive. Arrays have at most 32,767 elements, including on the heap.
- Nested arrays and array fields in structs or unions require `memory.heap`. Runtime strings built with templates, `+`, `+=`, `join`, `Number.prototype.toFixed(digits?)` (constant integer `0..6`, default `0`; exact on integers and exact IEEE 754 `f32` decimal rounding without exponential notation), `Number.prototype.toString(radix?)` (default base 10; constant integer `2..36` on integers, base 10 on `f32`), `String.fromCharCode(...codes)` (wraps via `ToUint16`, encodes valid surrogate pairs as 4-byte UTF-8 and lone surrogates as U+FFFD), `String.fromCodePoint(...codes)` (encodes `0..0x10FFFF` as 1–4 byte UTF-8; invalid compile-time constants give `NUMBER_RANGE`, invalid runtime values or surrogates emit U+FFFD), or `String(num)` need a heap only when kept; `log`, devices and `Response` write them without one. `Boolean.prototype.toString()` / `String(bool)` return flash `"true"` / `"false"`, `String()` / `String(undefined)` return flash `""` / `"undefined"`, and `String.prototype.toString()` / `String(str)` return the string without allocating (preserving borrowed-text tracking). Strings support UTF-16 relational comparisons (`<`, `<=`, `>`, `>=`) and non-allocating `startsWith`, `endsWith`, `includes`, `indexOf`, `lastIndexOf`, `charCodeAt` (`f32`; use `charCodeAt(i) | 0` or `codePointAt(i) ?? 0` for exact integer hashing) and `codePointAt` (`u32 | undefined`) with optional UTF-16 positions. Embedded NUL (`\0`) bytes are preserved in `panio_string_t`, `panio_http_slice_t`, JSON encoding, and compile-time string views; `log()`, `Uart.write()`, BLE text writes, and unmanaged `const char *` storage stop at the first `\0`.
- The compiler uses ring buffers for eligible `shift()` queues, fuses `filter(f).length` into a count, runs `map`, `filter` and `slice` in place on compatible temporaries or uniquely held heap arrays, and pools static local buffers in per-core C `union`s.
- `Bytes<N>` and `FixedString<N>` typecheck but have no firmware lowering.
- Static module bundling across `src/` with compiler intrinsics for `@0xp/panio/hal`, `@0xp/panio/std` and its supported subpaths.
- `async function` / `await` lowering to flat C11 `switch (state)` frames.
- `program.spawn(...)`, `program.spawn1(...)` (dual-core boards with automatic `_Atomic` state promotion), `program.on(event, ...)`, `program.watch(key, ...)`, `program.watch(() => value, ...)`, `program.when(condition, ...)`, both also with an async function and `{ interval }`, `program.every(duration, ...)`, `program.until(condition, { timeout })`, `sleep(duration)`.
- The SRAM check includes the heap region when used, server buffers, enabled stack estimates, camera frames in internal RAM and a 256 B stack margin on AVR. Camera frames in PSRAM have separate `psramBytes` and `psramLimitBytes` figures.

**Deferred Past v0**

- `select()` / `race()` multi-future combinators.
- Closures capturing mutable outer state across tasks.
- Arbitrary user-defined generic classes/functions beyond built-in fixed containers.
- Source-level DWARF/SWD debugger integration.

---

## 6. HAL & Stdlib v0 Scope

### HAL primitives

All three HALs provide the following primitives. Radio availability follows §2.

- `clock` exposes `nowMs()`, `nowUs()` and `sleep(duration)`. Deep sleep and wake reason are board-wide.
- `gpio` supports digital I/O, pulls and edge IRQs (`rise`, `fall`, `both`). C11 events carry the level and low 16 bits of the microsecond timestamp.
- `pwm` sets frequency and duty (`u16` or a 0..1 ratio). `adc` reads one channel asynchronously and scales to 0..65535.
- Async transfers include I2C `write`, `read` and `writeRead`, SPI `write` and `transfer` (DMA on RP2 and ESP32, IRQ on AVR), and UART `read` and `write`. UART also provides `log`.
- `neopixel` sends RGB or RGBW buffers. `stepper` drives STEP and DIR pins.

### Portable stdlib

Import by name from `@0xp/panio/std` or its exported subpaths. The compiler supports 70 hardware drivers and five network devices (`Wifi`, `HttpServer`, `UdpSocket`, `Ble` and `BleCentral`). [Runtime modules and build flags](architecture.md#optional-runtime-modules) describe the board-specific implementations.

| Subpath       | API                                                                                                                                                                                       |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/core`       | `Program`, `Channel`, `us`, `ms`, `sec`, `hz`, `sleep`, `now` (ms), `nowUs` (µs), `clamp`, `mapRange`, `log`, `Result`, `ok`, `err`, `isOk`, `isErr`. `timeout` has no firmware lowering. |
| `/sleep`      | `wakeReason()`, `deepSleep({ after, pin, level })`                                                                                                                                        |
| `/input`      | `Button` (debounced `press`, `release`, `change`, `longPress`), `RotaryEncoder` (`turn`, `position`, `reset`)                                                                             |
| `/gpio`       | `Out` (`write`, `high`, `low`, `toggle`, `value`), `In` (`read`, polarity-aware `active`, `change`, `rise`, `fall`), `HIGH`, `LOW`, `NONE`                                                |
| `/led`        | `Led` (on/off/toggle/PWM brightness), `NeoPixel` (RGB/HSV helpers)                                                                                                                        |
| `/analog`     | `Analog` (`read`, `readRatio`, optional sample averaging)                                                                                                                                 |
| `/bus`        | `I2cDevice` (`write`, `read`, `writeRead`, `readReg`, `writeReg`), `SpiDevice` (`write`, `transfer`)                                                                                      |
| `/shift`      | `ShiftOut` and `ShiftIn` for GPIO shift registers, MSB or LSB first                                                                                                                       |
| `/uart`       | `Uart` (`write`, `writeByte`, `readByte`, `readLine`)                                                                                                                                     |
| `/motor`      | `Servo` (`write`, `writeUs`, `detach`), `Motor` (`drive`, `brake`, `coast`) with separate PWM or two PWM pins via `new Motor({ in1, in2 })`                                               |
| `/stepper`    | `Stepper` (`move`, `moveTo`, `position`, `setPosition`, `stop`, `enable`, `disable`). Four slots with STEP, DIR and optional enable. Zero `acceleration` selects constant speed.          |
| `/buzzer`     | `Buzzer` (`tone`, `off`, async `beep`)                                                                                                                                                    |
| `/ultrasonic` | `Ultrasonic` (`read` returns distance in cm or `timeout`)                                                                                                                                 |
| `/wifi`       | `Wifi` (`connect`, `disconnect`, `isConnected`, `rssi`, `ip`, `setPowerSave(enabled)`, `httpGet`, `httpPost`), link events and SoftAP (§3). HTTPS client on ESP32 only.                   |
| `/http`       | `HttpServer` (`start`, `stop`, `isRunning`, `port`), `Request`, `Response`, `RouteContext`, `ChunkWriter`, `SseWriter`, `WsSocket` (§3)                                                   |
| `/udp`        | `UdpSocket` (`bind`, `send`, `recv`, `port`, `isOpen`, `close`). Four sockets, 1..8 queued packets of up to 1472 B each.                                                                  |
| `/ble`        | `Ble` GATT server (`startAdvertising`, `stopAdvertising`, `isConnected`), link events and typed `chars` (`get`, `set`, notifications, `write` events)                                     |
| `/gfx`        | `Canvas` (`mono1`, `rgb565`), pixels, lines, rectangles, circles, text, blits, 5×7 font and `rgb565` helper                                                                               |
| `/jpeg`       | `decodeJpegToCanvas(bytes, canvas, options)` draws a baseline JPEG on a display canvas. `scaleShift` 0..3, `monoThreshold` 128 by default, `dither` set to `"threshold"` or `"bayer4"`.   |
| `/camera`     | `Camera` (`init`, `capture`, `setControl`, `deinit`) for DVP sensors OV2640, OV3660 and OV5640 on classic ESP32 and ESP32-S3                                                              |
| `/sd`         | `SdCard` (`mount`, `unmount`, `isMounted`, `read`, `readText`, `write`, `append`, `remove`, `stat`, `mkdir`)                                                                              |

`deepSleep` never returns. Timer or pin wake starts a fresh boot. `after` rounds up to milliseconds, zero disables the timer and `level` defaults to `"high"`. Without either source the board waits for reset. `wakeReason()` reports `"power_on"`, `"reset"`, `"timer"`, `"pin"`, `"watchdog"` or `"brownout"`.

`Wifi` and `Ble` emit `connected` and `disconnected` events. `Ble` accepts up to 16 characteristics with 1024 B of values in total. For `text` and `bytes`, `maxLength` is 1..244 B (default 20). Byte writes with handlers use a separate 1024 B RX FIFO.

A program can use one camera and one SD card. `Camera` reserves `i2c1` and defaults to 320×240 JPEG in SRAM. Other formats are `"rgb565"` and `"gray8"`. `usePsram: true` requires board PSRAM. `SdCard` supports SPI on RP2 and ESP32. One-bit SDMMC requires classic ESP32 (CMD 15, CLK 14, D0 2) or ESP32-S3 (routable pins).

On AVR, `Uart.readLine()` can return an unmanaged `PANIO_STR_RAM` view of the reusable line buffer. Managed strings copy received text to the reference-counted heap. JPEG input on AVR must be in RAM.

### Device drivers

These modules live under `@0xp/panio/std/drivers/`. `@0xp/panio/hal-sim` exports a matching class with a `Virtual` prefix for each device, for example `VirtualSSD1306`.

| Module     | Driver                                           | Interface and function                                                                                             |
| ---------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `ssd1306`  | `SSD1306`                                        | I2C monochrome OLED (`mono1`), including 72×40                                                                     |
| `st7789`   | `ST7789`                                         | SPI color TFT (`rgb565`)                                                                                           |
| `gc9a01`   | `GC9A01`                                         | SPI round color TFT                                                                                                |
| `st7735s`  | `ST7735S`                                        | SPI color TFT with panel offsets                                                                                   |
| `max7219`  | `MAX7219`                                        | SPI chain of 8×8 LED matrices                                                                                      |
| `ili9341`  | `ILI9341`                                        | SPI color TFT                                                                                                      |
| `ili9486`  | `ILI9486`                                        | `busMode` selects `"shift16"` (default, parallel via shift registers) or `"spi8"` (native SPI, RGB666 on the wire) |
| `ssd1680`  | `SSD1680`                                        | SPI monochrome e-paper                                                                                             |
| `xpt2046`  | `XPT2046`                                        | SPI resistive touch                                                                                                |
| `ft6336u`  | `FT6336U`                                        | I2C capacitive touch                                                                                               |
| `rc522`    | `RC522`                                          | SPI ISO 14443 A card UID reader                                                                                    |
| `bme280`   | `BME280`                                         | I2C temperature, humidity and pressure                                                                             |
| `mpu6050`  | `MPU6050`                                        | I2C accelerometer, gyroscope and temperature                                                                       |
| `mpu9xxx`  | `MPU6500`, `MPU6886`, `MPU9250`, `MPU9255`       | I2C IMUs. The 9250 and 9255 also use the AK8963 magnetometer.                                                      |
| `gy85`     | `ADXL345`, `QMC5883L`, `ITG3205`, `BMP085`       | I2C accelerometer, compass, gyroscope and barometer                                                                |
| `mmc5603`  | `MMC5603`                                        | I2C magnetometer                                                                                                   |
| `mlx90393` | `MLX90393`                                       | I2C magnetometer                                                                                                   |
| `mt6701`   | `MT6701`                                         | I2C magnetic angle encoder                                                                                         |
| `as5600`   | `AS5600`                                         | I2C angle and magnet status                                                                                        |
| `hx711`    | `HX711`                                          | Load-cell ADC on DOUT and SCK                                                                                      |
| `ld2410c`  | `LD2410C`                                        | UART presence radar                                                                                                |
| `ds3231`   | `DS3231`                                         | I2C real-time clock (`read`, `set`)                                                                                |
| `ds1307`   | `DS1307`                                         | I2C real-time clock                                                                                                |
| `bm8563`   | `BM8563`                                         | I2C real-time clock                                                                                                |
| `at24c32`  | `AT24C32`                                        | I2C EEPROM                                                                                                         |
| `ads1115`  | `ADS1115`                                        | I2C four-channel ADC (`read` in volts)                                                                             |
| `pca9685`  | `PCA9685`                                        | I2C 16-channel PWM (`setDuty`, `setPulseUs`)                                                                       |
| `ina219`   | `INA219`                                         | I2C bus and shunt voltage, current and power                                                                       |
| `ina226`   | `INA226`                                         | I2C voltage, current and power                                                                                     |
| `ina3221`  | `INA3221`                                        | I2C three-channel power monitor                                                                                    |
| `ap33772s` | `AP33772S`                                       | I2C USB PD fixed and PPS requests                                                                                  |
| `fusb302`  | `FUSB302`                                        | I2C USB-C orientation, source capabilities and PDO requests                                                        |
| `chargers` | `IP2368`, `IP2366`, `IP2363`, `IP2369`, `SW2303` | I2C charger and power telemetry                                                                                    |

### Pulses, BLE central and audio

These stdlib classes have virtual devices and C11 HAL implementations, and the firmware compiler lowers them from `program.devices`.

| Subpath        | Classes                                                 | Availability                                                            |
| -------------- | ------------------------------------------------------- | ----------------------------------------------------------------------- |
| `/pulse`       | `Pulse`, `DShot`, `IrNec`, `DHT11`, `DS18B20`, `Ook433` | ESP32 and RP2 pulse transmission and capture                            |
| `/ble-central` | `BleCentral`                                            | BLE boards. Scan, connect, read, write and subscribe to one peripheral. |
| `/audio`       | `AudioInput`, `AudioOutput`                             | ESP32 and RP2. I2S input and output, PDM input.                         |

`createSimBoard` exposes `sim.stepper` on all boards, `sim.camera` on Xtensa, `sim.sd`, `sim.pulse` and `sim.audio` on non-AVR boards, and `sim.bleCentral` on BLE boards. Use `sim.attachI2c`, `sim.attachSpi`, `sim.attachHx711` or `sim.attachLd2410c` for explicit wiring. The [workbench](architecture.md#virtual-hardware-simulator) recognizes a subset automatically.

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
