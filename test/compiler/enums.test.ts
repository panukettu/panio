import { describe, expect, test } from "bun:test";

import { compile, execute } from "./c11.ts";

const PRELUDE = `import { board } from "@0xp/panio/board";
import type { i32, u8 } from "@0xp/panio/hal";
import { Program, deepSleep, log } from "@0xp/panio/std";
`;

function runApp(source: string, files?: Readonly<Record<string, string>>): Promise<string> {
  return execute({
    board: "pico",
    source: `${PRELUDE}${source}`,
    harness: "test/compiler/arrays.c",
    ...(files !== undefined && { files }),
  });
}

describe("compile-time enums", () => {
  test("evaluates numeric enums: auto-increment, explicit, negative, bitmasks, references, const enum, bracket keys, and local enums", async () => {
    const out = await runApp(`
      const BASE = 10;
      const Read = 999;

      enum Dir {
        Up,
        Right,
        Down,
        Left,
      }

      enum Status {
        Ok = 200,
        Created,
        NotFound = 404,
        Timeout,
      }

      enum Err {
        Fail = -1,
        None,
        Ok,
      }

      enum Flags {
        None = 0,
        Read = 1 << 0,
        Write = 1 << 1,
        Exec = 1 << 2,
        RW = Flags.Read | Flags.Write,
        All = Read | Write | Exec,
      }

      enum Derived {
        First = BASE,
        Second,
        FromOther = Status.Ok + 1,
        "dash-key" = 42,
      }

      const enum Bits {
        Lo = 1 << 0,
        Hi = 1 << 3,
        Both = Lo | Hi,
      }

      type DirObj = typeof Dir;
      type DirKey = keyof typeof Dir;
      type UpOnly = typeof Dir.Up;

      const ab = 50;
      enum Quoted {
        "ab" = 3,
        c = ab + 1,
        "NaN" = 7,
        d = NaN,
      }

      const program = new Program(board, { state: {}, devices: {} });
      let shadowed = 50;

      function localCheck(step: i32): i32 {
        enum Local {
          shadowed = 3,
          Next = shadowed + 4,
          After,
        }
        return step + Local.shadowed + Local.Next + Local.After;
      }

      program.spawn(async () => {
        const key = "dash-key";
        const upKey: DirKey = "Up";
        const d: Dir = Dir.Down;
        let f: Flags = Flags.RW;
        f = Flags.All;
        const sum: i32 =
          Dir.Up + Dir["Right"] + d + Dir.Left +
          Status.Ok + Status.Created + Status.NotFound + Status.Timeout +
          Err.Fail + Err.None + Err.Ok;
        const mask: i32 = Flags.None + Flags.Read + Flags.Write + Flags.Exec + Flags.RW + f;
        const der: i32 = Derived.First + Derived.Second + Derived.FromOther + Derived[key];
        const bits: i32 = Bits.Lo + Bits.Hi + Bits.Both;
        const loc: i32 = localCheck(50);
        const q: i32 = Quoted.c + Quoted.d;
        log(\`sum=\${sum} mask=\${mask} der=\${der} bits=\${bits} loc=\${loc} q=\${q} key=\${upKey}\`);
      });
    `);
    // Dir: 0+1+2+3=6; Status: 200+201+404+405=1210; Err: -1+0+1=0 => sum=1216
    // Flags: 0+1+2+4+3+7=17
    // Derived: 10+11+201+42=264
    // Bits: 1+8+9=18
    // localCheck(50): 50+3+7+8=68
    // Quoted: c=4, d=7 => q=11
    expect(out).toBe("sum=1216 mask=17 der=264 bits=18 loc=68 q=11 key=Up");
  });

  test("supports string enums in variables, switch, comparisons, templates, program.state, and persist", async () => {
    const out = await runApp(`
      enum Mode {
        Idle = "idle",
        Run = "run",
        Stop = "stop",
      }

      const enum Topic {
        Temp = "temp",
        Humid = "humid",
      }

      enum DerivedStr {
        Prefix = "sys",
        Full = Prefix + ":ok",
      }

      const program = new Program(board, {
        state: { mode: Mode.Idle },
        devices: {},
      });

      function label(m: Mode): string {
        switch (m) {
          case Mode.Idle:
            return "I";
          case Mode.Run:
            return "R";
          case Mode.Stop:
            return "S";
        }
      }

      function isNotStop(m: Mode): boolean {
        return m !== Mode.Stop;
      }

      program.spawn(async () => {
        let m: Mode = program.state.mode;
        const first = label(m);
        const eq1 = m === Mode.Idle;
        program.state.mode = Mode.Run;
        m = program.state.mode;
        const eq2 = isNotStop(m);
        const t: Topic = Topic.Temp;
        log(\`\${first}:\${label(m)}:\${m}:\${eq1}:\${eq2}:\${t}:\${Topic["Humid"]}:\${DerivedStr.Full}\`);
      });
    `);
    expect(out).toBe("I:R:run:true:true:temp:humid:sys:ok");

    const persistBase = `${PRELUDE}
      enum Mode {
        Idle = "idle",
        Run = "run",
        Stop = "stop",
      }
      enum Level {
        Low = 1,
        Mid = 2,
        High = 3,
      }
      const p = new Program(board, {
        state: { mode: Mode.Idle, level: Level.Low },
        persist: ["mode", "level"],
      });
    `;
    const image = await execute({
      board: "arduino-nano",
      harness: "test/compiler/persist-update.c",
      source: `${persistBase}
        p.state.mode = Mode.Stop;
        p.state.level = Level.High;
        deepSleep();
      `,
    });
    const restored = await execute({
      board: "arduino-nano",
      harness: "test/compiler/persist-update.c",
      defines: { IMAGE: `"${image}"` },
      source: `${persistBase}
        log(\`\${p.state.mode}:\${p.state.level}\`);
      `,
    });
    expect(restored).toBe("stop:3");
  });

  test("supports exported, imported, and re-exported enums across modules", async () => {
    const out = await runApp(
      `
      import { Mode, Flags, Code } from "./reexport.ts";

      const program = new Program(board, { state: { mode: Mode.Run }, devices: {} });
      program.spawn(async () => {
        const flags: Flags = Flags.All;
        const code: Code = Code.Retry;
        log(\`\${program.state.mode}:\${flags}:\${code}\`);
      });
      `,
      {
        "modes.ts": `
          export enum Mode {
            Idle = "idle",
            Run = "run",
          }
          export const enum Flags {
            A = 1 << 0,
            B = 1 << 2,
            All = A | B,
          }
        `,
        "codes.ts": `
          export enum Code {
            Ok = 0,
            Retry = 7,
          }
        `,
        "reexport.ts": `
          export { Mode, Flags } from "./modes.ts";
          export * from "./codes.ts";
        `,
      },
    );
    expect(out).toBe("run:5:7");
  });

  test("supports enums as function parameters, struct fields, array elements, and tagged-union discriminants", async () => {
    const out = await runApp(`
      enum Kind {
        Click = 1,
        Key = 2,
      }

      enum Mode {
        Idle = "idle",
        Run = "run",
      }

      interface Entry {
        kind: Kind;
        mode: Mode;
      }

      type NumEvent =
        | { kind: Kind.Click; x: i32 }
        | { kind: Kind.Key; code: u8 };

      type StrEvent =
        | { mode: Mode.Idle; ticks: i32 }
        | { mode: Mode.Run; speed: i32 };

      function formatNum(ev: NumEvent): number {
        switch (ev.kind) {
          case Kind.Click:
            return ev.x * 10;
          case Kind.Key:
            return ev.code;
        }
      }

      function formatStr(ev: StrEvent): i32 {
        if (ev.mode === Mode.Idle) {
          return ev.ticks;
        }
        return ev.speed + 100;
      }

      function nextMode(m: Mode): Mode {
        return m === Mode.Idle ? Mode.Run : Mode.Idle;
      }

      const program = new Program(board, { state: {}, devices: {} });

      program.spawn(async () => {
        const entry: Entry = { kind: Kind.Click, mode: nextMode(Mode.Idle) };
        const kinds: Kind[] = [Kind.Click, Kind.Key];
        const modes: Mode[] = [Mode.Idle, Mode.Run];
        let kSum: i32 = 0;
        for (const k of kinds) {
          kSum += k;
        }
        const hasRun = modes.includes(Mode.Run);
        const e1: NumEvent = { kind: Kind.Click, x: 4 };
        const e2: NumEvent = { kind: Kind.Key, code: 65 };
        const s1: StrEvent = { mode: Mode.Idle, ticks: 7 };
        const s2: StrEvent = { mode: Mode.Run, speed: 23 };
        log(
          \`\${entry.kind}:\${entry.mode}:\${kSum}:\${hasRun}:\${formatNum(e1)}:\${formatNum(e2)}:\${formatStr(s1)}:\${formatStr(s2)}\`,
        );
      });
    `);
    expect(out).toBe("1:run:3:true:40:65:7:123");
  });

  test("reports clear diagnostics for unsupported enum features", async () => {
    const cases: readonly {
      readonly name: string;
      readonly code: string;
      readonly source: string;
    }[] = [
      {
        name: "non-constant runtime initializer",
        code: "NOT_CONSTANT",
        source: `
          function getVal(): i32 { return 5; }
          enum Bad { X = getVal() }
          const program = new Program(board, { state: {}, devices: {} });
          program.spawn(async () => { log(\`\${Bad.X}\`); });
        `,
      },
      {
        name: "reverse mapping with constant index",
        code: "UNSUPPORTED",
        source: `
          enum Dir { Up, Down }
          const program = new Program(board, { state: {}, devices: {} });
          program.spawn(async () => { log(\`\${Dir[0]}\`); });
        `,
      },
      {
        name: "reverse mapping with runtime variable",
        code: "UNSUPPORTED",
        source: `
          enum Dir { Up, Down }
          const program = new Program(board, { state: { d: Dir.Up }, devices: {} });
          program.spawn(async () => {
            const name = Dir[program.state.d];
            log(name);
          });
        `,
      },
      {
        name: "enum object assigned to const",
        code: "UNSUPPORTED",
        source: `
          enum Dir { Up, Down }
          const program = new Program(board, { state: {}, devices: {} });
          program.spawn(async () => {
            const d = Dir;
            log(\`\${d.Up}\`);
          });
        `,
      },
      {
        name: "enum object passed as runtime value",
        code: "UNSUPPORTED",
        source: `
          enum Dir { Up, Down }
          function use(obj: typeof Dir): i32 { return obj.Up; }
          const program = new Program(board, { state: {}, devices: {} });
          program.spawn(async () => { log(\`\${use(Dir)}\`); });
        `,
      },
      {
        name: "heterogeneous enum as variable type",
        code: "UNSUPPORTED",
        source: `
          enum Het { A = 1, B = "b" }
          const program = new Program(board, { state: {}, devices: {} });
          program.spawn(async () => {
            let h: Het = Het.A;
            log(\`\${h}\`);
          });
        `,
      },
      {
        name: "merged enum declarations",
        code: "UNSUPPORTED",
        source: `
          enum Dup { A = 0 }
          enum Dup { B = 1 }
          const program = new Program(board, { state: {}, devices: {} });
          program.spawn(async () => { log(\`\${Dup.A}\`); });
        `,
      },
      {
        name: "declare enum",
        code: "UNSUPPORTED",
        source: `
          declare enum Ext { A = 1 }
          const program = new Program(board, { state: {}, devices: {} });
          program.spawn(async () => { log(\`\${Ext.A}\`); });
        `,
      },
    ];

    for (const { name, code, source } of cases) {
      const result = await compile({ board: "pico", source: `${PRELUDE}${source}` });
      expect(
        result.diagnostics.some((d) => d.code === code),
        `${name}: expected ${code}, got ${JSON.stringify(result.diagnostics)}`,
      ).toBe(true);
    }
  });
});
