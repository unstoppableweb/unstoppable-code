import { promisify } from 'node:util';
import { TestEnvironment } from 'jest-environment-node';

const noop = (): void => undefined;

type Environment = InstanceType<typeof TestEnvironment>;
type ModernTimers = NonNullable<Environment['fakeTimersModern']>;

/*
 * A file that relaunches main with `jest.resetModules()` loads a fresh module
 * set each time, a few hundred megabytes for main's graph. Two Jest internals
 * kept every earlier set until the file ended, so one golden outgrew a
 * worker's 4 GB heap on CI (CAN-8098). The two helpers below let an earlier
 * set be collected once nothing of the test's own holds it.
 */

/**
 * Jest keeps every global a file replaces until the file ends, so each fake
 * clock that `jest.useRealTimers()` or another `jest.useFakeTimers()`
 * uninstalls stays reachable, and so do the callbacks still pending on it.
 * Once uninstalled those timers can only fire through an advance still
 * running on that clock, such as one whose callback switched clocks, so clear
 * them first, or, while an advance runs, once every advance has settled.
 */
function clearFakeTimersBeforeUninstall(
  timers: Environment['fakeTimersModern'],
): void {
  if (timers === null) {
    throw new Error(
      'jest-environment-node no longer creates fakeTimersModern; update jestFileScopedTimersEnvironment.',
    );
  }
  let advancing = 0;
  const uninstalled: (() => void)[] = [];
  const settle = (): void => {
    advancing -= 1;
    if (advancing === 0) {
      for (const reset of uninstalled.splice(0)) reset();
    }
  };
  for (const name of [
    'advanceTimersByTime',
    'advanceTimersToNextTimer',
    'advanceTimersToNextFrame',
    'runAllTimers',
    'runOnlyPendingTimers',
    'runAllTicks',
    'advanceTimersByTimeAsync',
    'advanceTimersToNextTimerAsync',
    'runAllTimersAsync',
    'runOnlyPendingTimersAsync',
  ]) {
    const advance: unknown = Reflect.get(timers, name);
    if (typeof advance !== 'function') {
      throw new Error(
        `jest ModernFakeTimers no longer has ${name}; update jestFileScopedTimersEnvironment.`,
      );
    }
    Reflect.set(timers, name, (...args: unknown[]): unknown => {
      advancing += 1;
      let result: unknown;
      try {
        result = Reflect.apply(advance, timers, args);
      } catch (error) {
        settle();
        throw error;
      }
      if (result instanceof Promise) return result.finally(settle);
      settle();
      return result;
    });
  }
  const clearBeforeUninstall = (): void => {
    if (advancing === 0) {
      timers.clearAllTimers();
      return;
    }
    if (Reflect.get(timers, '_fakingTime') !== true) return;
    const clock: unknown = Reflect.get(timers, '_clock');
    const reset: unknown =
      typeof clock === 'object' && clock !== null
        ? Reflect.get(clock, 'reset')
        : undefined;
    if (typeof reset !== 'function') {
      throw new Error(
        'jest ModernFakeTimers no longer keeps a resettable _clock; update jestFileScopedTimersEnvironment.',
      );
    }
    uninstalled.push((): void => {
      Reflect.apply(reset, clock, []);
    });
  };
  const useRealTimers = timers.useRealTimers.bind(timers);
  const useFakeTimers = timers.useFakeTimers.bind(timers);
  timers.useRealTimers = (): void => {
    clearBeforeUninstall();
    useRealTimers();
  };
  timers.useFakeTimers = (
    config?: Parameters<ModernTimers['useFakeTimers']>[0],
  ): void => {
    clearBeforeUninstall();
    useFakeTimers(config);
  };
}

/**
 * `jest.spyOn` records a restore for `jest.restoreAllMocks()`, and the spy's
 * own `mockRestore()` leaves it recorded, holding the spied object, such as a
 * module's exports, until the file ends. Every spy gets its mock and restore
 * from the mocker's `_makeComponent`, so tie each mock's `mockRestore()` to
 * forgetting exactly the restore it was made with.
 */
function forgetRestoredSpies(mocker: Environment['moduleMocker']): void {
  if (mocker === null) {
    throw new Error(
      'jest-environment-node no longer creates moduleMocker; update jestFileScopedTimersEnvironment.',
    );
  }
  const spyState = (): Set<unknown> => {
    const state: unknown = Reflect.get(mocker, '_spyState');
    if (!(state instanceof Set)) {
      throw new Error(
        'jest ModuleMocker no longer keeps its restores in a _spyState Set; update jestFileScopedTimersEnvironment.',
      );
    }
    return state;
  };
  spyState();
  const makeComponent: unknown = Reflect.get(mocker, '_makeComponent');
  if (typeof makeComponent !== 'function') {
    throw new Error(
      'jest ModuleMocker no longer has _makeComponent; update jestFileScopedTimersEnvironment.',
    );
  }
  Object.defineProperty(mocker, '_makeComponent', {
    configurable: true,
    writable: true,
    value: (metadata: unknown, restore?: unknown): unknown => {
      const component: unknown = Reflect.apply(makeComponent, mocker, [
        metadata,
        restore,
      ]);
      if (typeof restore !== 'function' || typeof component !== 'function') {
        return component;
      }
      const mockRestore: unknown = Reflect.get(component, 'mockRestore');
      if (typeof mockRestore !== 'function') return component;
      Reflect.set(component, 'mockRestore', (): unknown => {
        const result: unknown = Reflect.apply(mockRestore, component, []);
        spyState().delete(restore);
        return result;
      });
      return component;
    },
  });
}

/**
 * Jest runs many test files in one worker process, and a file's teardown
 * leaves the real timers it armed running. An unref'd debounce, such as the
 * observability service's flush, then fires while a later file in the worker
 * runs: it writes with the earlier file's data root, through the `node:fs`
 * module every file in the worker shares, so a golden guarding its own data
 * root sees a write it never made (CAN-7662). Cancel a file's pending timers
 * when its environment tears down, and any it arms afterwards, as if each file
 * ran in its own process.
 */
export default class FileScopedTimersEnvironment extends TestEnvironment {
  private readonly pending = new Set<NodeJS.Timeout>();
  private ended = false;

  constructor(...args: ConstructorParameters<typeof TestEnvironment>) {
    super(...args);
    const { pending } = this;
    const ended = (): boolean => this.ended;

    function setFileTimeout(
      callback: unknown,
      delay?: number,
      ...args: unknown[]
    ): NodeJS.Timeout {
      if (typeof callback !== 'function') {
        Reflect.apply(setTimeout, undefined, [callback, delay, ...args]);
        throw new TypeError('The "callback" argument must be a function.');
      }
      if (ended()) {
        const timer = setTimeout(noop, delay);
        clearTimeout(timer);
        return timer;
      }
      const timer = setTimeout(
        function (this: unknown, ...callbackArgs: unknown[]): void {
          pending.delete(timer);
          Reflect.apply(callback, this, callbackArgs);
        },
        delay,
        ...args,
      );
      pending.add(timer);
      return timer;
    }

    function setFileInterval(
      callback: unknown,
      delay?: number,
      ...args: unknown[]
    ): NodeJS.Timeout {
      if (typeof callback !== 'function') {
        Reflect.apply(setInterval, undefined, [callback, delay, ...args]);
        throw new TypeError('The "callback" argument must be a function.');
      }
      if (ended()) {
        const timer = setInterval(noop, delay);
        clearInterval(timer);
        return timer;
      }
      const timer = setInterval(
        function (this: unknown, ...callbackArgs: unknown[]): void {
          Reflect.apply(callback, this, callbackArgs);
        },
        delay,
        ...args,
      );
      pending.add(timer);
      return timer;
    }

    const clearFileTimer = (
      timer: NodeJS.Timeout | string | number | undefined,
    ): void => {
      if (typeof timer === 'object' && timer !== null) pending.delete(timer);
      clearTimeout(timer);
    };

    Object.defineProperty(setFileTimeout, promisify.custom, {
      value: Reflect.get(setTimeout, promisify.custom),
    });
    const fileTimers = {
      setTimeout: setFileTimeout,
      setInterval: setFileInterval,
      clearTimeout: clearFileTimer,
      clearInterval: clearFileTimer,
    };
    Object.assign(this.global, fileTimers);
    // Legacy fake timers saved the real APIs before this constructor replaced
    // them, and useRealTimers() would put those back untracked.
    const legacyApis: unknown =
      this.fakeTimers === null
        ? undefined
        : Reflect.get(this.fakeTimers, '_timerAPIs');
    if (typeof legacyApis !== 'object' || legacyApis === null) {
      throw new Error(
        'jest LegacyFakeTimers no longer exposes _timerAPIs; update jestFileScopedTimersEnvironment.',
      );
    }
    Object.assign(legacyApis, fileTimers);
    clearFakeTimersBeforeUninstall(this.fakeTimersModern);
    forgetRestoredSpies(this.moduleMocker);
    /*
     * Opt-in, with the docblock `@jest-environment-options
     * {"cancelRealTimersPerDescribe": true}`: a module singleton's real timer
     * holds its module set until the file ends, so a file that relaunches
     * main in every top-level describe keeps each set alive (CAN-9907).
     * Cancel the file's real timers as each top-level describe ends. Only an
     * opted-in file gets the handler: Jest awaits it on every event, which
     * would shift other files' microtask order.
     */
    const options = args[0].projectConfig.testEnvironmentOptions;
    if (options['cancelRealTimersPerDescribe'] !== true) return;
    const cancelAtTopLevelDescribeEnd = (event: {
      name: string;
      describeBlock?: { parent?: { parent?: unknown } };
    }): void => {
      const parent = event.describeBlock?.parent;
      // Only Jest's root block has no parent.
      if (event.name !== 'run_describe_finish' || parent === undefined) return;
      if (parent.parent !== undefined) return;
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    };
    Reflect.set(this, 'handleTestEvent', cancelAtTopLevelDescribeEnd);
  }

  override async teardown(): Promise<void> {
    this.ended = true;
    for (const timer of this.pending) clearTimeout(timer);
    this.pending.clear();
    await super.teardown();
  }
}
