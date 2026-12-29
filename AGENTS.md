# Bun

- Bun automatically loads `.env`; don't use `dotenv`.
- Use `bun install` instead of `npm` / `yarn` / `pnpm`.
- Use `bun check` (or `bun run typecheck`) instead of `tsc --noEmit`.
- Use `bun build` instead of `webpack` or `esbuild`.
- Use `bun <file>` instead of `node` / `ts-node`.
- Use `bun run <script>` and `bunx <pkg>` instead of `npm run` / `npx`.
- Prefer `Bun.file`, `Bun.write`, `Bun.spawn`, and `bun:ffi` over Node equivalents where cleaner.

# Architecture & Package Boundaries

Strict unidirectional dependency graph enforced by `oxlint.config.mts`. Never weaken `no-restricted-imports` or bypass package entries with relative paths or `@0xp/panio/<pkg>/src/...` deep imports.

| Package              | Owns                                                                          | Allowed Package Deps                                     | Forbidden                                                     |
| -------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------- |
| `packages/hal`       | Pure HAL contracts, route matching, sized primitives, fixed containers        | _(none)_                                                 | `node:*`, `bun:*`, all other packages                         |
| `packages/boards`    | Declarative board pinouts, capabilities, memory/SDK metadata                  | `hal`                                                    | `node:*`, `bun:*`, compiler/builder/flasher/core/cli/std      |
| `packages/std`       | Portable TS stdlib, device drivers, graphics, networking and web server API   | `hal`                                                    | `node:*`, `bun:*`, boards/compiler/builder/flasher/core/cli   |
| `packages/compiler`  | Static TS checks, async→C11 lowering, routing, RAM analysis, `board.d.ts` gen | `hal`, `boards`                                          | `node:child_process`, `bun:ffi`, builder/flasher/core/cli/std |
| `packages/builder`   | Toolchain/SDK cache, HAL `.a` build, GCC compile & link                       | `boards`                                                 | `bun:ffi`, compiler/flasher/core/cli/std/hal                  |
| `packages/flasher`   | TS wrapper over Rust `native/flasher` (detect, flash, serial)                 | `boards`                                                 | compiler/builder/core/cli/std/hal                             |
| `packages/core`      | Headless orchestrator, config, route and asset discovery, typed events        | `hal`, `boards`, `compiler`, `builder`, `flasher`, `web` | `bun:ffi`, cli/std/desktop/hal-sim                            |
| `packages/cli`       | Thin terminal UI only (zero business logic)                                   | `core`                                                   | `node:child_process`, `bun:ffi`, all lower packages directly  |
| `packages/hal-sim`   | Virtual Bun HAL, device models, live HTTP server and browser workbench        | `hal`, `boards`, `web`                                   | compiler/builder/flasher/core/cli/std/desktop                 |
| `packages/web`       | Bundles the pages of `src/web` with Bun, for firmware and simulator           | _(none)_                                                 | `node:child_process`, `bun:ffi`, all other packages           |
| `editors/vscode/src` | VS Code extension with native completion, hover and diagnostics (Node)        | `hal`, `boards`                                          | `bun`, `bun:*`, compiler/builder/flasher/core/cli/std/hal-sim |
| `desktop/` _(v1)_    | Electrobun 2 desktop UI                                                       | `core`, `hal-sim`                                        | `node:child_process`, `bun:ffi`, compiler/builder/flasher/cli |

- **Native layers**: `runtime/` is pure C11 (`-std=c11 -Os`, zero C++, zero Arduino Core). `native/flasher/` is Rust. **Zero Python anywhere.**
- **Public boundaries** follow the root `package.json` for `@0xp/panio`. Cross-package imports must target its `exports` (`@0xp/panio` = `packages/core`, `@0xp/panio/hal`, `@0xp/panio/std` and its listed subpaths, `@0xp/panio/hal-sim`) or its internal `imports` (`#boards`, `#builder`, `#cli`, `#compiler`, `#flasher`). Never import `@0xp/panio/<pkg>/src/...` or traverse `../../<other-pkg>/...`. The VS Code extension has its own `editors/vscode/package.json` outside the npm package and runs Panio through the CLI.

# Code Style, Rules and Tests

- CS1. funcs < 45 lines: extract logical chunks to new tiny funcs if existing funcs cant be reused
- CS2. no nested util funcs.
- CS3. no one-off literal args. create a type/interface instead.
- CS4. use `async / await`. no `.then()`. avoid `.catch()/.finally()`
- CS5. no `Promise.withResolvers`.
- CS6. no backwards-compatibility code/shims unless asked. delete on sight.
- CS7: no code comments to explain what is clearly read from code.
- CS8: no long code comments
- CS9: no microcopy. delete on sight.
- CS10: no ternaries deeper than 1 level

- CG1-good: substantial behavior with a small interface.
- CG2-good: planning data structures and types first. wrong shapes = future complexity.
- CG3-bad: defining or reshaping data for guarding against an edge case.
- CG3-good: defining / reshaping to eliminate the edge case.
- CG4-bad: dead code / configs / flags / extensions. delete on sight.
- CG5-bad: abstractions for a small demand

- CT1. test what the user observes, not the code behind the observation.
- CT2. no unit-tests if an E2E-test can provide same proofs (indirectly or directly).
- CT3. no duplicative / tautological test cases "just to be sure".
- CT4: failing test written first

# Before Handoff

1. `bun run lint` (also enforces package boundaries) — fix all issues
2. `bun run fmt`
3. drift-check `specs/architecture.md` and `specs/spec-v0.md` — fix any drifts
4. tests: targeted files only (`bun test <file>…`), never bare `bun test`

# Good Code - Bad Code, Reference 1:

```ts
// BAD: speculative abstraction
interface IBoardRepository {
  get(id: string): Promise<Board>;
}

class BoardRepository implements IBoardRepository {
  /* ... */
}

class BoardService {
  constructor(
    private repo: IBoardRepository,
    private opts: BoardServiceOptions = {},
  ) {}

  async getBoard(id: string, options?: Partial<BoardServiceOptions>) {
    /* ... */
    return repo.get(id);
  }
}

// GOOD: does what we need, easy to expand or get rid of later on.
function getBoard(id: BoardId): Board {
  return BOARDS[id];
}
```

# Good Code - Bad Code, Reference 2:

```ts
// BAD: overengineered, unrequested robustness
async function loadConfig(path = DEFAULT_PATH, retries = 3): Promise<Config> {
  for (let i = 0; i < retries; i++) {
    try {
      logger.debug(`loading config, attempt ${i + 1}`);
      return validateConfig(JSON.parse(await Bun.file(path).text()));
    } catch (err) {
      logger.warn("config load failed", err);
      if (i === retries - 1) return FALLBACK_CONFIG;
    }
  }
  return FALLBACK_CONFIG; // unreachable. no code should exist "just in case"
}

// GOOD: does what's needed or fails loudly.
async function loadConfig(path = defaults.CONFIG_PATH): Promise<Config> {
  const raw = JSON.parse(await Bun.file(path).text());
  return validateConfig(raw);
}
```
