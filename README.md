# panio

Microcontroller firmware in TypeScript, compiled to C11.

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

The optional [VS Code extension](editors/vscode/) checks on save, ranks pins by bus signal, shows hardware hovers and live syntax diagnostics (compatible with TypeScript 7), and lets you select a board and port, build, flash, monitor and simulate. Build with `bun run build:vscode` from the repo root.

## Commands

| Command             | Does                                       |
| ------------------- | ------------------------------------------ |
| `panio init [name]` | Create a project (`--board`, `--template`) |
| `panio check`       | Type check and estimate SRAM               |
| `panio build`       | Compile the firmware                       |
| `panio flash`       | Build and flash                            |
| `panio monitor`     | Stream the serial log                      |
| `panio dev`         | Rebuild, flash and monitor on save         |
| `panio boards [id]` | List boards, or show a pinout              |
| `panio ports`       | List serial ports and UF2 volumes          |
| `panio doctor`      | Check toolchains or fetch with `--install` |
| `panio-sim [dir]`   | Run on a virtual board in the browser      |

## Boards

| Family       | IDs                                                                  |
| ------------ | -------------------------------------------------------------------- |
| Raspberry Pi | `pico` `picow` `pico2` `pico2w`                                      |
| ESP32        | `esp32` `m5stickc-plus2` `esp32-s3` `esp32-c3` `esp32-c5` `esp32-c6` |
| Arduino      | `arduino-nano` `arduino-micro` `arduino-uno-v2`                      |

See the [full board matrix](specs/spec-v0.md#2-target-board-matrix) for variants and memory sizes.

## Library

| Import from `@0xp/panio/std` | Has                                                                                |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| `/core`                      | `Program`, `Channel`, `sleep`, `log`, `now`, `nowUs`, `clamp`, `mapRange`          |
| `/input`, `/led`             | `Button`, `RotaryEncoder`, `Led`, `NeoPixel`                                       |
| `/analog`, `/uart`           | `AnalogInput`, `Uart`                                                              |
| `/motor`, `/buzzer`          | `Servo`, `Motor`, `Buzzer`                                                         |
| `/ultrasonic`                | `Ultrasonic`                                                                       |
| `/gfx`                       | `Canvas`                                                                           |
| `/wifi`, `/ble`              | `Wifi`, `Ble`                                                                      |
| `/drivers/*`                 | `SSD1306`, `ST7789`, `BME280`, `MPU6050`, `DS3231`, `INA219`, `ADS1115`, `PCA9685` |

Use plain `T[]` for parameters, return values and reactive state. panio infers capacity for bounded growth. Set `memory.heap` to a byte count in `panio.config.ts` for arrays with no inferred bound, nested arrays or strings you build and keep at runtime.

## Limits

- Firmware uses a typed subset of TypeScript without arbitrary npm packages or dynamic JavaScript
- Wi-Fi on CYW43 and ESP32 boards. Bluetooth LE is available on those boards except `esp32` and `m5stickc-plus2`. HTTPS requires ESP32

MIT
