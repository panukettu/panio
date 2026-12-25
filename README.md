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
bun add @0xp/panio
bunx panio init pico
bunx panio doctor --install
bunx panio dev
```

## Commands

| Command              | Does                                       |
| -------------------- | ------------------------------------------ |
| `panio init [board]` | Create a project                           |
| `panio check`        | Type check and estimate SRAM               |
| `panio build`        | Compile the firmware                       |
| `panio flash`        | Build and flash                            |
| `panio monitor`      | Stream the serial log                      |
| `panio dev`          | Rebuild, flash and monitor on save         |
| `panio boards [id]`  | List boards, or show a pinout              |
| `panio doctor`       | Check toolchains; `--install` fetches them |
| `panio-sim [dir]`    | Run on a virtual board in the browser      |

## Boards

| Family       | IDs                                             |
| ------------ | ----------------------------------------------- |
| Raspberry Pi | `pico` `picow` `pico2` `pico2w`                 |
| ESP32        | `esp32-s3` `esp32-c3` `esp32-c5` `esp32-c6`     |
| Arduino      | `arduino-nano` `arduino-micro` `arduino-uno-v2` |

## Library

| Import from `@0xp/panio/std` | Has                                  |
| ---------------------------- | ------------------------------------ |
| `/core`                      | `Program`, `Channel`, `sleep`, `log` |
| `/input`, `/led`             | `Button`, `Led`, `NeoPixel`          |
| `/gfx`                       | `Canvas`                             |
| `/wifi`, `/ble`              | `Wifi`, `Ble`                        |
| `/drivers/*`                 | `SSD1306`, `ST7789`, `BME280`        |

## Limits

- A typed subset of TypeScript: npm packages and dynamic JavaScript don't run on the chip
- Wi-Fi and Bluetooth LE only on Pico W, Pico 2 W and ESP32 boards; HTTPS only on ESP32

MIT
