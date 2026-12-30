# panio

Microcontroller firmware in TypeScript, compiled to C11. Boards with Wi-Fi can also serve [a browser UI](#web-ui) from the same project, and [tests](#tests) run on a virtual board.

```ts
import { board } from "@0xp/panio/board";
import { Program, ms } from "@0xp/panio/std/core";
import { Led } from "@0xp/panio/std/led";

const program = new Program(board, {
  devices: { led: new Led(board.pins.LED) },
});

program.every(ms(500), () => {
  program.devices.led.toggle();
});
```

## Quick start

Needs [Bun](https://bun.sh) 1.5+.

```sh
bunx @0xp/panio@latest init my-app
cd my-app
bun test
bun run sim
bun run doctor
bun run dev
```

`init --template <name>` picks the code to start from:

| Template     | What you get                                                               | Needs Wi-Fi |
| ------------ | -------------------------------------------------------------------------- | ----------- |
| `empty`      | A program that logs a greeting                                             | no          |
| `blinker`    | An LED that blinks every 500 ms (default)                                  | no          |
| `button`     | A blinking LED that a button pauses and resumes                            | no          |
| `ssd1306`    | "Hello world!" on an SSD1306 OLED display over I2C                         | no          |
| `st7789`     | "Hello world!" on an ST7789 color display over SPI                         | no          |
| `api`        | A JSON API with one route                                                  | yes         |
| `web-server` | A web page with a button that toggles the LED                              | yes         |
| `web-ui`     | A [Preact page](#web-ui) that shows the LED live and controls its blinking | yes         |

The optional [VS Code extension](editors/vscode/) checks on save, ranks pins by bus signal, shows hardware hovers and live syntax diagnostics (compatible with TypeScript 7), and lets you select a board and port, build, flash, monitor and simulate. Build with `bun run build:vscode` from the repo root.

## Commands

| Command             | Does                                       |
| ------------------- | ------------------------------------------ |
| `panio init [name]` | Create a project (`--board`, `--template`) |
| `panio check`       | Check types, SRAM and HTTP resources       |
| `panio build`       | Compile the firmware                       |
| `panio size`        | Show flash and SRAM by group and item      |
| `panio flash`       | Build and flash                            |
| `panio monitor`     | Stream the serial log                      |
| `panio dev`         | Rebuild, flash and monitor on save         |
| `panio boards [id]` | List boards, or show a pinout              |
| `panio ports`       | List serial ports and UF2 volumes          |
| `panio doctor`      | Check toolchains or fetch with `--install` |
| `panio-sim [dir]`   | Run on a virtual board in the browser      |

`panio size [--board <id>] [--dir <path>]` makes a fresh build and shows what your code, drivers, web files, runtime and SDK use. It ranks items by the larger fraction of the board’s flash or SRAM limit, with source locations for project code. Initialized data counts in both memories.

## Tests

`bun test` runs your app on a virtual board. `panio init` writes a first test like this one:

```ts
import { expect, test } from "bun:test";

import { Simulator } from "@0xp/panio/hal-sim";

test("blinks the LED every 500 ms", async () => {
  await using sim = await Simulator.start({ clock: "stepped" });
  await sim.send({ type: "step", ms: 500 });
  const { logs } = await sim.snapshot();
  expect(logs.map(({ message }) => message)).toContain("led on");
});
```

With `clock: "stepped"`, time only moves when the test says so. Leave it out to run in real time, for example to call your web server:

```ts
await using sim = await Simulator.start();
const response = await fetch(`${await sim.serverUrl()}/api/hello`);
```

`await using` stops the simulator when the test ends. To share one between the tests of a file, stop it in `afterAll`:

```ts
const sim = await Simulator.start();
afterAll(() => sim.stop());
beforeEach(() => sim.reload()); // restarts the app, keeps saved settings
```

Don't put `await using` at the top level of a test file: it would stop the simulator before the first test.

## Boards

The 24 board IDs below work with `--board`. Run `panio boards <id>` for pin names and bus routes.

| MCU              | Board IDs                                                  | Flash  | PSRAM |
| ---------------- | ---------------------------------------------------------- | ------ | ----- |
| RP2040           | `pico`, `picow`, `maker-pi-pico-mini-w`, `ws-rp2040-round` | 2 MiB  | —     |
| RP2040           | `feather-rp2040`                                           | 8 MiB  | —     |
| RP2040           | `pico-lipo`                                                | 16 MiB | —     |
| RP2350           | `pico2`, `pico2w`                                          | 4 MiB  | —     |
| RP2350           | `beetle-rp2350`                                            | 2 MiB  | —     |
| ESP32-C3         | `esp32-c3`, `esp32-c3-supermini`, `esp32-c3-oled`          | 4 MiB  | —     |
| ESP32-C5, C6     | `esp32-c5`, `esp32-c6`, `esp32-c6-supermini`               | 4 MiB  | —     |
| ESP32-S3         | `esp32-s3`, `xiao-esp32-s3`                                | 8 MiB  | —     |
| ESP32-S3         | `esp32-s3-n16r8`                                           | 16 MiB | 8 MiB |
| ESP32-S3         | `esp32-s3-supermini`                                       | 4 MiB  | 2 MiB |
| ESP32-WROOM-32   | `esp32`                                                    | 4 MiB  | —     |
| ESP32-PICO-V3-02 | `m5stickc-plus2`                                           | 8 MiB  | 2 MiB |
| AVR              | `arduino-nano`, `arduino-micro`                            | 32 KiB | —     |
| AVR              | `arduino-uno-v2`                                           | 48 KiB | —     |

See the [board matrix](specs/spec-v0.md#2-target-board-matrix) for SRAM, radio support and pin restrictions.

## Events and changing values

- `program.on(button.press, handler)` runs the handler on every event.
- `program.watch("count", handler)` runs it when a state field changes, and `program.watch(() => led.isOn(), handler)` when the function returns a new value.
- `program.when(() => program.state.count > 3, handler)` runs it each time the condition becomes true.
- `await program.until(() => program.state.ready)` pauses a task until the condition is true.

The function you give to `watch` or `when` can be async, for example to read a sensor:

```ts
program.watch(
  async () => Math.round((await program.devices.pot.readRatio()) * 100),
  (percent, prev) => log(`${prev}% -> ${percent}%`),
  { interval: ms(20) },
);
```

It runs again and again, with a pause of 100 ms after each run unless you set `interval`. The value is only as fresh as the last run. Set a longer `interval` for reads that use the network or drain a battery.

## Settings that survive a reboot

```ts
const program = new Program(board, {
  state: { brightness: 50, mode: "auto" as "auto" | "manual", led: { isOn: true }, ticks: 0 },
  persist: ["brightness", "mode", "led"],
});
```

List top-level state keys. Objects include every field inside them. Booleans, numbers and unions of string literals survive reset, power loss, deep sleep and firmware updates. Here `ticks` starts at zero on every boot. Loading happens before user code and doesn't trigger `watch`.

A save waits until no setting has changed for two seconds, but at most 10 minutes after the first unsaved change. One save covers everything since the last one, and unchanged values aren't written. `deepSleep` saves immediately. A power cut before a save finishes can lose the latest edits.

Both times can be set:

```ts
persist: { keys: ["brightness", "mode"], debounce: ms(500), limit: sec(60) },
```

A longer `limit` protects the memory from values that never stop changing. With 10 minutes, those cause 144 saves a day; with two seconds it would be 43,200. [AVR EEPROM](https://www.microchip.com/content/dam/mchp/documents/MCU08/ProductDocuments/DataSheets/ATmega4808-09-DataSheet-DS40002173C.pdf) is rated for 100,000 writes per cell. Flash endurance varies by chip, typically 100,000 erases per sector on [RP2](https://mm.digikey.com/Volume0/opasdata/d220001/medias/docus/6661/W25Q16JV.pdf) and [ESP32](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/api-guides/file-system-considerations.html). RP2 fits 16 small saves per sector. ESP32 NVS spreads writes over eight sectors.

Once both RP2 sectors fill, one in 16 small saves erases a sector. Both cores and all interrupts pause during the erase (45 ms typical, 400 ms maximum on the W25Q16JV). Incoming `Uart` bytes can be lost and BLE links can drop.

## Web server

Start with a Wi-Fi board. The `web-server` template serves an LED toggle at `/`. `GET /api/status` reads the LED state and `POST /api/status` toggles it.

```sh
bunx @0xp/panio@latest init my-web --board picow --template web-server
cd my-web
bun run sim --http-port 0
```

Open the HTTP server URL printed by the simulator. The app runs on a separate port from the workbench. On hardware, the starter creates a `panio-web` access point with password `panio1234` and logs the URL.

For a JSON API without a page, use `--template api`. Its only route answers `GET /api/hello` with `{"message":"Hello world!"}`.

Add handlers under `src/api/` and pages under `src/web/`. `panio check` typechecks both. The [web server reference](specs/spec-v0.md#file-based-web-server) covers typed JSON, streaming, server-sent events and WebSockets.

### Web UI

The `web-ui` template is a [Preact](https://preactjs.com) page that follows a blinking LED live over server-sent events from `GET /api/led` and switches the blinking with `PUT /api/led`.

```sh
bunx @0xp/panio@latest init my-ui --board picow --template web-ui
```

```
src/
├── main.ts             # firmware
├── api/led/route.ts    # firmware
├── shared/types.ts     # types for both sides
└── web/                # browser
    ├── index.html      # every .html outside public/ is a page
    ├── main.tsx
    ├── style.css
    ├── tsconfig.json   # DOM types and JSX
    └── public/         # optional, served as it is at /
```

Bun bundles the pages with everything they import, including npm packages, and the result is stored in flash. The page of the template takes about 7 KB there. Set `web` in `panio.config.ts` to use another folder. In an existing project, also add that folder to `exclude` in `tsconfig.json`.

## Library

Import by name from `@0xp/panio/std` or a subpath. The [driver table](specs/spec-v0.md#device-drivers) lists module names for imports such as `@0xp/panio/std/drivers/ssd1306`.

| Subpath                            | Exports                                                                                                                      |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `/core`                            | `Program`, `Channel`, `us`, `ms`, `sec`, `hz`, `sleep`, `log`, `now`, `nowUs`, `clamp`, `mapRange`                           |
| `/sleep`                           | `deepSleep`, `wakeReason`                                                                                                    |
| `/input`, `/led`, `/gpio`          | `Button`, `RotaryEncoder`, `Led`, `NeoPixel`, `DigitalIn`, `DigitalOut`                                                      |
| `/bus`, `/shift`                   | `I2cDevice`, `SpiDevice`, `ShiftIn`, `ShiftOut`                                                                              |
| `/analog`, `/uart`, `/ultrasonic`  | `AnalogInput`, `Uart`, `Ultrasonic`                                                                                          |
| `/motor`, `/stepper`, `/buzzer`    | `Servo`, `Motor` (2 or 3 pins), `Stepper`, `Buzzer`                                                                          |
| `/gfx`, `/jpeg`                    | `Canvas`, `rgb565`, `decodeJpegToCanvas`                                                                                     |
| `/camera`, `/sd`                   | `Camera`, `SdCard`                                                                                                           |
| `/wifi`, `/http`, `/udp`, `/ble`   | `Wifi`, `HttpServer`, `Response`, `UdpSocket`, `Ble`                                                                         |
| `/drivers/` displays               | `SSD1306` (including 72×40), `ST7789`, `GC9A01`, `ST7735S`, `MAX7219`, `ILI9341`, `ILI9486` (`shift16` or `spi8`), `SSD1680` |
| `/drivers/` touch and RFID         | `XPT2046`, `FT6336U`, `RC522`                                                                                                |
| `/drivers/` sensors                | `BME280`, `HX711`, `MT6701`, `AS5600`, `LD2410C`, `MMC5603`, `MLX90393`                                                      |
| `/drivers/` IMUs and GY-85         | `MPU6050`, `MPU6500`, `MPU9250`, `MPU9255`, `MPU6886`, `ADXL345`, `QMC5883L`, `ITG3205`, `BMP085`                            |
| `/drivers/` clocks, memory and I/O | `DS3231`, `DS1307`, `BM8563`, `AT24C32`, `ADS1115`, `PCA9685`                                                                |
| `/drivers/` power                  | `INA219`, `INA226`, `INA3221`, `AP33772S`, `FUSB302`, `IP2368`, `IP2366`, `IP2363`, `IP2369`, `SW2303`                       |
| `/pulse`                           | `PulsePin`, `DShot`, `IrNec`, `DHT11`, `DS18B20`, `Ook433`                                                                   |
| `/ble-central`, `/audio`           | `BleCentral`, `AudioInput`, `AudioOutput`                                                                                    |

`/pulse` and `/audio` run in the simulator and compile for ESP32 and RP2. `/ble-central` does the same on boards with BLE.

Use plain `T[]` for parameters, return values and reactive state. panio infers capacity for bounded growth. Set `memory.heap` to a byte count in `panio.config.ts` for arrays with no inferred bound, nested arrays or strings you build and keep at runtime.

## Limits

- Firmware uses a typed subset of TypeScript without arbitrary npm packages or dynamic JavaScript.
- Wi-Fi works on all ESP32 boards and the CYW43 boards (`picow`, `pico2w`, `maker-pi-pico-mini-w`). These boards also support BLE except `esp32` and `m5stickc-plus2`.
- The HTTP server uses plain HTTP. HTTPS client requests require ESP32.

MIT
