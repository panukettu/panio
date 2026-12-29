import { afterAll, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  type BoardId,
  type PanioEvent,
  type SizeReport,
  type TemplateId,
  build,
  initProject,
  size,
} from "@0xp/panio";

import { defaultSearch, doctor } from "#builder";

import { linkBuildPackages, linkPanio } from "../link-panio.ts";

const workDir = await realpath(await mkdtemp(path.join(tmpdir(), "panio-size-")));
const search = { ...defaultSearch(), cacheDir: path.join(workDir, "cache") };
const { cacheDir, boards } = await doctor();
await linkBuildPackages(cacheDir, search.cacheDir);
afterAll(async () => rm(workDir, { recursive: true }));

const testOn = (id: BoardId) =>
  test.skipIf(!boards.some(({ board, ready }) => board === id && ready));

async function project(board: BoardId, template: TemplateId) {
  const projectRoot = await mkdtemp(path.join(workDir, "my project "));
  await linkPanio(projectRoot);
  await initProject({ projectRoot, board, template, installPackages: false });
  return { projectRoot, search };
}

const starters = {
  "arduino-nano": "ssd1306",
  pico: "blinker",
  picow: "web-server",
  "esp32-c3": "web-server",
  esp32: "web-server",
} as const;

function expectWeb(report: SizeReport, assetBytes: number | undefined) {
  const names = report.groups.map(({ name }) => name);
  expect(names).toContain("Wi-Fi");
  expect(names).not.toContain("Wifi");
  expect(names).not.toContain("BLE");
  expect(names).toContain("lwIP");
  expect(names).toContain("HttpServer");
  const web = report.groups.find(({ name }) => name === "Web files and routes");
  // The merged SDK string pool can start at the first route's strings.
  expect(web?.flashBytes).toBeLessThan(2048);
  const page = report.items.find(({ name }) => name === "src/web/index.html");
  for (const [method, line] of [
    ["GET", 5],
    ["POST", 9],
  ] as const) {
    expect(report.items.find((i) => i.name === `${method} /api/status`)).toMatchObject({
      group: "Web files and routes",
      source: { file: "src/api/status/route.ts", line, col: 1 },
    });
  }
  expect(page?.flashBytes).toBe(assetBytes);
  expect(page?.group).toBe("Web files and routes");
}

for (const board of Object.keys(starters) as (keyof typeof starters)[]) {
  testOn(board)(
    `size accounts for both build totals on ${board} and preserves identical firmware`,
    async () => {
      const options = await project(board, starters[board]);
      const built = await build(options);
      if (!built.ok) throw new Error(built.message);
      const { flashBytes, sramBytes } = built.firmware;
      const events: PanioEvent[] = [];
      const normal = Bun.file(built.firmware.artifactPath);
      const original = await normal.bytes();
      const dir = path.dirname(normal.name!);
      await Bun.write(path.join(dir, "manifest.json"), "{");
      await Bun.write(path.join(dir, "labels.json"), "{");
      if (board === "arduino-nano") {
        await rm(path.join(dir, "app.o"));
        await rm(built.firmware.halArchive);
      }
      const result = await size(options, (event) => void events.push(event));
      const measured = Bun.file(path.join(dir, "size", path.basename(normal.name!)));
      expect(Buffer.compare(original, await measured.bytes())).toBe(0);
      expect(Buffer.compare(original, await normal.bytes())).toBe(0);
      if (!result.ok) throw new Error(result.message);
      const { report } = result;
      expect(events.at(-1)).toEqual({ type: "size", board, report });
      expect(report).toMatchObject({ flashBytes, sramBytes });
      expect(built.firmware.flashLimitBytes).toBe(report.flashLimit);
      expect(report.groups.reduce((sum, group) => sum + group.flashBytes, 0)).toBe(flashBytes);
      expect(report.groups.reduce((sum, group) => sum + group.sramBytes, 0)).toBe(sramBytes);
      const names = report.groups.map(({ name }) => name);
      expect(names).toContain("Your code");
      expect(names).toContain("panio runtime and HAL");
      expect(names).toContain("C library");
      if (board !== "arduino-nano") {
        expect(names).toContain(board.startsWith("esp32") ? "ESP-IDF" : "Pico SDK");
      }
      const unknown = report.groups.find(({ name }) => name === "Unattributed");
      if (board === "esp32-c3") {
        expect(report.flashLimit).toBe(4_128_768);
        expect(unknown?.flashBytes ?? 0).toBeLessThan(3000);
        expect(report.groups.find((g) => g.name === "Radio")?.flashBytes).toBeGreaterThan(100000);
      }
      expect(unknown?.flashPct ?? 0).toBeLessThan(5);
      expect(unknown?.sramPct ?? 0).toBeLessThan(5);
      if (board === "arduino-nano") {
        const driver = report.groups.find(({ name }) => name === "SSD1306");
        expect(driver?.sramBytes).toBeGreaterThan(1153);
        expect(driver?.flashBytes).toBeGreaterThan(1000);
        expect(report.items.some((item) => item.name === "oled transmit buffer")).toBe(true);
        expect(
          report.items
            .filter((i) => i.group === "SSD1306")
            .map((i) => i.name)
            .join(" "),
        ).not.toMatch(/panio_|FONT_/u);
        expect(unknown?.flashBytes ?? 0).toBeLessThan(104);
        expect(driver?.sramPct).toBeCloseTo((100 * (driver?.sramBytes ?? 0)) / sramBytes);
      }
      if (starters[board] === "web-server") {
        expectWeb(report, built.report?.http?.assetBytes);
      }
      if (starters[board] === "blinker") {
        expect(report.items.find(({ name }) => name === "led (Led)")).toMatchObject({
          group: "Led",
          flashBytes: 4,
          sramBytes: 4,
        });
      }
    },
    120_000,
  );
}

async function addDisplay(root: string) {
  const file = path.join(root, "src/main.ts");
  const logs = Array.from({ length: 200 }, (_, index) => `log("entry ${index}");`).join("\n");
  await Bun.write(
    path.join(root, "src/readings.ts"),
    `import { log } from "@0xp/panio/std/core";
export function printReadings() {
${logs}
}
`,
  );
  const body = (await Bun.file(file).text()).replace(
    "devices: {",
    "devices: {\n    display: new SSD1306(board.i2c0, { sda: board.pins.GP4, scl: board.pins.GP5, width: 128, height: 64 }),",
  );
  await Bun.write(
    file,
    `import { SSD1306 } from "@0xp/panio/std/drivers/ssd1306";
import { printReadings } from "./readings";
${body}
program.spawn(async () => {
  const ready = await program.devices.display.init();
  if (ready.ok) await program.devices.display.flush();
  printReadings();
  printReadings();
});
`,
  );
}

testOn("picow")(
  "size follows edits and labels linked functions, buffers and files at their source",
  async () => {
    const options = await project("picow", "web-server");
    const initial = await size(options);
    if (!initial.ok) throw new Error(initial.message);
    await addDisplay(options.projectRoot);
    const asset = "src/web/public/chart.bin";
    const bytes = crypto.getRandomValues(new Uint8Array(8192));
    await Bun.write(path.join(options.projectRoot, asset), bytes);
    const updated = await size(options);
    if (!updated.ok) throw new Error(updated.message);
    const { items } = updated.report;
    expect(items.find(({ name }) => name === "printReadings")).toMatchObject({
      group: "Your code",
      source: { file: "src/readings.ts", line: 2, col: 1 },
    });
    expect(items.find(({ name }) => name === "display framebuffer")).toMatchObject({
      group: "SSD1306",
      sramBytes: 1024,
      source: { file: "src/main.ts", line: 12, col: 14 },
    });
    expect(items.find(({ name }) => name === asset)).toMatchObject({
      group: "Web files and routes",
      flashBytes: bytes.length,
      source: { file: asset, line: 1, col: 1 },
    });
  },
  120_000,
);

testOn("pico")(
  "size includes the transfer helper shared by I2C writes in the driver",
  async () => {
    const options = await project("pico", "empty");
    await Bun.write(
      path.join(options.projectRoot, "src/main.ts"),
      `import { board } from "@0xp/panio/board";
import { Program, I2cDevice } from "@0xp/panio/std";
import type { u8 } from "@0xp/panio/hal";
const program = new Program(board, {
  devices: {
    eeprom: new I2cDevice(board.i2c0, { sda: board.pins.GP4, scl: board.pins.GP5, address: 0x50 }),
  },
});
const { eeprom } = program.devices;
const address: readonly u8[] = [0xAB, 0xCD];
program.spawn(async () => {
  const reply: u8[] = [0, 0];
  await eeprom.write(address);
  await eeprom.write(reply);
});`,
    );
    const result = await size(options);
    if (!result.ok) throw new Error(result.message);
    const driver = result.report.groups.find(({ name }) => name === "I2cDevice");
    expect(driver?.flashBytes).toBeGreaterThan(200);
  },
  60_000,
);

testOn("pico")(
  "size counts what sets a constant output as the driver of its device",
  async () => {
    const options = await project("pico", "empty");
    await Bun.write(
      path.join(options.projectRoot, "src/main.ts"),
      `import { board } from "@0xp/panio/board";
import { Led, Motor, Program, Servo } from "@0xp/panio/std";
const { GP2, GP4, GP6, GP7 } = board.pins;
const program = new Program(board, {
  devices: { led: new Led(GP2), servo: new Servo(GP4), motor: new Motor({ in1: GP6, in2: GP7 }) },
});
const { led, servo, motor } = program.devices;
program.spawn(async () => {
  led.setBrightness(0.1);
  servo.write(10);
  motor.drive(0.5);
  led.setBrightness(0.2);
  servo.write(50);
  motor.drive(-0.5);
  led.setBrightness(0.3);
  servo.write(90);
  motor.drive(1);
});`,
    );
    const result = await size(options);
    if (!result.ok) throw new Error(result.message);
    const { groups } = result.report;
    const bytes = ["Led", "Servo", "Motor"].map(
      (kind) => groups.find(({ name }) => name === kind)?.flashBytes ?? 0,
    );
    // The objects of the devices take 4 to 12 B.
    expect(Math.min(...bytes)).toBeGreaterThan(20);
  },
  60_000,
);

for (const board of ["arduino-nano", "pico", "esp32"] as const) {
  testOn(board)(
    `size attributes merged or PROGMEM text and coalesces specializations on ${board}`,
    async () => {
      const options = await project(board, "empty");
      const text = Array.from(
        { length: 60 },
        (_, i) => `log("Long menu item number ${i} in a separate module");`,
      ).join("\n");
      await Bun.write(
        path.join(options.projectRoot, "src/help.ts"),
        `import { log } from "@0xp/panio/std";
export function help(){${text}}
`,
      );
      await Bun.write(
        path.join(options.projectRoot, "src/main.ts"),
        `import { board } from "@0xp/panio/board";
import { Program, log, ms } from "@0xp/panio/std";
import type { u8, i16 } from "@0xp/panio/hal";
import { help } from "./help";
const program = new Program(board, {state:{n:0}});
const bytes:u8[]=[1,2,3]; const words:i16[]=[-100,200,300];
function total(xs: readonly number[]): number {let s=0; for(const x of xs)s+=x; log(\`sum \${s}\`); return s;}
program.every(ms(500),()=>{help();const a=total(words);const b=total(bytes);program.state.n+=a+b;});
program.every(ms(600),()=>{help();const a=total(bytes);const b=total(words);program.state.n+=a+b;});`,
      );
      const r = await size(options);
      if (!r.ok) throw new Error(r.message);
      const help = r.report.items.find((i) => i.name === "help");
      expect(help?.source).toEqual({ file: "src/help.ts", line: 2, col: 1 });
      expect(help?.flashBytes).toBeGreaterThan(2600);
      expect(r.report.items.filter((i) => i.name === "total")).toHaveLength(1);
    },
    60000,
  );
}

for (const board of ["picow", "esp32-c3"] as const) {
  testOn(board)(
    `size distinguishes BLE from shared radio libraries on ${board}`,
    async () => {
      const options = await project(board, "empty");
      await Bun.write(
        path.join(options.projectRoot, "src/main.ts"),
        `import { board } from "@0xp/panio/board";
import { Ble } from "@0xp/panio/std/ble";
import { Program } from "@0xp/panio/std/core";
const p = new Program(board, { devices: { ble: new Ble(board.ble, {name:"panio",service:"181a",characteristics:{ status:{uuid:"ff02",type:"u32",notify:true} }}) } });
p.spawn(async()=>{ await p.devices.ble.startAdvertising(); });`,
      );
      const r = await size(options);
      if (!r.ok) throw new Error(r.message);
      const names = r.report.groups.map((g) => g.name);
      expect(names).toContain("BLE");
      expect(names).toContain("Radio");
      expect(names).not.toContain("Ble");
      expect(names).not.toContain("Wi-Fi");
    },
    120000,
  );
}

testOn("picow")(
  "size groups generated JSON with the route type",
  async () => {
    const options = await project("picow", "api");
    const file = "src/api/hello/route.ts";
    const fields = Array.from({ length: 14 }, (_, i) => `field${i}:number`).join(";");
    await Bun.write(
      path.join(options.projectRoot, file),
      `import { Response, type Request } from "@0xp/panio/std/http";
interface BigPayload { ${fields} }
export function POST(req: Request) {
  const b = req.json<BigPayload>();
  if(!b.ok)return Response.json({error:"bad"});
  if(b.value.field0>10)return Response.json(b.value,{status:201});
  const c=req.json<BigPayload>(); if(!c.ok)return Response.json({error:"bad"});
  return Response.json(c.value);
}`,
    );
    const r = await size(options);
    if (!r.ok) throw new Error(r.message);
    const json = r.report.items.find((i) => i.name === "JSON BigPayload");
    expect(json).toMatchObject({
      group: "Web files and routes",
      source: { file, line: 2, col: 1 },
    });
    expect(json?.flashBytes).toBeGreaterThan(950);
  },
  120000,
);

testOn("pico")(
  "size shares the canvas and font between different displays",
  async () => {
    const options = await project("pico", "empty");
    await Bun.write(
      path.join(options.projectRoot, "src/main.ts"),
      `
import {board} from "@0xp/panio/board";
import {Program, SSD1306, ST7789} from "@0xp/panio/std";
const p=new Program(board,{devices:{
front:new SSD1306(board.i2c0,{sda:board.pins.GP4,scl:board.pins.GP5,width:128,height:32}),
back:new ST7789(board.spi0,{sck:board.pins.GP18,mosi:board.pins.GP19,cs:board.pins.GP17,dc:board.pins.GP21,rst:board.pins.GP22,width:8,height:4}),
}});
p.spawn(async()=>{
 const {front,back}=p.devices;
 await front.init();await back.init();
 front.canvas.text(0,0,"hello");back.canvas.text(0,0,"hello");
 await front.flush();await back.flush();
});
`,
    );
    const r = await size(options);
    if (!r.ok) throw new Error(r.message);
    for (const panel of ["SSD1306", "ST7789"]) {
      const driver = r.report.groups.find((g) => g.name === panel);
      expect(driver?.flashBytes).toBeGreaterThan(350);
      expect(driver?.flashBytes).toBeLessThan(800);
    }
  },
  60000,
);

testOn("arduino-nano")(
  "size separates conditions and events sharing a dispatcher",
  async () => {
    const options = await project("arduino-nano", "empty");
    await Bun.write(
      path.join(options.projectRoot, "src/main.ts"),
      `import {board} from "@0xp/panio/board";
import {Button,Program,log} from "@0xp/panio/std";
const p=new Program(board,{devices:{key:new Button(board.pins.D2,{pull:"up"})},state:{n:0}});
p.on(p.devices.key.press,()=>{log("the first subscriber sees a press");p.state.n+=1;});
p.on(p.devices.key.press,()=>{log("the second subscriber sees a press");p.state.n+=2;});
p.when(()=>p.state.n>3,()=>{log("the first condition is true");});
p.when(()=>p.state.n>7,()=>{log("the second condition is true");});`,
    );
    const r = await size(options);
    if (!r.ok) throw new Error(r.message);
    const lines = r.report.items
      .filter((i) => i.name.endsWith(" handler"))
      .map((i) => i.source?.line);
    expect(lines.toSorted()).toEqual([4, 5, 6, 7]);
  },
  60000,
);

testOn("arduino-nano")(
  "size separates inlined sensor and text helpers and ranks scarce SRAM",
  async () => {
    const options = await project("arduino-nano", "empty");
    await Bun.write(
      path.join(options.projectRoot, "panio.config.ts"),
      'export default {board:"arduino-nano",memory:{heap:128}};',
    );
    await Bun.write(
      path.join(options.projectRoot, "src/main.ts"),
      `import { board } from "@0xp/panio/board";
import { Program, log, BME280, SSD1306 } from "@0xp/panio/std";
const p = new Program(board, {
  state: { title: "idle" as string },
  devices: {
    oled: new SSD1306(board.i2c0,{sda:board.pins.A4,scl:board.pins.A5,width:128,height:32}),
    env: new BME280(board.i2c0,{sda:board.pins.A4,scl:board.pins.A5}),
  }
});
p.spawn(async()=>{
 const {env,oled}=p.devices;
 await env.init();await oled.init();
 const reading=await env.read();
 if(reading.ok){
   p.state.title=\`temperature \${reading.value.temperatureC}\`;
   oled.canvas.text(0,0,p.state.title);
   log(p.state.title);await oled.flush();
 }
});`,
    );
    const r = await size(options);
    if (!r.ok) throw new Error(r.message);
    const { items, groups } = r.report;
    expect(groups.find((g) => g.name === "BME280")?.flashBytes).toBeGreaterThan(2500);
    const handlers = items.filter((i) => i.name === "spawn handler");
    expect(handlers).toHaveLength(1);
    expect(handlers[0]?.flashBytes).toBeLessThan(1100);
    expect(items.slice(0, 5).map((i) => i.sramBytes)).toEqual(expect.arrayContaining([129, 128]));
    expect(items.find((i) => i.name === "string literal")?.source?.line).toBe(15);
  },
  60000,
);

for (const board of ["arduino-nano", "pico", "esp32-c3"] as const) {
  testOn(board)(
    `size counts persistent state without attributing storage to a radio on ${board}`,
    async () => {
      const options = await project(board, "empty");
      await Bun.write(
        path.join(options.projectRoot, "src/main.ts"),
        `import { board } from "@0xp/panio/board";
import { Program, ms } from "@0xp/panio/std";
const p = new Program(board, {
  state: { count: 0 },
  persist: ["count"]
});
p.every(ms(1000),()=>{p.state.count+=1;});`,
      );
      const built = await build(options);
      if (!built.ok) throw new Error(built.message);
      const measured = await size(options);
      if (!measured.ok) throw new Error(measured.message);
      const { groups, items, flashLimit } = measured.report;
      expect(built.firmware.flashLimitBytes).toBe(flashLimit);
      if (board === "esp32-c3") {
        expect(flashLimit).toBe(4_096_000);
      }
      expect(groups.map((g) => g.name)).not.toContain("Radio");
      if (board === "arduino-nano") {
        expect(groups.map((g) => g.name)).not.toContain("ESP-IDF");
      }
      expect(groups.find((g) => g.name === "Persistent state")?.flashBytes).toBeGreaterThan(
        board === "esp32-c3" ? 10000 : 500,
      );
      const record = items.find((i) => i.name === "program.persist");
      expect(record).toMatchObject({
        group: "Persistent state",
        source: { file: "src/main.ts", line: 5 },
      });
      expect(record?.sramBytes).toBeGreaterThan(0);
      expect(record?.flashBytes).toBeGreaterThan(0);
    },
    120000,
  );
}
