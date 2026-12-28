import { i2cDeviceId } from "./buses.ts";
import { VirtualADS1115 } from "./devices/ads1115.ts";
import { VirtualAP33772S } from "./devices/ap33772s.ts";
import { VirtualAS5600 } from "./devices/as5600.ts";
import { VirtualBM8563 } from "./devices/bm8563.ts";
import { VirtualBME280 } from "./devices/bme280.ts";
import { VirtualDS3231 } from "./devices/ds3231.ts";
import { VirtualFT6336U } from "./devices/ft6336u.ts";
import { VirtualFUSB302 } from "./devices/fusb302.ts";
import { VirtualGC9A01 } from "./devices/gc9a01.ts";
import { VirtualADXL345, VirtualITG3205, VirtualQMC5883L } from "./devices/gy85.ts";
import { VirtualINA219 } from "./devices/ina219.ts";
import { VirtualINA226 } from "./devices/ina226.ts";
import { VirtualINA3221 } from "./devices/ina3221.ts";
import { VirtualMLX90393 } from "./devices/mlx90393.ts";
import { VirtualMMC5603 } from "./devices/mmc5603.ts";
import { VirtualMPU6050 } from "./devices/mpu6050.ts";
import { VirtualMT6701 } from "./devices/mt6701.ts";
import { VirtualPCA9685 } from "./devices/pca9685.ts";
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

/** A transfer that a driver starts with. */
interface Opening {
  readonly starts: readonly number[];
  readonly length: number;
}

interface ChipSignature {
  readonly addresses: readonly number[];
  readonly openings: readonly Opening[];
  readonly create: (address: number) => VirtualI2cDevice;
}

/** No other supported chip at these addresses has the same openings. */
const CHIPS: readonly ChipSignature[] = [
  {
    addresses: [0x0c, 0x0d, 0x0e, 0x0f],
    openings: [
      { starts: [0x80], length: 1 }, // exit
      { starts: [0xf0], length: 1 }, // reset
    ],
    create: (address) => new VirtualMLX90393({ address }),
  },
  {
    addresses: [0x0d],
    openings: [
      { starts: [0x0b], length: 2 }, // set/reset period
      { starts: [0x09], length: 2 }, // control
    ],
    create: () => new VirtualQMC5883L(),
  },
  {
    addresses: [0x1d, 0x53],
    openings: [
      { starts: [0x00], length: 1 }, // DEVID
      { starts: [0x2d], length: 2 }, // POWER_CTL
      { starts: [0x31], length: 2 }, // DATA_FORMAT
      { starts: [0x32], length: 1 }, // DATAX0
    ],
    create: (address) => new VirtualADXL345({ address }),
  },
  {
    addresses: [0x22, 0x25],
    openings: [
      { starts: [0x01], length: 1 }, // device ID
      { starts: [0x02, 0x07], length: 2 }, // SWITCHES0, which measures CC1
    ],
    create: (address) => new VirtualFUSB302({ address }),
  },
  {
    addresses: [0x30],
    openings: [{ starts: [0x39], length: 1 }], // product ID
    create: (address) => new VirtualMMC5603({ address }),
  },
  {
    addresses: [0x38],
    openings: [
      { starts: [0xa3], length: 1 }, // chip ID
      { starts: [0xa8], length: 1 }, // vendor ID
    ],
    create: () => new VirtualFT6336U(),
  },
  {
    addresses: [0x51],
    openings: [
      { starts: [0x00, 0x00, 0x00], length: 3 }, // both control registers
      { starts: [0x02], length: 1 }, // reads the time
      { starts: [0x02], length: 8 }, // sets the time
    ],
    create: (address) => new VirtualBM8563({ address }),
  },
  {
    addresses: [0x52, 0x53],
    openings: [
      { starts: [0x01], length: 1 }, // STATUS
      { starts: [0x20], length: 1 }, // SRCPDO
      { starts: [0x31], length: 3 }, // PD_REQMSG
    ],
    create: (address) => new VirtualAP33772S({ address }),
  },
  {
    // At 0x68 this could also be a write to the RAM of a DS1307
    addresses: [0x69],
    openings: [{ starts: [0x3e, 0x01], length: 2 }], // clock source
    create: (address) => new VirtualITG3205({ address }),
  },
];

const SSD1306_ADDRESSES: ReadonlySet<number> = new Set([0x3c, 0x3d]);
const SSD1306_COMMANDS = 0x00;
const SSD1306_DATA = 0x40;
const SSD1306_MULTIPLEX = 0xa8;
const SSD1306_HEIGHTS: ReadonlySet<number> = new Set([32, 40, 48, 64]);
const SSD1306_DEFAULT_HEIGHT = 64;
/** Only the 72x40 glass takes its reference current from the controller. */
const SSD1306_IREF = 0xad;
const SSD1306_INTERNAL_IREF = 0x30;

const BME280_ADDRESSES: ReadonlySet<number> = new Set([0x76, 0x77]);
const BME280_CHIP_ID = 0xd0;
const ADS1115_ADDRESSES: ReadonlySet<number> = new Set([0x48, 0x49, 0x4a, 0x4b]);
const INA3221_ADDRESSES: ReadonlySet<number> = new Set([0x40, 0x41, 0x42, 0x43]);
const PCA9685_SLEEP_OR_AI = 0x30;
const PCA9685_PRE_SCALE = 0xfe;

/** The top bits of the config register: reset, then three that tell the power monitors apart. */
const POWER_MONITOR_BITS = 0xf0_00;
/** Fixed bits of the INA226. */
const INA226_BITS = 0x40_00;
/** All three channels of the INA3221 enabled. */
const INA3221_BITS = 0x70_00;
const INA219_UNUSED_BIT = 0x40_00;

const MT6701_ADDRESS = 0x06;
const MT6701_ANGLE = 0x03;
const AS5600_ADDRESS = 0x36;
/** STATUS, RAW ANGLE and ANGLE. */
const AS5600_READOUTS: ReadonlySet<number> = new Set([0x0b, 0x0c, 0x0e]);

const ST7789_RESET = 0x01;
const ST7789_COLUMNS = 0x2a;
/** The vendor's init sequence starts with it. */
const GC9A01_UNLOCK = 0xef;

function opensWith(data: Uint8Array, { starts, length }: Opening): boolean {
  return data.length === length && starts.every((byte, index) => data[index] === byte);
}

function detectChip({ address, data }: UnmatchedI2c): VirtualI2cDevice | undefined {
  const chip = CHIPS.find(
    ({ addresses, openings }) =>
      addresses.includes(address) && openings.some((opening) => opensWith(data, opening)),
  );
  return chip?.create(address);
}

function panelHeight(data: Uint8Array): number {
  const multiplex = data[0] === SSD1306_COMMANDS ? data.indexOf(SSD1306_MULTIPLEX, 1) : -1;
  const height = multiplex === -1 ? 0 : (data[multiplex + 1] ?? 0) + 1;
  return SSD1306_HEIGHTS.has(height) ? height : SSD1306_DEFAULT_HEIGHT;
}

function hasInternalIref(data: Uint8Array): boolean {
  return data.some(
    (byte, index) => byte === SSD1306_IREF && data[index + 1] === SSD1306_INTERNAL_IREF,
  );
}

function detectOled({ address, data }: UnmatchedI2c): VirtualI2cDevice | undefined {
  const [control] = data;
  const isOled = control === SSD1306_COMMANDS || control === SSD1306_DATA;
  if (!isOled || data.length < 2) {
    return undefined;
  }
  const height = panelHeight(data);
  const width = height === 40 && hasInternalIref(data) ? 72 : 128;
  return new VirtualSSD1306({ address, width, height });
}

function detectSpiDisplay(request: UnmatchedSpi): VirtualSpiDevice | undefined {
  const { data, lastLowOutputPinId: dcPinId } = request;
  const [command] = data;
  if (data.length !== 1 || dcPinId === undefined) {
    return undefined;
  }
  if (command === GC9A01_UNLOCK) {
    return new VirtualGC9A01({ dcPinId });
  }
  const isSt7789 = command === ST7789_RESET || command === ST7789_COLUMNS;
  return isSt7789 ? new VirtualST7789({ dcPinId }) : undefined;
}

function detectMotionOrClock({ address, data }: UnmatchedI2c): VirtualI2cDevice | undefined {
  const [reg] = data;
  if (reg === 0x75 || reg === 0x6b) {
    return new VirtualMPU6050({ address });
  }
  return address === 0x68 && reg !== undefined && reg <= 0x12
    ? new VirtualDS3231({ address })
    : undefined;
}

/** Two bytes before a read are the position in an AT24C32. */
function isPca9685({ address, data, rxLength }: UnmatchedI2c): boolean {
  if (address < 0x40 || address > 0x7f) {
    return false;
  }
  const [reg, value = 0] = data;
  if (data.length !== 2 || rxLength !== 0) {
    return false;
  }
  return reg === PCA9685_PRE_SCALE || (reg === 0 && (value & PCA9685_SLEEP_OR_AI) !== 0);
}

/** The value of a write to the 16-bit register at 0. */
function configWord(data: Uint8Array): number | undefined {
  const [reg, hi = 0, lo = 0] = data;
  return reg === 0 && data.length === 3 ? (hi << 8) | lo : undefined;
}

function isIna219(data: Uint8Array, config: number | undefined): boolean {
  const isMeasurementRead = data.length === 1 && (data[0] === 1 || data[0] === 2);
  return config === undefined ? isMeasurementRead : (config & INA219_UNUSED_BIT) === 0;
}

function detectPowerMonitor({ address, data }: UnmatchedI2c): VirtualI2cDevice | undefined {
  const config = configWord(data);
  const bits = (config ?? 0) & POWER_MONITOR_BITS;
  if (bits === INA3221_BITS && INA3221_ADDRESSES.has(address)) {
    return new VirtualINA3221({ address });
  }
  if (bits === INA226_BITS) {
    return new VirtualINA226({ address });
  }
  return isIna219(data, config) ? new VirtualINA219({ address }) : undefined;
}

function detectMeter(request: UnmatchedI2c): VirtualI2cDevice | undefined {
  const { address, data } = request;
  return ADS1115_ADDRESSES.has(address) && data[0] === 1 && data.length === 3
    ? new VirtualADS1115({ address })
    : detectPowerMonitor(request);
}

function detectEncoder({ address, data }: UnmatchedI2c): VirtualI2cDevice | undefined {
  const [reg] = data;
  if (data.length !== 1 || reg === undefined) {
    return undefined;
  }
  if (address === MT6701_ADDRESS && reg === MT6701_ANGLE) {
    return new VirtualMT6701({ address });
  }
  return address === AS5600_ADDRESS && AS5600_READOUTS.has(reg)
    ? new VirtualAS5600({ address })
    : undefined;
}

function detectPeripheral(request: UnmatchedI2c): VirtualI2cDevice | undefined {
  const { address } = request;
  if (isPca9685(request)) {
    return new VirtualPCA9685({ address });
  }
  if (address === 0x68 || address === 0x69) {
    return detectMotionOrClock(request);
  }
  return address >= 0x40 && address <= 0x4f ? detectMeter(request) : detectEncoder(request);
}

/** Recognizes the supported displays and sensors by the first bytes a driver sends them. */
export class AutoDevices implements UnmatchedHooks {
  readonly onUnmatchedSpi = detectSpiDisplay;
  readonly #sensors = new Map<string, VirtualBME280>();

  readonly onUnmatchedI2c = (request: UnmatchedI2c): VirtualI2cDevice | undefined => {
    const { busId, address, data } = request;
    const [first] = data;
    if (SSD1306_ADDRESSES.has(address)) {
      return detectOled(request);
    }
    if (BME280_ADDRESSES.has(address) && data.length === 1 && first === BME280_CHIP_ID) {
      const sensor = new VirtualBME280({ address });
      this.#sensors.set(i2cDeviceId(busId, address), sensor);
      return sensor;
    }
    return detectChip(request) ?? detectPeripheral(request);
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
