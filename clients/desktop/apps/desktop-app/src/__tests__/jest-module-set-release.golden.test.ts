/**
 * CAN-8098 golden: a test file that relaunches main with `jest.resetModules()`
 * lets each earlier module set be collected. The root environment,
 * jestFileScopedTimersEnvironment, clears a fake clock's pending timers before
 * Jest uninstalls it and forgets a spy's restore once the spy restores; without
 * either, Jest held every earlier set until the file ended, and a golden that
 * relaunched main a few times outgrew a worker's 4 GB heap on CI. A Jest
 * upgrade that changes those internals fails here, or in the environment's
 * own shape checks, instead of as a worker running out of memory.
 */
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type * as Concurrency from '../main/lib/concurrency';

setFlagsFromString('--expose-gc');
const gc: unknown = runInNewContext('gc');

/** A full collection after the current job, which keeps new WeakRefs alive. */
async function collect(): Promise<void> {
  if (typeof gc !== 'function') throw new Error('gc() is not exposed.');
  await new Promise((resolve) => setImmediate(resolve));
  Reflect.apply(gc, undefined, []);
  Reflect.apply(gc, undefined, []);
}

type ModuleSet = typeof Concurrency;

/**
 * Loads a module set, lets `use` touch it the way a relaunching test does,
 * then resets the registry. Only the returned WeakRef points at the set.
 */
async function relaunch(
  use: (set: ModuleSet) => void,
): Promise<WeakRef<ModuleSet>> {
  const set = await import('../main/lib/concurrency');
  use(set);
  jest.resetModules();
  return new WeakRef(set);
}

/** A fake timer still pending on the set's clock when the test moves on. */
function pendingFakeTimer(set: ModuleSet): void {
  jest.useFakeTimers();
  setTimeout(() => set.normalizeLimit(2), 60_000);
}

/** A spy on the set's exports, restored by the test itself. */
function restoredSpy(set: ModuleSet): void {
  jest.spyOn(set, 'normalizeLimit').mockReturnValue(3);
  expect(set.normalizeLimit(1)).toBe(3);
  jest.mocked(set.normalizeLimit).mockRestore();
  expect(set.normalizeLimit(1)).toBe(1);
}

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('module sets a relaunching test let go are collected (CAN-8098)', () => {
  it('after real timers replace a fake clock with a timer still pending', async () => {
    const earlier = await relaunch((set) => {
      pendingFakeTimer(set);
      jest.useRealTimers();
    });
    await collect();
    expect(earlier.deref()).toBeUndefined();
  });

  it('after another fake clock replaces one with a timer still pending', async () => {
    const earlier = await relaunch(pendingFakeTimer);
    jest.useFakeTimers();
    jest.useRealTimers();
    await collect();
    expect(earlier.deref()).toBeUndefined();
  });

  it('after real timers replace a fake clock while an async advance runs on it', async () => {
    let advance: Promise<void> = Promise.resolve();
    const earlier = await relaunch((set) => {
      pendingFakeTimer(set);
      advance = jest.advanceTimersByTimeAsync(1_000);
      jest.useRealTimers();
    });
    await advance;
    await collect();
    expect(earlier.deref()).toBeUndefined();
  });

  it('after a callback replaces the fake clock during a synchronous advance', async () => {
    const earlier = await relaunch((set) => {
      pendingFakeTimer(set);
      setTimeout(() => jest.useRealTimers(), 10);
      jest.advanceTimersByTime(20);
    });
    await collect();
    expect(earlier.deref()).toBeUndefined();
  });

  it('after a spy on it restores', async () => {
    const earlier = await relaunch(restoredSpy);
    await collect();
    expect(earlier.deref()).toBeUndefined();
  });

  it('across repeated relaunches that swap fake timers and restore a spy', async () => {
    const earlier: WeakRef<ModuleSet>[] = [];
    for (let i = 0; i < 3; i += 1) {
      earlier.push(
        await relaunch((set) => {
          pendingFakeTimer(set);
          restoredSpy(set);
          jest.useRealTimers();
        }),
      );
    }
    const current = await import('../main/lib/concurrency');
    await collect();
    expect(earlier.map((ref) => ref.deref() === undefined)).toEqual([
      true,
      true,
      true,
    ]);
    expect(current.normalizeLimit(4)).toBe(4);
  });
});

describe('fake timers and spies behave as before (CAN-8098)', () => {
  it('runs timers on a new fake clock and leaves none from the one it replaced', () => {
    jest.useFakeTimers();
    const replaced = jest.fn();
    setTimeout(replaced, 1_000);
    jest.useFakeTimers();
    expect(jest.getTimerCount()).toBe(0);
    const ran = jest.fn();
    setTimeout(ran, 1_000);
    jest.advanceTimersByTime(1_000);
    expect(ran).toHaveBeenCalledTimes(1);
    expect(replaced).not.toHaveBeenCalled();
  });

  it('runs the timers an async advance reaches after real timers replace its clock', async () => {
    jest.useFakeTimers();
    const ran: string[] = [];
    setTimeout(() => ran.push('first'), 100);
    setTimeout(() => ran.push('second'), 200);
    const advance = jest.advanceTimersByTimeAsync(200);
    jest.useRealTimers();
    await advance;
    expect(ran).toEqual(['first', 'second']);
  });

  it('runs the timers a synchronous advance reaches after a callback replaces its clock', () => {
    jest.useFakeTimers();
    const ran: string[] = [];
    setTimeout(() => {
      ran.push('first');
      jest.useRealTimers();
    }, 100);
    setTimeout(() => ran.push('second'), 200);
    jest.advanceTimersByTime(200);
    expect(ran).toEqual(['first', 'second']);
  });

  it('restores a spy through mockRestore and restoreAllMocks alike', () => {
    const target = { read: (): string => 'real' };
    const restored = jest.spyOn(target, 'read').mockReturnValue('spied');
    expect(target.read()).toBe('spied');
    restored.mockRestore();
    expect(target.read()).toBe('real');
    jest.spyOn(target, 'read').mockReturnValue('spied again');
    expect(target.read()).toBe('spied again');
    jest.restoreAllMocks();
    expect(target.read()).toBe('real');
  });

  it("leaves a spy made during another spy's setup to restoreAllMocks", () => {
    const inner = { read: (): string => 'inner' };
    const outer = {
      get read(): () => string {
        if (!jest.isMockFunction(inner.read)) {
          jest.spyOn(inner, 'read').mockReturnValue('inner spied');
        }
        return (): string => 'outer';
      },
    };
    jest.spyOn(outer, 'read').mockRestore();
    expect(inner.read()).toBe('inner spied');
    jest.restoreAllMocks();
    expect(inner.read()).toBe('inner');
  });
});
