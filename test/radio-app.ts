/** Uses both radios. Runs on every wireless board and in the simulator. */
export const RADIO_APP = `import { board } from "@0xp/panio/board";
import { asU32 } from "@0xp/panio/hal";
import { Ble } from "@0xp/panio/std/ble";
import { Program, log, ms, sleep } from "@0xp/panio/std/core";
import { Led } from "@0xp/panio/std/led";
import { Wifi } from "@0xp/panio/std/wifi";

const program = new Program(board, {
  devices: {
    led: new Led(board.pins.LED),
    wifi: new Wifi(board.wifi),
    ble: new Ble(board.ble, {
      name: "panio",
      service: "181a",
      characteristics: {
        on: { uuid: "ff01", type: "bool", write: true },
        status: { uuid: "ff02", type: "u32", notify: true },
      },
    }),
  },
});
const { led, wifi, ble } = program.devices;

program.on(wifi.disconnected, () => log("offline"));
program.on(ble.chars.on.write, (on) => {
  if (on) led.on();
  else led.off();
});

program.spawn(async () => {
  const started = await ble.startAdvertising();
  log(started.ok ? "advertising" : started.error);
  const joined = await wifi.connect("home", "secret");
  while (joined.ok) {
    const response = await wifi.httpGet("http://api.local/status");
    if (response.ok) {
      log(response.value.body);
      ble.chars.status.set(asU32(response.value.status));
    }
    await sleep(ms(100));
  }
});
`;
