import {
  type BoardHandle,
  type Duration,
  type EventHandler,
  type EventSource,
  type Result,
  asF32,
  asU32,
  err,
  type f32,
  ms,
  ok,
  type u32,
} from "@0xp/panio/hal";

import type {
  ArrayWatchCall,
  ChangeListener,
  Condition,
  ConditionCheck,
  DirtyListener,
  HalDevice,
  HandlerQueue,
  ProgramConfig,
  ProgramSession,
  ProgramTimer,
  TaskFn,
  TickHandler,
  TimerHandle,
  UntilOptions,
  WatchCall,
  WatchHandler,
  WrappedArray,
} from "./types.ts";

export { Channel, err, hz, isErr, isOk, ms, ok, sec, us } from "@0xp/panio/hal";
export type { Duration, Frequency, Result } from "@0xp/panio/hal";
export type {
  Condition,
  HalDevice,
  ProgramConfig,
  TaskFn,
  TickHandler,
  UntilOptions,
  WatchHandler,
} from "./types.ts";

/** The device counts events without a value; for a value, it runs once more with the latest. */
const MAX_QUEUED_EVENTS = 255;
const MAX_QUEUED_VALUES = 2;

const JOBS_PER_CYCLE = 32;

/** Devices do not report every change, so conditions are checked again this often. */
const CONDITION_INTERVAL = ms(1);

/** Virtual time only moves on while all programs wait, so conditions that keep coming true have to. */
const CHECKS_PER_INTERVAL = 32;

let activeSession: ProgramSession | undefined;

function isHalDevice(value: unknown): value is HalDevice {
  return typeof value === "object" && value !== null && "attachHal" in value;
}

function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function isArrayWatch<T>(watch: WatchCall<T>): watch is ArrayWatchCall<T> {
  return isArray(watch.value);
}

const MAX_ARRAY_LENGTH = 2 ** 32 - 1;

function isElementKey(key: PropertyKey): boolean {
  const index = typeof key === "string" ? Number(key) >>> 0 : MAX_ARRAY_LENGTH;
  return index < MAX_ARRAY_LENGTH && String(index) === key;
}

/** Reports every write to an element. Methods that change nothing only set `length` to itself. */
function reactiveArray(array: unknown[], onChange: () => void): unknown[] {
  return new Proxy(array, {
    set: (target, key, value) => {
      const { length } = target;
      const written = Reflect.set(target, key, value);
      if (isElementKey(key) || (key === "length" && value !== length)) {
        onChange();
      }
      return written;
    },
  });
}

/** Reports changes of fields, and of the arrays in them, by the name of the field. */
function reactive<S extends object>(initialState: S, onChange: ChangeListener): S {
  /** By the array itself and by its proxy. */
  const arrays = new WeakMap<object, WrappedArray>();
  const wrap = (target: S, array: unknown[]): WrappedArray => {
    const wrapped = reactiveArray(array, () => {
      for (const key of Reflect.ownKeys(target)) {
        if (Reflect.get(target, key) === array) {
          onChange(key);
        }
      }
    });
    const entry: WrappedArray = { array, wrapped };
    arrays.set(array, entry).set(wrapped, entry);
    return entry;
  };
  return new Proxy(initialState, {
    get: (target, key) => {
      const value: unknown = Reflect.get(target, key);
      return isArray(value) ? (arrays.get(value) ?? wrap(target, value)).wrapped : value;
    },
    set: (target, key, value: unknown) => {
      const stored = isArray(value) ? (arrays.get(value)?.array ?? value) : value;
      const changed = !Object.is(Reflect.get(target, key), stored);
      const written = Reflect.set(target, key, stored);
      if (changed) {
        onChange(key);
      }
      return written;
    },
  });
}

async function runJobs(): Promise<void> {
  for (let job = 0; job < JOBS_PER_CYCLE; job += 1) {
    await Promise.resolve();
  }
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

export function now(): u32 {
  return activeSession?.hal.clock.nowMs() ?? asU32(0);
}

export function nowUs(): u32 {
  return activeSession?.hal.clock.nowUs() ?? asU32(0);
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

export function clamp<T extends number>(value: T, min: T, max: T): T {
  if (Number.isNaN(min)) {
    return min;
  }
  if (Number.isNaN(max)) {
    return max;
  }
  if (value < min) {
    return min;
  }
  return value > max ? max : value;
}

export function mapRange(
  value: number,
  inMin: number,
  inMax: number,
  outMin: number,
  outMax: number,
): f32 {
  if (inMax === inMin) {
    return asF32(outMin);
  }
  return asF32(outMin + ((value - inMin) * (outMax - outMin)) / (inMax - inMin));
}

export class Program<B extends BoardHandle, S extends object = object, D extends object = object> {
  readonly board: B;
  readonly state: S;
  readonly devices: D;
  readonly #session: ProgramSession;
  readonly #work = new Set<Promise<void>>();
  readonly #watchers = new Set<DirtyListener>();
  /** State fields that changed in this cycle. */
  readonly #dirtyKeys = new Set<PropertyKey>();
  readonly #subscriptions = new Set<() => void>();
  readonly #conditionChecks = new Set<ConditionCheck>();
  #isChecking = false;
  /** Whether state changed, or a check was added, since the last time that everything settled. */
  #hasChanged = false;
  #recheck: (() => void) | undefined;

  constructor(board: B, config?: ProgramConfig<S, D>) {
    this.board = board;
    this.state = reactive(config?.state ?? Object.create(null), (key) => this.#markDirty(key));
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
      const call: WatchCall<S[K]> = { handler, value: seen };
      return isArrayWatch(call) ? call.handler(seen) : handler(seen, prev);
    };
    const queue: HandlerQueue = { run, limit: MAX_QUEUED_VALUES, outstanding: 0 };
    const notify = (dirtyKeys: ReadonlySet<PropertyKey>): void => {
      const value = this.state[key];
      if (dirtyKeys.has(key) && (isArray(value) || !Object.is(value, notified))) {
        notified = value;
        void this.#run(async () => this.#trigger(queue));
      }
    };
    this.#watchers.add(notify);
    return () => {
      this.#watchers.delete(notify);
    };
  }

  /** Runs `handler` each time that `condition` becomes true, also if it holds from the start. */
  when(condition: Condition, handler: TickHandler): () => void {
    let wasMet = false;
    const queue: HandlerQueue = { run: handler, limit: MAX_QUEUED_VALUES, outstanding: 0 };
    return this.#observe(() => {
      const isMet = condition();
      const isNew = isMet && !wasMet;
      wasMet = isMet;
      if (isNew) {
        void this.#run(async () => this.#trigger(queue));
      }
      return isNew;
    });
  }

  /** Waits for `condition`. Other tasks and handlers get a turn even if it already holds. */
  until(condition: Condition): Promise<void>;
  until(condition: Condition, options: UntilOptions): Promise<Result<void, "timeout">>;
  async until(
    condition: Condition,
    options?: UntilOptions,
  ): Promise<void | Result<void, "timeout">> {
    const { clock } = this.board.hal;
    const start = clock.nowMs();
    const limit = options ? Math.ceil(options.timeout.us / 1000) : Number.POSITIVE_INFINITY;
    return new Promise((resolve) => {
      const stop = this.#observe(() => {
        const isMet = condition();
        const isOver = isMet || (clock.nowMs() - start) >>> 0 >= limit;
        if (isOver) {
          stop();
          resolve(options && (isMet ? ok(undefined) : err("timeout")));
        }
        return isOver;
      });
    });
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
    this.#conditionChecks.clear();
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

  #markDirty(key: PropertyKey): void {
    if (this.#dirtyKeys.size === 0) {
      void this.#runNextCycle(async () => this.#dispatchWatchers());
    }
    this.#dirtyKeys.add(key);
    this.#hasChanged = true;
    this.#recheck?.();
  }

  #dispatchWatchers(): void {
    const dirtyKeys = new Set(this.#dirtyKeys);
    this.#dirtyKeys.clear();
    for (const notify of this.#watchers) {
      notify(dirtyKeys);
    }
  }

  #observe(check: ConditionCheck): () => void {
    this.#conditionChecks.add(check);
    this.#hasChanged = true;
    this.#recheck?.();
    if (!this.#isChecking) {
      void this.#checkConditions();
    }
    return () => {
      this.#conditionChecks.delete(check);
    };
  }

  /** Like the device, checks conditions once nothing else runs, and again after each one that holds. */
  async #checkConditions(): Promise<void> {
    this.#isChecking = true;
    for (let round = 1; this.#conditionChecks.size > 0; round += 1) {
      let hasRun = false;
      await this.#run(async () => {
        await this.#settle();
        hasRun = [...this.#conditionChecks].some((check) => check());
      });
      if (round % CHECKS_PER_INTERVAL === 0) {
        await this.board.hal.clock.sleep(CONDITION_INTERVAL);
      } else if (!hasRun && !this.#hasChanged) {
        await this.#nextCheck();
      }
    }
    this.#isChecking = false;
  }

  /** Waits until no watcher has to run, and tasks that can go on have done so. */
  async #settle(): Promise<void> {
    for (let quiet = 0; quiet < 2; quiet += 1) {
      this.#hasChanged = false;
      await runJobs();
      if (this.#hasChanged || this.#dirtyKeys.size > 0) {
        quiet = -1;
      }
    }
  }

  async #nextCheck(): Promise<void> {
    const changed = new Promise<void>((resolve) => {
      this.#recheck = resolve;
    });
    await Promise.race([changed, this.board.hal.clock.sleep(CONDITION_INTERVAL)]);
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

  /**
   * The device starts new tasks and watchers only when no task can continue. Tasks whose `await` has
   * finished continue here after a few promise jobs, so those get to run first.
   */
  async #runNextCycle(work: TaskFn): Promise<void> {
    await this.#run(async () => {
      await runJobs();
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
