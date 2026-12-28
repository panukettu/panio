# panio-flasher protocol

One binary, two front ends with identical events on stdout (one JSON object per line, UTF-8, flushed per line):

- `panio-flasher --ndjson`: reads one JSON command per line from stdin until EOF, then exits 0.
- `panio-flasher <subcommand> [flags]`: runs one command. Exit code: `0` ok, `1` failed, `2` usage error.

```sh
panio-flasher detect  [--board <id>]
panio-flasher flash   --board <id> --protocol <p> --artifact <path> [--port <p>] [--baud <n>] [--flash-bytes <n>] [--no-verify]
panio-flasher monitor --port <p> [--baud <n>] [--no-reconnect]
panio-flasher reset   --protocol <p> --port <p>
panio-flasher version
```

## Commands

Fields marked `?` may be omitted. Optional `board`, `port`, `baud` and `flashBytes` fields also accept `null`. Unknown fields are rejected in every command that takes fields.

```ts
type Board =
  | "pico" | "picow" | "pico-lipo" | "maker-pi-pico-mini-w" | "feather-rp2040" | "ws-rp2040-round"
  | "pico2" | "pico2w" | "beetle-rp2350"
  | "esp32" | "m5stickc-plus2"
  | "esp32-s3" | "xiao-esp32-s3" | "esp32-s3-n16r8" | "esp32-s3-supermini"
  | "esp32-c3" | "esp32-c3-supermini" | "esp32-c3-oled"
  | "esp32-c6" | "esp32-c6-supermini" | "esp32-c5"
  | "arduino-nano" | "arduino-micro" | "arduino-uno-v2";

type Protocol = "uf2-picoboot" | "espflash" | "stk500v1" | "avr109" | "updi";

type Command =
  | { cmd: "detect"; board?: Board | null }
  | {
      cmd: "flash";
      board: Board;
      protocol: Protocol;
      artifact: string;
      port?: string | null; // default: the only detected candidate
      baud?: number | null; // default: see "Flash protocols"
      flashBytes?: number | null; // ESP flash capacity in bytes
      verify?: boolean; // default: true
    }
  | {
      cmd: "monitor";
      port: string;
      baud?: number | null; // default: 115200
      reconnect?: boolean; // default: true
    }
  | { cmd: "reset"; protocol: Protocol; port: string }
  | { cmd: "version" }
  | { cmd: "stop" };
```

## Events

```ts
type Event =
  | { type: "ports"; ports: Port[] }
  | {
      type: "progress";
      stage: "reset" | "connect" | "erase" | "write" | "verify";
      percent: number; // integer 0..100, per stage
      message: string;
    }
  | { type: "flash_complete"; bytes: number; durationMs: number; port: string }
  | { type: "serial_state"; connected: boolean; port: string }
  | { type: "serial_data"; timestampMs: number; line: string }
  | { type: "reset_complete"; port: string }
  | { type: "version"; version: string }
  | { type: "error"; code: ErrorCode; message: string }
  | { type: "done"; ok: boolean };

type Port = {
  port: string; // device path, COM name, or UF2 volume path
  kind: "serial" | "uf2_volume";
  vid: number | null;
  pid: number | null;
  manufacturer: string | null;
  product: string | null;
  serialNumber: string | null;
  boardHints: Board[]; // every board the USB id could be; empty when unknown
};
```

`boardHints` includes `esp32` and `m5stickc-plus2` only for Silicon Labs (`10c4:*`), WCH (`1a86:*`) and FTDI (`0403:*`) USB-UART bridges. Native Espressif USB-Serial/JTAG (`303a:1001`) omits both boards.

| `ErrorCode`        | Meaning                                                                        |
| ------------------ | ------------------------------------------------------------------------------ |
| `PORT_NOT_FOUND`   | Port missing, or no unique candidate when `port` is null (message lists them)  |
| `OPEN_FAILED`      | Port, volume or programmer exists but cannot be opened (busy, permissions)     |
| `SYNC_FAILED`      | Bootloader or programmer never answered                                        |
| `FLASH_FAILED`     | Bootloader rejected a step, wrong chip, or verify mismatch                     |
| `PROTOCOL_ERROR`   | Malformed command, unknown field, or a board/protocol pair that does not exist |
| `INVALID_ARTIFACT` | Artifact unreadable, wrong format, wrong chip, or too large                    |
| `IO_ERROR`         | Any other OS, serial or HID error                                              |

## Sequencing

- Commands run one at a time, in order; commands sent while one is running are queued.
- Every non-blank input line except `stop` ends with exactly one `done`. `ok: false` is always preceded by one `error`. A malformed line does not end the session.
- `stop` ends the running monitor. It has no `done` of its own, does nothing when no monitor is running, and does not interrupt a flash. Kill the process to abort one.
- stdin EOF also ends the monitor, in both front ends. Spawn with an open stdin pipe.

## Monitor

- `serial_state` is emitted on every connect and disconnect, and once with `connected: false` when the port is absent at the start.
- Lines end at `\n`; one preceding `\r` is dropped. Unfinished text is emitted at 4096 bytes and on disconnect or stop. Invalid UTF-8 becomes U+FFFD.
- With `reconnect`, the port is reopened by name every 250 ms, which also covers the gap left by a flash. Only a first open that fails with `OPEN_FAILED` ends the command.
- Without `reconnect`, a missing port is `PORT_NOT_FOUND`, and a disconnect ends the monitor with `ok: true`.
- The monitor raises DTR for Raspberry Pi and Arduino USB IDs, the Adafruit Feather RP2040 (`239a:80f1`, `239a:80f2`) and the Seeed XIAO ESP32-S3 (`2886:0056`). On other boards DTR can drive the reset circuit.

## Flash protocols

| Protocol       | Boards                                   | Artifact         | Default baud        | `reset`                     |
| -------------- | ---------------------------------------- | ---------------- | ------------------- | --------------------------- |
| `uf2-picoboot` | All RP2040 and RP2350 boards             | `.uf2`           | ignored             | 1200-baud touch to BOOTSEL  |
| `espflash`     | All ESP32, S3, C3, C6 and C5 boards      | merged `.bin`    | 460800              | RTS reset, runs firmware    |
| `stk500v1`     | `arduino-nano`                           | Intel HEX        | 115200, then 57600  | DTR reset, runs firmware    |
| `avr109`       | `arduino-micro`                          | Intel HEX        | 57600               | 1200-baud touch to Caterina |
| `updi`         | `arduino-uno-v2`                         | Intel HEX        | 115200 (jtag2updi)  | Programmer restarts target  |

- **uf2-picoboot**: `port` is a serial port (rebooted into BOOTSEL first) or a mounted UF2 volume. There is no readback: success means the board left BOOTSEL, which the bootrom does only after receiving the whole image. `verify` has no effect. `flash_complete.port` is the serial port when one was used, otherwise the volume.
- **espflash** writes a merged image (bootloader, partition table, application) at offset 0 through the ROM bootloader. The bootloader starts at `0x1000` on `esp32` and `m5stickc-plus2`, `0x2000` on ESP32-C5 and `0x0` on ESP32-S3, C3 and C6. Verify compares the flash MD5. `baud` is ignored over USB-Serial/JTAG.
- **stk500v1 / avr109**: images may use 30720 bytes on Nano and 28672 on Micro. The Micro bootloader appears as a separate port; `flash_complete.port` is the port the command was given.
- **updi**: on the on-board mEDBG port the target is programmed over the mEDBG's USB HID interface and `baud` is ignored. Any other port is treated as a jtag2updi adapter at 19200, 38400, 57600 or 115200 baud. Flashing erases the whole chip and never writes fuses.

### ESP flash capacity

`flashBytes` (`--flash-bytes` on the CLI) sets the full flash capacity sent to the ROM in `SPI_SET_PARAMS`. Supply a power of two in bytes from 1 MiB to 128 MiB inclusive. Invalid ESP capacities return `PROTOCOL_ERROR` before the flasher reads the image or opens a port. Other protocols ignore this field.

If omitted or `null`, the capacity defaults to 16 MiB for `esp32-s3-n16r8`, 8 MiB for `m5stickc-plus2`, `esp32-s3` and `xiao-esp32-s3`, and 4 MiB for `esp32`, `esp32-s3-supermini` and all ESP32-C3, C6 and C5 boards.

Without a flasher stub, ROM write addresses wrap at 16 MiB. The flasher rejects merged images larger than the configured capacity or 16 MiB, whichever is smaller, with `INVALID_ARTIFACT` before opening a port.
