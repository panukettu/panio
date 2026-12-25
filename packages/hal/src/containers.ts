import type { u8 } from "./types.ts";

interface Slot<T> {
  item: T;
}

interface PendingSend<T> {
  readonly item: T;
  readonly resolve: () => void;
}

function elementAt<T>(elements: ArrayLike<T>, index: number): T {
  const element = elements[index];
  if (element === undefined) {
    throw new RangeError(`index ${index} out of bounds for length ${elements.length}`);
  }
  return element;
}

function utf8Length(text: string): number {
  let length = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    length += 1 + Number(code > 0x7f) + Number(code > 0x7_ff) + Number(code > 0xff_ff);
  }
  return length;
}

export class Bytes<N extends number> {
  readonly capacity: N;
  readonly #data: Uint8Array;

  constructor(capacity: N) {
    this.capacity = capacity;
    this.#data = new Uint8Array(capacity);
  }

  get length(): number {
    return this.#data.length;
  }

  get(index: number): u8 {
    return elementAt(this.#data, index);
  }

  set(index: number, value: u8): void {
    elementAt(this.#data, index);
    this.#data[index] = value;
  }

  fill(value: u8): void {
    this.#data.fill(value);
  }

  copyFrom(src: Bytes<number> | Uint8Array, offset = 0): void {
    this.#data.set(src instanceof Bytes ? src.raw() : src, offset);
  }

  raw(): Uint8Array {
    return this.#data;
  }
}

export class FixedArray<T, N extends number> {
  readonly capacity: N;
  readonly #slots: Slot<T>[] = [];

  constructor(capacity: N) {
    this.capacity = capacity;
  }

  get length(): number {
    return this.#slots.length;
  }

  get(index: number): T {
    return elementAt(this.#slots, index).item;
  }

  set(index: number, value: T): void {
    elementAt(this.#slots, index).item = value;
  }

  push(value: T): boolean {
    if (this.length >= this.capacity) {
      return false;
    }
    this.#slots.push({ item: value });
    return true;
  }

  pop(): T | undefined {
    return this.#slots.pop()?.item;
  }

  clear(): void {
    this.#slots.length = 0;
  }
}

/** Capacity and length count UTF-8 bytes, matching the on-device representation. */
export class FixedString<N extends number> {
  readonly capacity: N;
  #text = "";

  constructor(capacity: N) {
    this.capacity = capacity;
  }

  get length(): number {
    return utf8Length(this.#text);
  }

  text(): string {
    return this.#text;
  }

  set(value: string): boolean {
    if (utf8Length(value) > this.capacity) {
      return false;
    }
    this.#text = value;
    return true;
  }

  append(value: string): boolean {
    return this.set(this.#text + value);
  }

  clear(): void {
    this.#text = "";
  }
}

export class Channel<T, N extends number> {
  readonly capacity: N;
  readonly #ring: (Slot<T> | undefined)[] = [];
  readonly #senders: PendingSend<T>[] = [];
  readonly #receivers: ((item: T) => void)[] = [];
  #head = 0;
  #length = 0;

  constructor(capacity: N) {
    this.capacity = capacity;
  }

  get length(): number {
    return this.#length;
  }

  isFull(): boolean {
    return this.#length >= this.capacity;
  }

  isEmpty(): boolean {
    return this.#length === 0;
  }

  trySend(item: T): boolean {
    const receive = this.#receivers.shift();
    if (receive !== undefined) {
      receive(item);
      return true;
    }
    if (this.isFull()) {
      return false;
    }
    this.#enqueue(item);
    return true;
  }

  tryRecv(): T | undefined {
    return this.#dequeue()?.item;
  }

  async send(item: T): Promise<void> {
    if (this.trySend(item)) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.#senders.push({ item, resolve });
    });
  }

  async recv(): Promise<T> {
    const slot = this.#dequeue();
    if (slot !== undefined) {
      return slot.item;
    }
    return new Promise<T>((resolve) => {
      this.#receivers.push(resolve);
    });
  }

  #enqueue(item: T): void {
    this.#ring[(this.#head + this.#length) % this.capacity] = { item };
    this.#length += 1;
  }

  #dequeue(): Slot<T> | undefined {
    const slot = this.#ring[this.#head];
    if (slot === undefined) {
      return undefined;
    }
    this.#ring[this.#head] = undefined;
    this.#head = (this.#head + 1) % this.capacity;
    this.#length -= 1;
    this.#admitSender();
    return slot;
  }

  #admitSender(): void {
    const sender = this.#senders.shift();
    if (sender !== undefined) {
      this.#enqueue(sender.item);
      sender.resolve();
    }
  }
}
