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

/** The part of a jest-circus describe block `releaseFinishedTests` reads. */
interface DescribeBlock {
  readonly parent?: DescribeBlock;
  readonly children?: readonly unknown[];
  readonly hooks?: readonly unknown[];
}

/**
 * The values Jest's global proxy keeps after a file replaced or deleted
 * them on the global, to scrub at teardown.
 */
function leftoverGlobals(environment: Environment): unknown[] {
  const proxy: unknown = Reflect.get(environment, '_globalProxy');
  const leftovers: unknown =
    typeof proxy === 'object' && proxy !== null
      ? Reflect.get(proxy, 'leftovers')
      : undefined;
  if (!Array.isArray(leftovers)) {
    throw new Error(
      'jest-environment-node no longer keeps replaced globals in _globalProxy.leftovers; update jestFileScopedTimersEnvironment.',
    );
  }
  // Jest reassigns the array only in its own teardown.
  return leftovers;
}

function recordFailureStacks(
  errors: unknown,
  failureStacks: Set<unknown>,
  field: string,
): void {
  if (!Array.isArray(errors)) {
    throw new Error(
      `jest-circus no longer lists ${field} in an array; update jestFileScopedTimersEnvironment.`,
    );
  }
  for (const error of errors) {
    if (Array.isArray(error)) failureStacks.add(error[1]);
  }
}

function recordTestFailureStacks(
  block: DescribeBlock,
  failureStacks: Set<unknown>,
): void {
  for (const child of block.children ?? []) {
    if (typeof child !== 'object' || child === null) continue;
    const type: unknown = Reflect.get(child, 'type');
    if (type === 'test') {
      recordFailureStacks(
        Reflect.get(child, 'errors'),
        failureStacks,
        'test errors',
      );
      recordFailureStacks(
        Reflect.get(child, 'retryReasons'),
        failureStacks,
        'test retry reasons',
      );
    } else if (type === 'describeBlock') {
      recordTestFailureStacks(child, failureStacks);
    }
  }
}

function formatFinishedStack(
  entry: object,
  failureStacks: ReadonlySet<unknown>,
): void {
  if (!Reflect.has(entry, 'asyncError')) {
    throw new Error(
      'jest-circus no longer stores definition stacks in asyncError; update jestFileScopedTimersEnvironment.',
    );
  }
  const error: unknown = Reflect.get(entry, 'asyncError');
  if (
    typeof error === 'object' &&
    error !== null &&
    !failureStacks.has(error)
  ) {
    Reflect.get(error, 'stack');
  }
}

function releaseDescribeFunctions(
  block: DescribeBlock,
  failureStacks: ReadonlySet<unknown>,
): void {
  if (block.children === undefined || block.hooks === undefined) {
    throw new Error(
      'jest-circus describe blocks no longer list children and hooks; update jestFileScopedTimersEnvironment.',
    );
  }
  for (const hook of block.hooks) {
    if (typeof hook === 'object' && hook !== null) {
      formatFinishedStack(hook, failureStacks);
      Reflect.set(hook, 'fn', noop);
    }
  }
  for (const child of block.children) {
    if (typeof child !== 'object' || child === null) continue;
    const type: unknown = Reflect.get(child, 'type');
    if (type === 'test') {
      formatFinishedStack(child, failureStacks);
      Reflect.set(child, 'fn', noop);
    } else if (type === 'describeBlock') {
      releaseDescribeFunctions(child, failureStacks);
    }
  }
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
  /** The real timers the running test armed, with `releaseFinishedTests`. */
  private readonly armedByTest: { current: Set<NodeJS.Timeout> | null } = {
    current: null,
  };
  private ended = false;

  constructor(...args: ConstructorParameters<typeof TestEnvironment>) {
    super(...args);
    const { pending, armedByTest } = this;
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
      armedByTest.current?.add(timer);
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
      armedByTest.current?.add(timer);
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
     * {"releaseFinishedTests": true}`, for a file that relaunches main with
     * `jest.resetModules()` in test after test. These references held each
     * relaunched module set, a few hundred megabytes, after the test that
     * made it ended, so goldens outgrew a worker's heap (CAN-9907, CAN-10767):
     * - a module singleton's real timer, such as a retry that re-arms for
     *   half an hour: cancel the real timers a test armed, its hooks
     *   included, once it ends, and the rest as each top-level describe ends;
     * - every value a test replaced or deleted on the global, such as a
     *   jsdom window with a mounted React tree, which Jest keeps until the
     *   file ends: forget those once each test ends;
     * - each finished test's and hook's function, which Jest keeps until the
     *   file ends and which closes over its describe's module handles: drop
     *   them once their describe ends, after its last retry;
     * - each finished test's and hook's lazy definition stack, which keeps
     *   the describe callback alive: format it unless Jest still needs to
     *   set its message for a recorded failure (CAN-10767).
     * Two limits follow. A timer a test armed doesn't outlive it, not even
     * into its describe's `afterAll`, and not when a module loaded in
     * `beforeAll` armed it lazily and keeps its handle, so a guard such as
     * `if (timer) return` in that module never arms it again; relaunch such
     * a module in each test instead. A timer that work a test left running
     * arms after the test ends is the next test's, or, armed before that test
     * starts, lasts until its top-level describe ends. And tests can't run
     * concurrently, since each timer belongs to the one test running.
     * Only an opted-in file gets the handler: Jest awaits it on every event,
     * which would shift other files' microtask order.
     */
    const options = args[0].projectConfig.testEnvironmentOptions;
    // The opt-in's earlier name would otherwise turn it off without a word.
    if (options['cancelRealTimersPerDescribe'] !== undefined) {
      throw new Error(
        'The cancelRealTimersPerDescribe environment option is now releaseFinishedTests.',
      );
    }
    if (options['releaseFinishedTests'] !== true) return;
    const leftovers = leftoverGlobals(this);
    const releaseFinished = (
      event: { name: string; describeBlock?: DescribeBlock },
      state: { unhandledErrors?: unknown },
    ): void => {
      if (event.name === 'test_start') {
        if (armedByTest.current !== null) {
          throw new Error(
            'releaseFinishedTests saw a test start before the last one ended: run this file without test.concurrent, or look for an earlier test that never finished.',
          );
        }
        armedByTest.current = new Set();
        return;
      }
      // A skipped or todo test ends without test_done.
      if (event.name === 'test_skip' || event.name === 'test_todo') {
        armedByTest.current = null;
        return;
      }
      if (event.name === 'test_done') {
        for (const timer of armedByTest.current ?? []) {
          if (!pending.delete(timer)) continue;
          clearTimeout(timer);
        }
        armedByTest.current = null;
        // Forgotten, not scrubbed as Jest's teardown would: a describe can
        // still use a value after a test removes it from the global, such as
        // a jsdom window its beforeAll made.
        leftovers.splice(0);
        return;
      }
      const block = event.describeBlock;
      if (event.name !== 'run_describe_finish' || block === undefined) return;
      const failureStacks = new Set<unknown>();
      recordFailureStacks(
        state.unhandledErrors,
        failureStacks,
        'unhandled errors',
      );
      recordTestFailureStacks(block, failureStacks);
      releaseDescribeFunctions(block, failureStacks);
      // Only Jest's root block has no parent.
      if (block.parent === undefined || block.parent.parent !== undefined)
        return;
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    };
    Reflect.set(this, 'handleTestEvent', releaseFinished);
  }

  override async teardown(): Promise<void> {
    this.ended = true;
    for (const timer of this.pending) clearTimeout(timer);
    this.pending.clear();
    await super.teardown();
  }
}
