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
  us,
} from "@0xp/panio/hal";

import { persist, persistOptions } from "./persist.ts";
import type {
  ArrayWatchCall,
  AsyncCondition,
  AsyncRead,
  ChangeListener,
  Condition,
  ConditionCheck,
  DirtyListener,
  FieldWatch,
  HalDevice,
  HandlerQueue,
  ObservedValue,
  PollOptions,
  ProgramConfig,
  ProgramSession,
  ProgramTimer,
  StateTree,
  TaskFn,
  TickHandler,
  TimerHandle,
  TypedArray,
  TypedProxy,
  UntilOptions,
  ValueHandler,
  ValueWatch,
  WatchCall,
  WatchHandler,
  WatchKey,
  WatchedRead,
  WatchedSequence,
  WrappedPart,
} from "./types.ts";

export { Channel, err, hz, isErr, isOk, ms, ok, sec, us } from "@0xp/panio/hal";
export type { Duration, Frequency, Result } from "@0xp/panio/hal";
export type {
  AsyncCondition,
  AsyncRead,
  Condition,
  HalDevice,
  PersistOptions,
  PollOptions,
  ProgramConfig,
  TaskFn,
  TickHandler,
  UntilOptions,
  ValueHandler,
  WatchHandler,
  WatchKey,
  WatchedRead,
  WatchedValue,
} from "./types.ts";

/** The device counts events without a value; for a value, it runs once more with the latest. */
const MAX_QUEUED_EVENTS = 255;
const MAX_QUEUED_VALUES = 2;

const JOBS_PER_CYCLE = 32;

/** Devices do not report every change, so conditions are checked again every millisecond. Those that
 * keep coming true wait for the next one too, so that virtual time moves on. */
const CHECKS_PER_INTERVAL = 32;

const POLL_INTERVAL = ms(100);

let activeSession: ProgramSession | undefined;

function isHalDevice(value: unknown): value is HalDevice {
  return typeof value === "object" && value !== null && "attachHal" in value;
}

const TYPED_ARRAY: unknown = Object.getPrototypeOf(Uint8Array);

function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function isTypedArray(value: unknown): value is TypedArray {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof TYPED_ARRAY === "function" &&
    value instanceof TYPED_ARRAY
  );
}

function isSequence(value: unknown): value is WatchedSequence {
  return isArray(value) || isTypedArray(value);
}

function isArrayWatch<T>(watch: WatchCall<T>): watch is ArrayWatchCall<T> {
  return isSequence(watch.value);
}

function isValueWatch<S, K extends keyof S, T>(
  watch: FieldWatch<S, K> | ValueWatch<T>,
): watch is ValueWatch<T> {
  return typeof watch[0] === "function";
}

function handlerQueue(handle: TimerHandle, handler: TickHandler): HandlerQueue {
  return {
    run: (): void | Promise<void> => (handle.active ? handler() : undefined),
    limit: MAX_QUEUED_VALUES,
    outstanding: 0,
  };
}

const MAX_ARRAY_LENGTH = 2 ** 32 - 1;

function isElementKey(key: PropertyKey): boolean {
  const index = typeof key === "string" ? Number(key) >>> 0 : MAX_ARRAY_LENGTH;
  return index < MAX_ARRAY_LENGTH && String(index) === key;
}

function fillCount(length: number, start = 0, end = length): number {
  const from = start < 0 ? Math.max(length + start, 0) : Math.min(start, length);
  const to = end < 0 ? Math.max(length + end, 0) : Math.min(end, length);
  return Math.max(0, to - from);
}

function typedSetter({ target, onChange }: TypedProxy) {
  return (source: ArrayLike<number>, offset?: number): void => {
    target.set(source, offset);
    if (source.length > 0) {
      onChange();
    }
  };
}

function typedFiller({ target, receiver, onChange }: TypedProxy) {
  return (value: number, start?: number, end?: number): object => {
    target.fill(value, start, end);
    if (fillCount(target.length, start, end) > 0) {
      onChange();
    }
    return receiver;
  };
}

function typedCopier({ target, receiver, onChange }: TypedProxy) {
  return (dest: number, start: number, end?: number): object => {
    target.copyWithin(dest, start, end);
    if (fillCount(target.length, start, end) > 0 && dest < target.length) {
      onChange();
    }
    return receiver;
  };
}

function typedReverse({ target, receiver, onChange }: TypedProxy) {
  return (): object => {
    target.reverse();
    if (target.length > 1) {
      onChange();
    }
    return receiver;
  };
}

function typedSort({ target, receiver, onChange }: TypedProxy) {
  return (compare?: (a: number, b: number) => number): object => {
    target.sort(compare);
    if (target.length > 1) {
      onChange();
    }
    return receiver;
  };
}

function mutateTyped(proxy: TypedProxy, key: PropertyKey): unknown {
  switch (key) {
    case "set": {
      return typedSetter(proxy);
    }
    case "fill": {
      return typedFiller(proxy);
    }
    case "reverse": {
      return typedReverse(proxy);
    }
    case "sort": {
      return typedSort(proxy);
    }
    case "copyWithin": {
      return typedCopier(proxy);
    }
    default: {
      return undefined;
    }
  }
}

function reactiveTypedArray(array: TypedArray, onChange: () => void): TypedArray {
  return new Proxy(array, {
    get: (target, key, receiver: object) => {
      const mutator = mutateTyped({ target, receiver, onChange }, key);
      if (mutator !== undefined) {
        return mutator;
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set: (target, key, value: unknown) => {
      const written = Reflect.set(target, key, value);
      if (isElementKey(key) && Number(key) < target.length) {
        onChange();
      }
      return written;
    },
  });
}

/** Reports every write to an element. Methods that change nothing only set `length` to itself. */
function reactiveArray(tree: StateTree, array: unknown[], onChange: () => void): unknown[] {
  return new Proxy(array, {
    get: (target, key) => {
      const value: unknown = Reflect.get(target, key);
      return isElementKey(key) ? proxyOf(tree, value) : value;
    },
    set: (target, key, value: unknown) => {
      const { length } = target;
      const written = Reflect.set(target, key, rawOf(tree, value));
      if (isElementKey(key) || (key === "length" && value !== length)) {
        onChange();
      }
      return written;
    },
  });
}

/** Whether `value` is an object that only groups state fields, unlike one with a class of its own. */
function isGroup(value: unknown): value is object {
  return (
    typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype
  );
}

function isPart(value: unknown): value is object {
  return isSequence(value) || isGroup(value);
}

function rawOf(tree: StateTree, value: unknown): unknown {
  return isPart(value) ? (tree.parts.get(value)?.part ?? value) : value;
}

function proxyOf(tree: StateTree, value: unknown): unknown {
  return isPart(value) ? (tree.parts.get(value) ?? wrapPart(tree, value)).proxy : value;
}

function holds(value: unknown, part: object): boolean {
  return (
    value === part || (isGroup(value) && Object.values(value).some((field) => holds(field, part)))
  );
}

function isInside(value: unknown, part: object): boolean {
  if (value === part) {
    return true;
  }
  if (isArray(value)) {
    return value.some((item) => isInside(item, part));
  }
  return isGroup(value) && Object.values(value).some((field) => isInside(field, part));
}

/** Reports every field of `program.state` that has `part` directly, or wakes conditions if nested. */
function reportPart({ root, onChange }: StateTree, part: object): void {
  let reported = false;
  for (const key of Reflect.ownKeys(root)) {
    if (holds(Reflect.get(root, key), part)) {
      onChange(key);
      reported = true;
    }
  }
  if (!reported && isInside(root, part)) {
    onChange();
  }
}

function wrapPart(tree: StateTree, part: object): WrappedPart {
  const onChange = (): void => reportPart(tree, part);
  let proxy: object;
  if (isArray(part)) {
    proxy = reactiveArray(tree, part, onChange);
  } else if (isTypedArray(part)) {
    proxy = reactiveTypedArray(part, onChange);
  } else {
    proxy = reactiveGroup(tree, part, onChange);
  }
  const wrapped: WrappedPart = { part, proxy };
  tree.parts.set(part, wrapped).set(proxy, wrapped);
  return wrapped;
}

function reactiveGroup<G extends object>(tree: StateTree, group: G, onChange: ChangeListener): G {
  return new Proxy(group, {
    get: (target, key) => proxyOf(tree, Reflect.get(target, key)),
    set: (target, key, value: unknown) => {
      const stored = rawOf(tree, value);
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

/** Reports changes by the name of the field in `state`, also for those of arrays and nested fields. */
function reactive<S extends object>(
  session: ProgramSession,
  initial: S,
  settings: ProgramConfig<S, object>["persist"],
  markDirty: ChangeListener,
): S {
  const options = persistOptions(settings);
  const state = options.keys.length > 0 ? { ...initial } : initial;
  const changed = persist(session, state, options);
  const onChange: ChangeListener = (key) => {
    changed?.(key);
    markDirty(key);
  };
  return reactiveGroup({ root: state, onChange, parts: new WeakMap() }, state, onChange);
}

async function updateOnce<T>({ handle, read, update }: ObservedValue<T>): Promise<void> {
  const value = await read();
  if (handle.active) {
    update(value);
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
  #nextCondition: ConditionCheck | undefined;
  #isChecking = false;
  /** Whether state changed, or a check was added, since the last time that everything settled. */
  #hasChanged = false;
  #recheck: (() => void) | undefined;
  #nextTick: Promise<void> | undefined;
  #endWork: (() => void) | undefined;
  /** Tasks that wait when the program stops never go on. */
  readonly #stopped = new Promise<void>((resolve) => {
    this.#endWork = resolve;
  });

  constructor(board: B, config?: ProgramConfig<S, D>) {
    this.board = board;
    this.#session = { hal: board.hal, running: true };
    const initial: S = config?.state ?? Object.create(null);
    this.state = reactive(this.#session, initial, config?.persist, (key) => this.#markDirty(key));
    this.devices = config?.devices ?? Object.create(null);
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

  /**
   * Runs `handler` each time that `read` gives another value than before, starting from the one it
   * gives right now. `read` only reads state and devices.
   */
  watch<T>(read: WatchedRead<T>, handler: ValueHandler<T>): () => void;
  /** Runs `read` again and again, with a pause in between. The first value starts no handler. */
  watch<T>(read: AsyncRead<T>, handler: ValueHandler<T>, options?: PollOptions): () => void;
  /** Writes made in the same cycle are coalesced into one call. */
  watch<K extends WatchKey<S>>(key: K, handler: WatchHandler<S[K]>): () => void;
  watch<K extends WatchKey<S>, T>(...watch: FieldWatch<S, K> | ValueWatch<T>): () => void {
    return isValueWatch(watch) ? this.#watchValue(...watch) : this.#watchField(...watch);
  }

  /** Runs `condition` again and again, with a pause in between. */
  when(condition: AsyncCondition, handler: TickHandler, options?: PollOptions): () => void;
  /** Runs `handler` each time that `condition` becomes true, also if it holds from the start. */
  when(condition: Condition, handler: TickHandler): () => void;
  when(
    condition: Condition | AsyncCondition,
    handler: TickHandler,
    { interval = POLL_INTERVAL }: PollOptions = {},
  ): () => void {
    let wasMet = false;
    const handle: TimerHandle = { active: true };
    const queue = handlerQueue(handle, handler);
    const update = (isMet: boolean): boolean => {
      const isNew = isMet && !wasMet;
      wasMet = isMet;
      if (isNew) {
        void this.#run(async () => this.#trigger(queue));
      }
      return isNew;
    };
    return this.#observeValue({ handle, interval, read: condition, update });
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
    const result = await new Promise<void | Result<void, "timeout">>((resolve) => {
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
    if (!this.#session.running) {
      await never();
    }
    return result;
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
    this.#clearConditions();
    this.#work.clear();
    this.#endWork?.();
    for (const device of this.#halDevices()) {
      device.detachHal?.();
    }
    if (activeSession === this.#session) {
      activeSession = undefined;
    }
  }

  /** Resolves once all tasks and handlers have settled; `every` timers do not count as work. */
  async waitIdle(): Promise<void> {
    while (this.#session.running && this.#work.size > 0) {
      await Promise.race([Promise.all(this.#work), this.#stopped]);
    }
  }

  #halDevices(): HalDevice[] {
    return Object.values(this.devices).filter(isHalDevice);
  }

  #watchField<K extends keyof S>(key: K, handler: WatchHandler<S[K]>): () => void {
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
      if (dirtyKeys.has(key) && (isSequence(value) || !Object.is(value, notified))) {
        notified = value;
        void this.#run(async () => this.#trigger(queue));
      }
    };
    this.#watchers.add(notify);
    return () => {
      this.#watchers.delete(notify);
    };
  }

  #watchValue<T>(
    read: () => T | Promise<T>,
    handler: ValueHandler<T>,
    { interval = POLL_INTERVAL }: PollOptions = {},
  ): () => void {
    const handle: TimerHandle = { active: true };
    let update = (first: T): boolean => {
      update = this.#newValues(first, handler, handle);
      return false;
    };
    const watched: ObservedValue<T> = { handle, interval, read, update: (value) => update(value) };
    const first = read();
    if (first instanceof Promise) {
      return this.#poll(watched, first);
    }
    update(first);
    return this.#observeValue(watched);
  }

  /** Triggers `handler` for each value that differs from the one before. */
  #newValues<T>(
    first: T,
    handler: ValueHandler<T>,
    handle: TimerHandle,
  ): ObservedValue<T>["update"] {
    let latest = first;
    let seen = first;
    const queue = handlerQueue(handle, (): void | Promise<void> => {
      const prev = seen;
      seen = latest;
      return handler(latest, prev);
    });
    return (value) => {
      const isNew = !Object.is(value, latest);
      latest = value;
      if (isNew) {
        void this.#run(async () => this.#trigger(queue));
      }
      return isNew;
    };
  }

  /** Checks a value after each cycle. One that comes as a promise gets a task of its own instead. */
  #observeValue<T>(observed: ObservedValue<T>): () => void {
    let stop = this.#observe(() => {
      const value = observed.read();
      if (!(value instanceof Promise)) {
        return observed.update(value);
      }
      stop();
      stop = this.#poll(observed, value);
      return false;
    });
    return () => stop();
  }

  #poll<T>(observed: ObservedValue<T>, first: Promise<T>): () => void {
    const { handle } = observed;
    void this.#runPoll(observed, first);
    return () => {
      handle.active = false;
    };
  }

  #markDirty(key?: PropertyKey): void {
    if (!this.#session.running) {
      return;
    }
    if (key !== undefined) {
      if (this.#dirtyKeys.size === 0) {
        void this.#runNextCycle(async () => this.#dispatchWatchers());
      }
      this.#dirtyKeys.add(key);
    }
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
    if (!this.#session.running) {
      return () => undefined;
    }
    this.#conditionChecks.add(check);
    this.#hasChanged = true;
    this.#recheck?.();
    if (!this.#isChecking) {
      void this.#checkConditions();
    }
    return () => this.#removeCondition(check);
  }

  #clearConditions(): void {
    this.#conditionChecks.clear();
    this.#nextCondition = undefined;
    this.#recheck = undefined;
    this.#nextTick = undefined;
  }

  #removeCondition(check: ConditionCheck): void {
    if (this.#nextCondition === check) {
      const checks = [...this.#conditionChecks];
      this.#nextCondition = checks[checks.indexOf(check) + 1];
    }
    this.#conditionChecks.delete(check);
  }

  /** Gives each condition a turn in order, restarting from the first once a full pass finds none. */
  #runCondition(): boolean {
    const checks = [...this.#conditionChecks];
    const found = this.#nextCondition === undefined ? 0 : checks.indexOf(this.#nextCondition);
    const start = found === -1 ? 0 : found;
    for (let offset = 0; offset < checks.length; offset += 1) {
      const index = (start + offset) % checks.length;
      const check = checks[index];
      this.#nextCondition = checks[index + 1];
      if (check !== undefined && check()) {
        return true;
      }
    }
    this.#nextCondition = undefined;
    return false;
  }

  async #checkOnce(): Promise<boolean> {
    let hasRun = false;
    await this.#run(async () => {
      await this.board.hal.clock.settled();
      if (!this.#session.running) {
        return;
      }
      this.#hasChanged = false;
      hasRun = this.#runCondition();
    });
    return hasRun || this.#hasChanged;
  }

  /** Like the device, checks conditions once nothing else runs, and again after each one that holds. */
  async #checkConditions(): Promise<void> {
    this.#isChecking = true;
    let rounds = 0;
    while (this.#session.running && this.#conditionChecks.size > 0) {
      const hasMore = await this.#checkOnce();
      if (!this.#session.running || this.#conditionChecks.size === 0) {
        break;
      }
      rounds += 1;
      const isBusy = hasMore && rounds === CHECKS_PER_INTERVAL;
      if (isBusy || !hasMore) {
        rounds = 0;
        await this.#nextCheck(isBusy);
      }
    }
    this.#isChecking = false;
  }

  /** Waits for the next millisecond, and unless the conditions keep the program busy, for a change. */
  async #nextCheck(isBusy: boolean): Promise<void> {
    const tick = this.#tick();
    const changed = new Promise<void>((resolve) => {
      this.#recheck = resolve;
    });
    await Promise.race(isBusy ? [tick, this.#stopped] : [changed, tick, this.#stopped]);
    this.#recheck = undefined;
  }

  async #tick(): Promise<void> {
    if (this.#nextTick === undefined) {
      const { clock } = this.board.hal;
      this.#nextTick = this.#sleepTick(us(1000 - (clock.nowUs() % 1000)));
    }
    await this.#nextTick;
  }

  async #sleepTick(delay: Duration): Promise<void> {
    await this.board.hal.clock.sleep(delay);
    this.#nextTick = undefined;
  }

  async #run(work: TaskFn): Promise<void> {
    if (!this.#session.running) {
      return;
    }
    const running = work();
    if (!this.#session.running) {
      return;
    }
    this.#work.add(running);
    try {
      await running;
    } finally {
      this.#work.delete(running);
    }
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
    const queue = handlerQueue(handle, handler);
    while (handle.active && this.#session.running) {
      await clock.sleep(interval);
      if (handle.active && this.#session.running) {
        void this.#run(async () => this.#trigger(queue));
      }
    }
  }

  /** Like the handler of a timer, a run counts as work, and one that fails does not end the loop. */
  async #runPoll<T>(observed: ObservedValue<T>, first: Promise<T>): Promise<void> {
    const { clock } = this.board.hal;
    let current: ObservedValue<T> = { ...observed, read: async () => first };
    while (observed.handle.active && this.#session.running) {
      const running = updateOnce(current);
      void this.#run(async () => running);
      await Promise.allSettled([running]);
      await clock.sleep(observed.interval);
      current = observed;
    }
  }
}
