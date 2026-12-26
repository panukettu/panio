import {
  type BoardHandle,
  type Duration,
  type EventHandler,
  type EventSource,
  type Result,
  err,
  ok,
} from "@0xp/panio/hal";

import type {
  HalDevice,
  HandlerQueue,
  ProgramConfig,
  ProgramSession,
  ProgramTimer,
  TaskFn,
  TickHandler,
  TimerHandle,
  WatchHandler,
} from "./types.ts";

export { Channel, err, hz, isErr, isOk, ms, ok, sec, us } from "@0xp/panio/hal";
export type { Duration, Frequency, Result } from "@0xp/panio/hal";
export type { HalDevice, ProgramConfig, TaskFn, TickHandler, WatchHandler } from "./types.ts";

/** The device counts events without a value; for a value, it runs once more with the latest. */
const MAX_QUEUED_EVENTS = 255;
const MAX_QUEUED_VALUES = 2;

let activeSession: ProgramSession | undefined;

function isHalDevice(value: unknown): value is HalDevice {
  return typeof value === "object" && value !== null && "attachHal" in value;
}

function reactive<S extends object>(initialState: S, onChange: () => void): S {
  return new Proxy(initialState, {
    set: (target, key, value) => {
      const changed = !Object.is(Reflect.get(target, key), value);
      const written = Reflect.set(target, key, value);
      if (changed) {
        onChange();
      }
      return written;
    },
  });
}

async function never(): Promise<void> {
  return new Promise(() => undefined);
}

async function wrapOk<T>(fn: () => Promise<T>): Promise<Result<T, "timeout">> {
  return ok(await fn());
}

async function wrapTimeout(duration: Duration): Promise<Result<never, "timeout">> {
  await sleep(duration);
  return err("timeout");
}

/** Never resolves once the program that was active at the call has stopped. */
export async function sleep(duration: Duration): Promise<void> {
  const session = activeSession;
  await session?.hal.clock.sleep(duration);
  if (session?.running !== true) {
    await never();
  }
}

export async function timeout<T>(
  duration: Duration,
  fn: () => Promise<T>,
): Promise<Result<T, "timeout">> {
  return Promise.race([wrapOk(fn), wrapTimeout(duration)]);
}

export function log(message: string): void {
  activeSession?.hal.uart.log(message);
}

export class Program<B extends BoardHandle, S extends object = object, D extends object = object> {
  readonly board: B;
  readonly state: S;
  readonly devices: D;
  readonly #session: ProgramSession;
  readonly #work = new Set<Promise<void>>();
  readonly #watchers = new Set<() => void>();
  readonly #subscriptions = new Set<() => void>();
  #dirty = false;

  constructor(board: B, config?: ProgramConfig<S, D>) {
    this.board = board;
    this.state = reactive(config?.state ?? Object.create(null), () => this.#markDirty());
    this.devices = config?.devices ?? Object.create(null);
    this.#session = { hal: board.hal, running: true };
    activeSession = this.#session;
    for (const device of this.#halDevices()) {
      device.attachHal(board.hal);
    }
  }

  on<T>(source: EventSource<T>, handler: EventHandler<T>): () => void {
    const queue: HandlerQueue = {
      run: () => undefined,
      limit: handler.length === 0 ? MAX_QUEUED_EVENTS : MAX_QUEUED_VALUES,
      outstanding: 0,
    };
    const unsubscribe = source.subscribe(async (payload) => {
      queue.run = (): void | Promise<void> => handler(payload);
      await this.#run(async () => this.#trigger(queue));
    });
    this.#subscriptions.add(unsubscribe);
    return () => {
      unsubscribe();
      this.#subscriptions.delete(unsubscribe);
    };
  }

  every(interval: Duration, handler: TickHandler): () => void {
    const handle: TimerHandle = { active: true };
    void this.#runTimer({ handle, interval, handler });
    return () => {
      handle.active = false;
    };
  }

  /** Writes made in the same cycle are coalesced into one call. */
  watch<K extends keyof S>(key: K, handler: WatchHandler<S[K]>): () => void {
    let notified = this.state[key];
    let seen = notified;
    const run = (): void | Promise<void> => {
      const prev = seen;
      seen = this.state[key];
      return handler(seen, prev);
    };
    const queue: HandlerQueue = { run, limit: MAX_QUEUED_VALUES, outstanding: 0 };
    const notify = (): void => {
      const value = this.state[key];
      if (!Object.is(value, notified)) {
        notified = value;
        void this.#run(async () => this.#trigger(queue));
      }
    };
    this.#watchers.add(notify);
    return () => {
      this.#watchers.delete(notify);
    };
  }

  spawn(task: TaskFn): void {
    void this.#runNextCycle(task);
  }

  spawn1(this: Program<BoardHandle<2>, S, D>, task: TaskFn): void {
    this.spawn(task);
  }

  stop(): void {
    this.#session.running = false;
    for (const unsubscribe of this.#subscriptions) {
      unsubscribe();
    }
    this.#subscriptions.clear();
    this.#watchers.clear();
    this.#work.clear();
    for (const device of this.#halDevices()) {
      device.detachHal?.();
    }
    if (activeSession === this.#session) {
      activeSession = undefined;
    }
  }

  /** Resolves once all tasks and handlers have settled; `every` timers do not count as work. */
  async waitIdle(): Promise<void> {
    while (this.#work.size > 0) {
      await Promise.all(this.#work);
    }
  }

  #halDevices(): HalDevice[] {
    return Object.values(this.devices).filter(isHalDevice);
  }

  #markDirty(): void {
    if (!this.#dirty) {
      this.#dirty = true;
      void this.#runNextCycle(async () => this.#dispatchWatchers());
    }
  }

  #dispatchWatchers(): void {
    this.#dirty = false;
    for (const notify of this.#watchers) {
      notify();
    }
  }

  async #run(work: TaskFn): Promise<void> {
    if (!this.#session.running) {
      return;
    }
    const running = work();
    this.#work.add(running);
    await running;
    this.#work.delete(running);
  }

  /** An async handler has one frame on the device, so its runs follow each other. */
  async #trigger(queue: HandlerQueue): Promise<void> {
    queue.outstanding = Math.min(queue.outstanding + 1, queue.limit);
    if (queue.outstanding > 1) {
      return;
    }
    try {
      await this.#drain(queue);
    } finally {
      queue.outstanding = 0;
    }
  }

  /** Handlers that return nothing finish at once, so the next trigger finds the queue empty. */
  async #drain(queue: HandlerQueue): Promise<void> {
    while (queue.outstanding > 0 && this.#session.running) {
      const running = queue.run();
      if (running !== undefined) {
        await running;
      }
      queue.outstanding -= 1;
    }
  }

  /** The device executor also polls new tasks and dirty watchers only after the current handler. */
  async #runNextCycle(work: TaskFn): Promise<void> {
    await this.#run(async () => {
      await Promise.resolve();
      await this.#run(work);
    });
  }

  async #runTimer({ handle, interval, handler }: ProgramTimer): Promise<void> {
    const { clock } = this.board.hal;
    await clock.sleep(interval);
    while (handle.active && this.#session.running) {
      // Armed before the handler runs, so the handler's own duration does not shift the period.
      const nextTick = clock.sleep(interval);
      await this.#run(async () => handler());
      await nextTick;
    }
  }
}
