import {
  type Result,
  type SdConfig,
  type SdError,
  type SdHal,
  type SdStat,
  type bool,
  type u32,
  err,
  ok,
} from "@0xp/panio/hal";

const DEFAULT_CAPACITY = 32 * 1_048_576;
const MAX_PATH_BYTES = 248;
const RESERVED = '\\:*?"<>|\u007F';
const DIRECTORY = "directory";
/** All but the characters that have an upper case in Unicode and not in FatFs. */
const FOLDED =
  /[^\u0345\u00B5\u0131\u017F\u019B\u01C5\u01C8\u01CB\u01F2\u023F\u0240\u0250-\u0252\u025C\u0261\u0264-\u0266\u026A\u026C\u0271\u0282\u0287\u029D\u029E\u0371\u0373\u0377\u03D0-\u03D7\u03F0\u03F1\u03F3\u03F5\u0514-\u052F\u10D0-\u10FF\u13F8-\u13FD\u1C80-\u1C8A\u1D79\u1D8E\u1E9B\u1EFA-\u1EFF\u1FBE\u2C5F\u2C72\u2C73\u2CEB-\u2CF3\u2D27\u2D2D\uA640-\uABBF\u{10000}-\u{10FFFF}]/gu;

type Entry = Uint8Array | typeof DIRECTORY;

function hasReserved(path: string): boolean {
  for (const char of path) {
    if (char < " " || RESERVED.includes(char)) {
      return true;
    }
  }
  return false;
}

/** Matches names like `ff_wtoupper`, which maps one character to one, so `ß` is not `SS`. */
function foldCase(char: string): string {
  const upper = char.toUpperCase();
  return upper.length === 1 ? upper : char.toLowerCase();
}

/** FAT ignores case, and dots and spaces at the end of a name, so `..` and the like name nothing. */
function normalize(path: string): string | undefined {
  const names = path.split("/").filter((name) => name !== "");
  const keys = names.map((name) => name.replace(/[. ]+$/u, "").replace(FOLDED, foldCase));
  const isNamed = keys.length > 0 && !keys.includes("");
  if (!isNamed || hasReserved(path) || Buffer.byteLength(`/${names.join("/")}`) > MAX_PATH_BYTES) {
    return undefined;
  }
  return `/${keys.join("/")}`;
}

export interface VirtualSdCardOptions {
  /** Whether the chip has an SDMMC host besides SPI. */
  readonly supportsSdmmc?: boolean;
}

/** A FAT card in memory, which keeps its files while it is unmounted or pulled out. */
export class VirtualSdCard implements SdHal {
  readonly #supportsSdmmc: boolean;
  readonly #entries = new Map<string, Entry>();
  #config: SdConfig | undefined;
  #present = true;
  /** A card that was pulled out has to be mounted again. */
  #lost = false;
  #capacity = DEFAULT_CAPACITY;

  constructor({ supportsSdmmc = true }: VirtualSdCardOptions = {}) {
    this.#supportsSdmmc = supportsSdmmc;
  }

  /** What the app mounted the card with. */
  get config(): SdConfig | undefined {
    return this.#config;
  }

  setCardPresent(present: boolean): void {
    this.#present = present;
    this.#lost ||= !present;
  }

  /** Limits the size of all files together. */
  setCapacityBytes(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new RangeError("SD card capacity must be a whole number of bytes");
    }
    this.#capacity = bytes;
  }

  async mount(config: SdConfig): Promise<Result<void, SdError>> {
    this.unmount();
    if (config.sdmmc && !this.#supportsSdmmc) {
      return err("invalid");
    }
    if (!this.#present) {
      return err("no_card");
    }
    this.#lost = false;
    this.#config = config;
    return ok(undefined);
  }

  unmount(): void {
    this.#config = undefined;
  }

  isMounted(): bool {
    return this.#config !== undefined;
  }

  async read(path: string, offset: u32, into: Uint8Array): Promise<Result<u32, SdError>> {
    const key = this.#resolve(path);
    if (!key.ok) {
      return key;
    }
    const file = this.#entries.get(key.value);
    if (file === undefined || file === DIRECTORY) {
      return err("not_found");
    }
    const chunk = file.subarray(offset, offset + into.length);
    into.set(chunk);
    return ok(chunk.length);
  }

  /** Like FAT, a full card keeps the bytes that fit. */
  async write(path: string, data: Uint8Array, append: bool): Promise<Result<void, SdError>> {
    const key = this.#resolve(path);
    if (!key.ok) {
      return key;
    }
    const old = this.#entries.get(key.value) ?? new Uint8Array();
    if (old === DIRECTORY) {
      return err("invalid");
    }
    if (!this.#hasParent(key.value)) {
      return err("not_found");
    }
    const kept = append ? old : new Uint8Array();
    const room = Math.max(0, this.#freeBytes() + old.length - kept.length);
    this.#entries.set(key.value, Buffer.concat([kept, data.subarray(0, room)]));
    return data.length > room ? err("no_space") : ok(undefined);
  }

  async remove(path: string): Promise<Result<void, SdError>> {
    const key = this.#resolve(path);
    if (!key.ok) {
      return key;
    }
    if ([...this.#entries.keys()].some((entry) => entry.startsWith(`${key.value}/`))) {
      return err("invalid");
    }
    return this.#entries.delete(key.value) ? ok(undefined) : err("not_found");
  }

  async stat(path: string): Promise<Result<SdStat, SdError>> {
    const key = this.#resolve(path);
    if (!key.ok) {
      return key;
    }
    const entry = this.#entries.get(key.value);
    if (entry === undefined) {
      return err("not_found");
    }
    const isDir = entry === DIRECTORY;
    return ok({ size: isDir ? 0 : entry.length, isDir });
  }

  async mkdir(path: string): Promise<Result<void, SdError>> {
    const key = this.#resolve(path);
    if (!key.ok) {
      return key;
    }
    if (this.#entries.has(key.value)) {
      return err("exists");
    }
    if (!this.#hasParent(key.value)) {
      return err("not_found");
    }
    if (this.#freeBytes() <= 0) {
      return err("no_space");
    }
    this.#entries.set(key.value, DIRECTORY);
    return ok(undefined);
  }

  #resolve(path: string): Result<string, SdError> {
    if (!this.isMounted()) {
      return err("not_mounted");
    }
    const key = normalize(path);
    if (key === undefined) {
      return err("invalid");
    }
    return this.#lost ? err("no_card") : ok(key);
  }

  #hasParent(key: string): boolean {
    const parent = key.slice(0, key.lastIndexOf("/"));
    return parent === "" || this.#entries.get(parent) === DIRECTORY;
  }

  #freeBytes(): number {
    let free = this.#capacity;
    for (const entry of this.#entries.values()) {
      free -= entry === DIRECTORY ? 0 : entry.length;
    }
    return free;
  }
}
