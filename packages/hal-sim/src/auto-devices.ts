import { i2cDeviceId } from "./buses.ts";
import { VirtualBME280 } from "./devices/bme280.ts";
import { VirtualSSD1306 } from "./devices/ssd1306.ts";
import { VirtualST7789 } from "./devices/st7789.ts";
import type {
  EnvironmentReading,
  UnmatchedHooks,
  UnmatchedI2c,
  UnmatchedSpi,
  VirtualI2cDevice,
  VirtualSpiDevice,
} from "./types.ts";

const SSD1306_ADDRESSES: ReadonlySet<number> = new Set([0x3c, 0x3d]);
const SSD1306_COMMANDS = 0x00;
const SSD1306_DATA = 0x40;
const SSD1306_MULTIPLEX = 0xa8;
const SSD1306_HEIGHTS: ReadonlySet<number> = new Set([32, 48, 64]);
const SSD1306_DEFAULT_HEIGHT = 64;

const BME280_ADDRESSES: ReadonlySet<number> = new Set([0x76, 0x77]);
const BME280_CHIP_ID = 0xd0;

const ST7789_RESET = 0x01;
const ST7789_COLUMNS = 0x2a;

function panelHeight(data: Uint8Array): number {
  const multiplex = data[0] === SSD1306_COMMANDS ? data.indexOf(SSD1306_MULTIPLEX, 1) : -1;
  const height = multiplex === -1 ? 0 : (data[multiplex + 1] ?? 0) + 1;
  return SSD1306_HEIGHTS.has(height) ? height : SSD1306_DEFAULT_HEIGHT;
}

function detectSt7789(request: UnmatchedSpi): VirtualSpiDevice | undefined {
  const { data, lastLowOutputPinId: dcPinId } = request;
  const [command] = data;
  const isFirst = data.length === 1 && (command === ST7789_RESET || command === ST7789_COLUMNS);
  return isFirst && dcPinId !== undefined ? new VirtualST7789({ dcPinId }) : undefined;
}

/** Recognizes the supported displays and sensors by the first bytes a driver sends them. */
export class AutoDevices implements UnmatchedHooks {
  readonly onUnmatchedSpi = detectSt7789;
  readonly #sensors = new Map<string, VirtualBME280>();

  readonly onUnmatchedI2c = (request: UnmatchedI2c): VirtualI2cDevice | undefined => {
    const { busId, address, data } = request;
    const [first] = data;
    if (SSD1306_ADDRESSES.has(address) && (first === SSD1306_COMMANDS || first === SSD1306_DATA)) {
      return new VirtualSSD1306({ address, height: panelHeight(data) });
    }
    if (BME280_ADDRESSES.has(address) && data.length === 1 && first === BME280_CHIP_ID) {
      const sensor = new VirtualBME280({ address });
      this.#sensors.set(i2cDeviceId(busId, address), sensor);
      return sensor;
    }
    return undefined;
  };

  /** Without `deviceId` the sensor that was attached first. Values left out stay as they are. */
  setBme280(deviceId: string | undefined, change: Partial<EnvironmentReading>): void {
    const [first] = this.#sensors.values();
    const sensor = deviceId === undefined ? first : this.#sensors.get(deviceId);
    if (sensor === undefined) {
      throw new RangeError(
        `no BME280 is attached${deviceId === undefined ? "" : ` as ${deviceId}`}`,
      );
    }
    sensor.setReading({ ...sensor.reading(), ...change });
  }
}
