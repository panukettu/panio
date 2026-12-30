# panio for VS Code

Pin-aware TypeScript completions, instant diagnostics, build, flash, serial monitor, and virtual board simulator for [panio](https://github.com/panukettu/panio) firmware projects.

## Features

- Pin completion ranked by bus signal (`i2c`, `spi`, `uart`, `pwm`, `adc`)
- Board, bus, pin, and sized-primitive hover documentation
- Live diagnostics for unsupported firmware syntax while typing
- Code for the browser in `src/web` (or the `web` folder of the config) is left to TypeScript
- Check-on-save with SRAM usage in the status bar, also for pages and styles
- Board and port pickers, tasks, build, flash, monitor, dev, and simulator commands

## Requirements

Install `@0xp/panio` in your project (or on `PATH`):

```sh
bunx @0xp/panio@latest init my-app
```

Live pin completions, hover, and syntax diagnostics require either the TypeScript 7 (`TypeScriptTeam.native-preview` / `tsrs`) extension or `@0xp/panio` / `tsrs` installed in the workspace (not `PATH`-only).
