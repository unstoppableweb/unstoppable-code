import {
  IdempotencyKeyConflictError,
  IdempotencyPendingCapacityError,
  IdempotencyReservationCache,
  IdempotencyRetentionCapacityError,
} from '../../claude-worker-runner/idempotency-cache';
import {
  awaitPreparationStep,
  MAX_WATCHDOG_TIMEOUT_MS,
  WorkerSlotController,
  type WorkerSlotLease,
} from '../../claude-worker-runner/slot-watchdog';

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 16; i += 1) {
    await Promise.resolve();
  }
}

export function registerClaudeWorkerSlotIdempotencySuite(): void {
  describe('CAN-9909 B4 S-b2: WorkerSlotController and awaitPreparationStep', () => {
    it('releases activeCount once when startup watchdog aborts a stalled resolveCwd, keeping slot charged until teardown', async () => {
      jest.useFakeTimers();
      try {
        const stalledCwd = deferred<string>();
        const teardownGate = deferred<void>();
        const lateCleaned: string[] = [];
        const started: string[] = [];
        const timeouts: string[] = [];
        const run2Gate = deferred<void>();

        const controller = new WorkerSlotController<string>({
          concurrencyLimit: (): number => 1,
          execute: async (id, lease): Promise<void> => {
            started.push(id);
            if (id === 'run-stalled') {
              lease.armWatchdogs({
                startupTimeoutMs: 500,
                onTimeout: (reason): void => {
                  timeouts.push(`${id}:${reason}`);
                },
              });
              const result = await awaitPreparationStep(
                stalledCwd.promise,
                lease.signal,
                {
                  onLateResolve: (cwd): void => {
                    lateCleaned.push(cwd);
                  },
                },
              );
              expect(result).toEqual({ status: 'aborted' });
              await teardownGate.promise;
              return;
            }
            await run2Gate.promise;
          },
        });

        expect(controller.enqueue('run-stalled')).toBe(true);
        expect(controller.enqueue('run-next')).toBe(true);
        await flushMicrotasks();

        expect(started).toEqual(['run-stalled']);
        expect(controller.activeCount).toBe(1);

        // Watchdog aborts stalled resolveCwd, but slot remains charged during teardown.
        jest.advanceTimersByTime(500);
        await flushMicrotasks();
        expect(timeouts).toEqual(['run-stalled:startup_timeout']);
        expect(started).toEqual(['run-stalled']);
        expect(controller.activeCount).toBe(1);

        // Once teardown finishes, slot releases once and run-next admits.
        teardownGate.resolve();
        await flushMicrotasks();
        expect(started).toEqual(['run-stalled', 'run-next']);
        expect(controller.activeCount).toBe(1);

        // Late resolution triggers cleanup without double-decrementing activeCount.
        stalledCwd.resolve('/late/cwd');
        await flushMicrotasks();
        expect(lateCleaned).toEqual(['/late/cwd']);
        expect(controller.activeCount).toBe(1);

        run2Gate.resolve();
        await flushMicrotasks();
        expect(controller.activeCount).toBe(0);
        await controller.close();
      } finally {
        jest.useRealTimers();
      }
    });

    it('unblocks bounded cancel drain and shutdown when an uncooperative execution stalls', async () => {
      jest.useFakeTimers();
      try {
        const neverSettles = deferred<void>();
        const drainTimedOut: string[] = [];
        let capturedLease: WorkerSlotLease | undefined;

        const controller = new WorkerSlotController<string>({
          concurrencyLimit: (): number => 1,
          cancelDrainTimeoutMs: 250,
          onDrainTimeout: (id): void => {
            drainTimedOut.push(id);
          },
          execute: async (_id, lease): Promise<void> => {
            capturedLease = lease;
            await neverSettles.promise;
          },
        });

        controller.enqueue('stuck');
        await flushMicrotasks();
        expect(controller.activeCount).toBe(1);

        const closing = controller.close();
        expect(capturedLease?.signal.aborted).toBe(true);
        jest.advanceTimersByTime(250);
        await flushMicrotasks();
        await closing;

        expect(drainTimedOut).toEqual(['stuck']);
        expect(controller.activeCount).toBe(0);

        // Late settlement after bounded drain must not underflow activeCount.
        neverSettles.resolve();
        await flushMicrotasks();
        expect(controller.activeCount).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not invoke execute for items admitted before close() or when isCancelled() closes the controller', async () => {
      const executed: string[] = [];
      const cancelled: string[] = [];
      let closeDuringPredicate = false;

      const controller = new WorkerSlotController<string>({
        concurrencyLimit: (): number => 2,
        isCancelled: (id): boolean => {
          if (closeDuringPredicate && id === 'pred-close') {
            void controller.close();
          }
          return false;
        },
        onQueuedCancelled: (id): void => {
          cancelled.push(id);
        },
        execute: (id): void => {
          executed.push(id);
          if (id === 'first') {
            void controller.close();
          }
        },
      });

      controller.enqueue('first');
      controller.enqueue('second');
      await flushMicrotasks();
      expect(executed).toEqual(['first']);
      expect(cancelled).toEqual(['second']);
      expect(controller.activeCount).toBe(0);

      // Verify closure triggered inside isCancelled predicate also prevents admission.
      const executed2: string[] = [];
      const cancelled2: string[] = [];
      const controller2 = new WorkerSlotController<string>({
        concurrencyLimit: (): number => 2,
        isCancelled: (id): boolean => {
          if (id === 'pred-close') {
            void controller2.close();
          }
          return false;
        },
        onQueuedCancelled: (id): void => {
          cancelled2.push(id);
        },
        execute: (id): void => {
          executed2.push(id);
        },
      });
      closeDuringPredicate = true;
      controller2.enqueue('pred-close');
      await flushMicrotasks();
      expect(executed2).toEqual([]);
      expect(cancelled2).toEqual(['pred-close']);
      expect(controller2.activeCount).toBe(0);
    });

    it('discards a superseded concurrencyLimit read when schedulePump() invalidates it mid-read', async () => {
      const firstLimitRead = deferred<number>();
      let readCalls = 0;
      const runGates = new Map<string, Deferred<void>>();
      const admitted: string[] = [];

      const controller = new WorkerSlotController<string>({
        concurrencyLimit: (): Promise<number> => {
          readCalls += 1;
          if (readCalls === 1) return firstLimitRead.promise;
          return Promise.resolve(1);
        },
        execute: async (id): Promise<void> => {
          admitted.push(id);
          const gate = deferred<void>();
          runGates.set(id, gate);
          await gate.promise;
        },
      });

      controller.enqueue('r1');
      controller.enqueue('r2');
      await flushMicrotasks();
      expect(readCalls).toBe(1);

      // Policy changes while first read (returning 2) is in flight; refresh requested.
      controller.schedulePump();
      firstLimitRead.resolve(2);
      await flushMicrotasks();

      // Superseded limit=2 was discarded; fresh read=1 admitted only r1.
      expect(readCalls).toBe(2);
      expect(admitted).toEqual(['r1']);
      expect(controller.activeCount).toBe(1);
      expect(controller.queuedCount).toBe(1);

      runGates.get('r1')?.resolve();
      await flushMicrotasks();
      expect(admitted).toEqual(['r1', 'r2']);
      runGates.get('r2')?.resolve();
      await controller.close();
      expect(controller.activeCount).toBe(0);
    });

    it('handles async/sync observer failures, non-stringifiable rejections, stopImmediatePropagation, and timeout bounds', async () => {
      jest.useFakeTimers();
      try {
        // Non-stringifiable rejection and revoked proxy settle without stranding promise.
        const nonStringifiable: unknown = Object.create(null);
        const nonStrGate = deferred<string>();
        nonStrGate.reject(nonStringifiable);
        const abort = new AbortController();
        await expect(
          awaitPreparationStep(nonStrGate.promise, abort.signal),
        ).rejects.toBeInstanceOf(Error);

        const revocable = Proxy.revocable({}, {});
        revocable.revoke();
        const revokedGate = deferred<string>();
        revokedGate.reject(revocable.proxy);
        await expect(
          awaitPreparationStep(revokedGate.promise, abort.signal),
        ).rejects.toBeInstanceOf(Error);

        // stopImmediatePropagation on an earlier listener still triggers abort cleanup.
        const stopAbort = new AbortController();
        stopAbort.signal.addEventListener('abort', (event) => {
          event.stopImmediatePropagation();
        });
        const lateGate = deferred<string>();
        const cleaned: string[] = [];
        const prep = awaitPreparationStep(lateGate.promise, stopAbort.signal, {
          onLateResolve: (v): void => {
            cleaned.push(v);
          },
        });
        stopAbort.abort();
        lateGate.resolve('late-resource');
        expect(await prep).toEqual({ status: 'aborted' });
        await flushMicrotasks();
        expect(cleaned).toEqual(['late-resource']);

        // Reject oversized watchdog delays, recheck abort after isStarted, and swallow async observer errors.
        const timeouts: string[] = [];
        let capturedLease: WorkerSlotLease | undefined;
        const gate = deferred<void>();
        const controller = new WorkerSlotController<string>({
          concurrencyLimit: (): number => 1,
          onExecutionError: (): Promise<void> =>
            Promise.reject(new Error('observer rejection')),
          execute: async (_id, lease): Promise<void> => {
            capturedLease = lease;
            expect(() =>
              lease.armWatchdogs({
                startupTimeoutMs: MAX_WATCHDOG_TIMEOUT_MS + 1,
              }),
            ).toThrow(RangeError);
            lease.armWatchdogs({
              startupTimeoutMs: 100,
              isStarted: (): boolean => {
                lease.cancel();
                return false;
              },
              onTimeout: (r): Promise<void> => {
                timeouts.push(r);
                return Promise.reject(new Error('async timeout err'));
              },
            });
            await gate.promise;
          },
        });
        controller.enqueue('t1');
        await flushMicrotasks();
        jest.advanceTimersByTime(100);
        await flushMicrotasks();
        expect(capturedLease?.signal.aborted).toBe(true);
        expect(timeouts).toEqual([]);
        gate.resolve();
        await controller.close();

        // Trigger timeout directly so both rejecting onTimeout and rejecting onExecutionError run.
        const directTimeouts: string[] = [];
        const executionErrors: unknown[] = [];
        const directGate = deferred<void>();
        const directController = new WorkerSlotController<string>({
          concurrencyLimit: (): number => 1,
          onExecutionError: (_id, error): Promise<void> => {
            executionErrors.push(error);
            return Promise.reject(new Error('observer rejection'));
          },
          execute: async (_id, lease): Promise<void> => {
            lease.armWatchdogs({
              startupTimeoutMs: 100,
              isStarted: (): boolean => false,
              onTimeout: (reason): Promise<void> => {
                directTimeouts.push(reason);
                return Promise.reject(new Error('async timeout err'));
              },
            });
            await directGate.promise;
          },
        });
        directController.enqueue('t2');
        await flushMicrotasks();
        jest.advanceTimersByTime(100);
        await flushMicrotasks();
        expect(directTimeouts).toEqual(['startup_timeout']);
        expect(executionErrors).toHaveLength(1);
        directGate.resolve();
        await directController.close();
        expect(directController.activeCount).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('rechecks isCancelled and closure/signal at dispatch after concurrent admission', async () => {
      const cancelledIds = new Set<string>();
      const executed: string[] = [];
      const queuedCancelled: string[] = [];

      const controller = new WorkerSlotController<string>({
        concurrencyLimit: (): number => 2,
        isCancelled: (id): boolean => cancelledIds.has(id),
        onQueuedCancelled: (id): void => {
          queuedCancelled.push(id);
        },
        execute: (id): void => {
          executed.push(id);
          if (id === 'first') {
            cancelledIds.add('second');
          }
        },
      });

      controller.enqueue('first');
      controller.enqueue('second');
      await flushMicrotasks();
      expect(executed).toEqual(['first']);
      expect(queuedCancelled).toEqual(['second']);
      expect(controller.activeCount).toBe(0);

      // Closure triggered inside dispatch-time isCancelled prevents execute even if predicate returns false.
      const executed2: string[] = [];
      const queuedCancelled2: string[] = [];
      let checks = 0;
      const controller2 = new WorkerSlotController<string>({
        concurrencyLimit: (): number => 1,
        isCancelled: (): boolean => {
          checks += 1;
          if (checks === 2) {
            void controller2.close();
          }
          return false;
        },
        onQueuedCancelled: (id): void => {
          queuedCancelled2.push(id);
        },
        execute: (id): void => {
          executed2.push(id);
        },
      });
      controller2.enqueue('close-at-dispatch');
      await flushMicrotasks();
      expect(executed2).toEqual([]);
      expect(queuedCancelled2).toEqual(['close-at-dispatch']);
      expect(controller2.activeCount).toBe(0);
    });

    it('re-reads concurrencyLimit when isCancelled triggers schedulePump mid-pump', async () => {
      let currentLimit = 2;
      let lowered = false;
      const admitted: string[] = [];
      const gates = new Map<string, Deferred<void>>();

      const controller = new WorkerSlotController<string>({
        concurrencyLimit: (): number => currentLimit,
        isCancelled: (id): boolean => {
          if (id === 'a' && !lowered) {
            lowered = true;
            currentLimit = 1;
            controller.schedulePump();
          }
          return false;
        },
        execute: async (id): Promise<void> => {
          admitted.push(id);
          const gate = deferred<void>();
          gates.set(id, gate);
          await gate.promise;
        },
      });

      controller.enqueue('a');
      controller.enqueue('b');
      await flushMicrotasks();

      expect(admitted).toEqual(['a']);
      expect(controller.activeCount).toBe(1);
      expect(controller.queuedCount).toBe(1);

      gates.get('a')?.resolve();
      await flushMicrotasks();
      expect(admitted).toEqual(['a', 'b']);
      gates.get('b')?.resolve();
      await controller.close();
      expect(controller.activeCount).toBe(0);
    });

    it('honors close({ drainTimeoutMs }) override, earliest drain deadline, early lease.release(), and drops drained entries from activeExecutions', async () => {
      jest.useFakeTimers();
      try {
        // 1. close({ drainTimeoutMs: 5 }) overrides cancelDrainTimeoutMs: 2000.
        const never1 = deferred<void>();
        const drained1: string[] = [];
        const c1 = new WorkerSlotController<string>({
          concurrencyLimit: (): number => 1,
          cancelDrainTimeoutMs: 2000,
          onDrainTimeout: (id): void => {
            drained1.push(id);
          },
          execute: async (): Promise<void> => {
            await never1.promise;
          },
        });
        c1.enqueue('slow-1');
        await flushMicrotasks();

        let close1Settled = false;
        const closing1 = c1.close({ drainTimeoutMs: 5 }).then(() => {
          close1Settled = true;
        });
        jest.advanceTimersByTime(5);
        await flushMicrotasks();
        await closing1;
        expect(close1Settled).toBe(true);
        expect(drained1).toEqual(['slow-1']);
        expect(c1.activeCount).toBe(0);
        expect(c1.trackedExecutionCount).toBe(0);

        // 2. Abort handler calling lease.release() before stalled teardown still drains within close({ drainTimeoutMs }).
        const never2 = deferred<void>();
        const drained2: string[] = [];
        const c2 = new WorkerSlotController<string>({
          concurrencyLimit: (): number => 1,
          cancelDrainTimeoutMs: 2000,
          onDrainTimeout: (id): void => {
            drained2.push(id);
          },
          execute: async (_id, lease): Promise<void> => {
            lease.signal.addEventListener(
              'abort',
              () => {
                lease.release();
              },
              { once: true },
            );
            await never2.promise;
          },
        });
        c2.enqueue('release-then-stall');
        await flushMicrotasks();

        let close2Settled = false;
        const closing2 = c2.close({ drainTimeoutMs: 5 }).then(() => {
          close2Settled = true;
        });
        jest.advanceTimersByTime(5);
        await flushMicrotasks();
        await closing2;
        expect(close2Settled).toBe(true);
        expect(drained2).toEqual(['release-then-stall']);
        expect(c2.activeCount).toBe(0);
        expect(c2.trackedExecutionCount).toBe(0);

        // 3. Earlier cancel deadline (50ms) is preserved when close({ drainTimeoutMs: 500 }) arrives later.
        const never3 = deferred<void>();
        let lease3: WorkerSlotLease | undefined;
        const c3 = new WorkerSlotController<string>({
          concurrencyLimit: (): number => 1,
          cancelDrainTimeoutMs: 50,
          execute: async (_id, lease): Promise<void> => {
            lease3 = lease;
            await never3.promise;
          },
        });
        c3.enqueue('early-cancel');
        await flushMicrotasks();
        lease3?.cancel();
        jest.advanceTimersByTime(20);
        let close3Settled = false;
        const closing3 = c3.close({ drainTimeoutMs: 500 }).then(() => {
          close3Settled = true;
        });
        jest.advanceTimersByTime(30);
        await flushMicrotasks();
        await closing3;
        expect(close3Settled).toBe(true);
        expect(c3.trackedExecutionCount).toBe(0);

        // 4. Repeated stalled bounded drains do not accumulate activeExecutions and still catch late rejections.
        const lateRejections: unknown[] = [];
        const lateGates: Array<Deferred<void>> = [];
        const c4 = new WorkerSlotController<string>({
          concurrencyLimit: (): number => 1,
          maxQueued: 1,
          cancelDrainTimeoutMs: 25,
          onExecutionError: (_id, error): void => {
            lateRejections.push(error);
          },
          execute: async (_id, lease): Promise<void> => {
            const g = deferred<void>();
            lateGates.push(g);
            lease.cancel();
            await g.promise;
          },
        });
        for (let i = 0; i < 5; i += 1) {
          expect(c4.enqueue(`stall-${i}`)).toBe(true);
          await flushMicrotasks();
          jest.advanceTimersByTime(25);
          await flushMicrotasks();
          expect(c4.activeCount).toBe(0);
          expect(c4.trackedExecutionCount).toBe(0);
        }
        lateGates[0]?.reject(new Error('late boom'));
        await flushMicrotasks();
        expect(lateRejections).toHaveLength(1);
        await c4.close();
      } finally {
        jest.useRealTimers();
      }
    });

    it('uses monotonic clock for drain deadlines, guards superseded startup watchdogs, avoids microtask spin on schedulePump, and bounds tracked executions after early release', async () => {
      jest.useFakeTimers();
      try {
        // 1. Wall-clock shift via setSystemTime must not extend an earlier drain deadline.
        const neverWall = deferred<void>();
        let wallLease: WorkerSlotLease | undefined;
        const wallController = new WorkerSlotController<string>({
          concurrencyLimit: (): number => 1,
          cancelDrainTimeoutMs: 100,
          execute: async (_id, lease): Promise<void> => {
            wallLease = lease;
            await neverWall.promise;
          },
        });
        wallController.enqueue('wall-clock');
        await flushMicrotasks();
        wallLease?.cancel();
        jest.advanceTimersByTime(20);
        // Roll wall clock backwards by 10s, then call close({ drainTimeoutMs: 500 }).
        jest.setSystemTime(Date.now() - 10_000);
        let wallClosed = false;
        const wallClosing = wallController
          .close({ drainTimeoutMs: 500 })
          .then(() => {
            wallClosed = true;
          });
        // Original 100ms timer has 80ms left and must still fire at t=100ms, not 500ms.
        jest.advanceTimersByTime(80);
        await flushMicrotasks();
        await wallClosing;
        expect(wallClosed).toBe(true);
        expect(wallController.trackedExecutionCount).toBe(0);

        // 2. If isStarted() rearms watchdogs and returns false, superseded callback must not abort.
        const rearmGate = deferred<void>();
        let rearmLease: WorkerSlotLease | undefined;
        const rearmTimeouts: string[] = [];
        const rearmController = new WorkerSlotController<string>({
          concurrencyLimit: (): number => 1,
          execute: async (_id, lease): Promise<void> => {
            rearmLease = lease;
            lease.armWatchdogs({
              startupTimeoutMs: 5,
              isStarted: (): boolean => {
                lease.armWatchdogs({
                  startupTimeoutMs: 200,
                  isStarted: (): boolean => false,
                  onTimeout: (r): void => {
                    rearmTimeouts.push(`new:${r}`);
                  },
                });
                return false;
              },
              onTimeout: (r): void => {
                rearmTimeouts.push(`old:${r}`);
              },
            });
            await rearmGate.promise;
          },
        });
        rearmController.enqueue('rearm-item');
        await flushMicrotasks();
        jest.advanceTimersByTime(5);
        await flushMicrotasks();
        expect(rearmLease?.signal.aborted).toBe(false);
        expect(rearmTimeouts).toEqual([]);
        jest.advanceTimersByTime(200);
        await flushMicrotasks();
        expect(rearmLease?.signal.aborted).toBe(true);
        expect(rearmTimeouts).toEqual(['new:startup_timeout']);
        rearmGate.resolve();
        await rearmController.close();

        // 3. Unconditional schedulePump() inside isCancelled() must not spin forever in microtasks.
        let spinChecks = 0;
        const spinExecuted: string[] = [];
        const spinController = new WorkerSlotController<string>({
          concurrencyLimit: (): number => 1,
          isCancelled: (): boolean => {
            spinChecks += 1;
            if (spinChecks < 50) {
              spinController.schedulePump();
            }
            return false;
          },
          execute: (id): void => {
            spinExecuted.push(id);
          },
        });
        spinController.enqueue('spin-1');
        await flushMicrotasks();
        expect(spinExecuted).toEqual(['spin-1']);
        // Head check carried across fresh limit read + dispatch check (bounded, never spinning to 50).
        expect(spinChecks).toBeLessThan(10);
        await spinController.close();

        // 4. Early lease.release() followed by stalled teardown bounds trackedExecutionCount and resumes admission when drained.
        const releaseGates: Array<Deferred<void>> = [];
        const releaseAdmitted: string[] = [];
        const releaseController = new WorkerSlotController<string>({
          concurrencyLimit: (): number => 1,
          maxQueued: 2,
          cancelDrainTimeoutMs: 25,
          execute: async (id, lease): Promise<void> => {
            releaseAdmitted.push(id);
            const g = deferred<void>();
            releaseGates.push(g);
            lease.release();
            await g.promise;
          },
        });
        for (let i = 0; i < 6; i += 1) {
          releaseController.enqueue(`early-${i}`);
          await flushMicrotasks();
        }
        // Bound prevents unbounded trackedExecutionCount accumulation (max 2*limit = 2).
        expect(releaseController.trackedExecutionCount).toBeLessThanOrEqual(2);
        expect(releaseAdmitted.length).toBeLessThanOrEqual(2);
        // Resolving one stalled execution frees tracking capacity and resumes admission.
        const admittedBefore = releaseAdmitted.length;
        releaseGates[0]?.resolve();
        await flushMicrotasks();
        expect(releaseAdmitted.length).toBe(admittedBefore + 1);
        const closingRelease = releaseController.close();
        for (const g of releaseGates) g.resolve();
        jest.advanceTimersByTime(25);
        await flushMicrotasks();
        await closingRelease;
        expect(releaseController.trackedExecutionCount).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('CAN-9909 B4 S-b2: IdempotencyReservationCache', () => {
    it('never evicts pending reservations when settled entries exceed maxSettled under churn', async () => {
      const cache = new IdempotencyReservationCache<string>({
        maxSettled: 2,
        maxPending: 4,
      });
      const heldGate = deferred<string>();
      let heldExecutions = 0;

      const firstHeld = cache.execute(
        'k-held',
        'fp-held',
        (): Promise<string> => {
          heldExecutions += 1;
          return heldGate.promise;
        },
      );

      for (let i = 0; i < 6; i += 1) {
        const result = await cache.execute(
          `k-churn-${i}`,
          `fp-${i}`,
          (): Promise<string> => Promise.resolve(`val-${i}`),
        );
        expect(result).toBe(`val-${i}`);
      }

      expect(cache.hasPending('k-held')).toBe(true);
      expect(cache.pendingSize).toBe(1);
      expect(cache.settledSize).toBe(2);

      const retryHeld = cache.execute(
        'k-held',
        'fp-held',
        (): Promise<string> => {
          heldExecutions += 1;
          return Promise.resolve('duplicate');
        },
      );
      await expect(
        cache.execute(
          'k-held',
          'fp-other',
          (): Promise<string> => Promise.resolve('conflict'),
        ),
      ).rejects.toBeInstanceOf(IdempotencyKeyConflictError);

      heldGate.resolve('val-held');
      await expect(firstHeld).resolves.toBe('val-held');
      await expect(retryHeld).resolves.toBe('val-held');
      expect(heldExecutions).toBe(1);
      expect(cache.pendingSize).toBe(0);
      expect(cache.hasSettled('k-held')).toBe(true);
    });

    it('bounds pending separately, enforces maxPinned ceiling on throwing isPinned, and keeps deleteSettledWhere atomic', async () => {
      const bounded = new IdempotencyReservationCache<string>({
        maxSettled: 1,
        maxPending: 1,
        maxPinned: 2,
        isPinned: (): boolean => {
          throw new Error('pin check failed');
        },
      });
      await bounded.execute(
        'a',
        'fp-a',
        (): Promise<string> => Promise.resolve('1'),
      );
      await bounded.execute(
        'b',
        'fp-b',
        (): Promise<string> => Promise.resolve('2'),
      );
      // Hard retention ceiling refuses 3rd admission instead of growing unbounded.
      await expect(
        bounded.execute(
          'c',
          'fp-c',
          (): Promise<string> => Promise.resolve('3'),
        ),
      ).rejects.toBeInstanceOf(IdempotencyRetentionCapacityError);
      expect(bounded.settledSize).toBe(2);

      // Atomic deleteSettledWhere: a throwing predicate deletes nothing.
      expect(() =>
        bounded.deleteSettledWhere((key): boolean => {
          if (key === 'b') throw new Error('predicate boom');
          return true;
        }),
      ).toThrow('predicate boom');
      expect(bounded.hasSettled('a')).toBe(true);
      expect(bounded.hasSettled('b')).toBe(true);

      // Pending capacity check and zero-budget pinning.
      const pinned = new Set<string>(['k-pinned']);
      const zeroBudget = new IdempotencyReservationCache<string>({
        maxSettled: 0,
        maxPending: 1,
        maxPinned: 2,
        isPinned: (key): boolean => pinned.has(key),
      });
      const gate = deferred<string>();
      const p1 = zeroBudget.execute(
        'k-pinned',
        'fp-1',
        (): Promise<string> => gate.promise,
      );
      await expect(
        zeroBudget.execute(
          'k-other',
          'fp-2',
          (): Promise<string> => Promise.resolve('blocked'),
        ),
      ).rejects.toBeInstanceOf(IdempotencyPendingCapacityError);

      gate.resolve('live-run');
      await expect(p1).resolves.toBe('live-run');
      // Even with maxSettled=0, pinned live entry stays retained and enforces conflict.
      expect(zeroBudget.hasSettled('k-pinned')).toBe(true);
      await expect(
        zeroBudget.execute(
          'k-pinned',
          'fp-different',
          (): Promise<string> => Promise.resolve('nope'),
        ),
      ).rejects.toBeInstanceOf(IdempotencyKeyConflictError);

      // Unpinned entry is pruned immediately under maxSettled=0.
      await zeroBudget.execute(
        'k-ephemeral',
        'fp-e',
        (): Promise<string> => Promise.resolve('tmp'),
      );
      expect(zeroBudget.hasSettled('k-ephemeral')).toBe(false);
      pinned.delete('k-pinned');
      expect(zeroBudget.pruneSettled()).toBe(1);
      expect(zeroBudget.hasSettled('k-pinned')).toBe(false);
    });

    it('revalidates key ownership, fingerprint, and maxPending after reentrant isPinned callbacks', async () => {
      let armed = false;
      let triggered = false;
      const innerGate = deferred<string>();
      let innerPromise: Promise<string> | undefined;
      let innerCalls = 0;
      let outerCalls = 0;

      const cache = new IdempotencyReservationCache<string>({
        maxSettled: 2,
        maxPending: 1,
        maxPinned: 2,
        isPinned: (key): boolean => {
          if (armed && key === 'seed' && !triggered) {
            triggered = true;
            innerPromise = cache.execute(
              'target',
              'fp-inner',
              (): Promise<string> => {
                innerCalls += 1;
                return innerGate.promise;
              },
            );
          }
          return false;
        },
      });

      await cache.execute(
        'seed',
        'fp-seed',
        (): Promise<string> => Promise.resolve('seeded'),
      );
      armed = true;

      await expect(
        cache.execute('target', 'fp-outer', (): Promise<string> => {
          outerCalls += 1;
          return Promise.resolve('outer-val');
        }),
      ).rejects.toBeInstanceOf(IdempotencyKeyConflictError);

      expect(triggered).toBe(true);
      expect(outerCalls).toBe(0);
      expect(innerCalls).toBe(1);
      expect(cache.pendingSize).toBe(1);

      innerGate.resolve('inner-val');
      await expect(innerPromise).resolves.toBe('inner-val');
      expect(cache.pendingSize).toBe(0);

      // Reentrant admission of a different key fills maxPending before outer admission completes.
      let armedCap = false;
      let triggeredCap = false;
      const capGate = deferred<string>();
      let capInnerPromise: Promise<string> | undefined;
      let outerCapCalls = 0;
      const capCache = new IdempotencyReservationCache<string>({
        maxSettled: 2,
        maxPending: 1,
        maxPinned: 2,
        isPinned: (key): boolean => {
          if (armedCap && key === 'seed' && !triggeredCap) {
            triggeredCap = true;
            capInnerPromise = capCache.execute(
              'other-key',
              'fp-other',
              (): Promise<string> => capGate.promise,
            );
          }
          return false;
        },
      });
      await capCache.execute(
        'seed',
        'fp-seed',
        (): Promise<string> => Promise.resolve('seeded'),
      );
      armedCap = true;
      await expect(
        capCache.execute('outer-key', 'fp-outer', (): Promise<string> => {
          outerCapCalls += 1;
          return Promise.resolve('should-not-run');
        }),
      ).rejects.toBeInstanceOf(IdempotencyPendingCapacityError);
      expect(triggeredCap).toBe(true);
      expect(outerCapCalls).toBe(0);
      expect(capCache.pendingSize).toBe(1);
      capGate.resolve('other-val');
      await expect(capInnerPromise).resolves.toBe('other-val');
    });

    it('enforces a unified retention ceiling across intermittent pin-check throws', async () => {
      const seenPerKey = new Map<string, number>();
      let flapActive = false;
      let workCalls = 0;
      const cache = new IdempotencyReservationCache<string>({
        maxSettled: 1,
        maxPending: 1,
        maxPinned: 1,
        isPinned: (key): boolean => {
          if (!flapActive) return false;
          const count = (seenPerKey.get(key) ?? 0) + 1;
          seenPerKey.set(key, count);
          // First check per admission throws (prune keeps entry), second returns false (would bypass a second scan).
          if (count % 2 === 1) {
            throw new Error('intermittent pin failure');
          }
          return false;
        },
      });

      await cache.execute(
        'flappy-seed',
        'fp-seed',
        (): Promise<string> => Promise.resolve('v-seed'),
      );
      flapActive = true;

      for (let i = 0; i < 12; i += 1) {
        seenPerKey.clear();
        await expect(
          cache.execute(`flappy-${i}`, `fp-${i}`, (): Promise<string> => {
            workCalls += 1;
            return Promise.resolve(`v-${i}`);
          }),
        ).rejects.toBeInstanceOf(IdempotencyRetentionCapacityError);
        expect(cache.settledSize).toBe(1);
      }
      expect(workCalls).toBe(0);
    });

    it('fails closed when a reentrant isPinned callback mutates pin state or cache mid-scan', async () => {
      // Case 1: Reentrant pruneSettled() after marking an earlier entry live must not evict it.
      const liveKeys = new Set<string>();
      let armedEvict = false;
      let reenteredEvict = false;
      const evictCache = new IdempotencyReservationCache<string>({
        maxSettled: 1,
        maxPending: 2,
        maxPinned: 3,
        isPinned: (key): boolean => {
          if (armedEvict && key === 'k2' && !reenteredEvict) {
            reenteredEvict = true;
            liveKeys.add('k1');
            evictCache.pruneSettled();
          }
          return liveKeys.has(key);
        },
      });

      liveKeys.add('k1');
      await evictCache.execute(
        'k1',
        'fp-k1',
        (): Promise<string> => Promise.resolve('v1'),
      );
      await evictCache.execute(
        'k2',
        'fp-k2',
        (): Promise<string> => Promise.resolve('v2'),
      );
      // Temporarily unpin k1 so outer scan sees k1=false, then k2 callback re-pins k1 and re-enters pruneSettled.
      liveKeys.delete('k1');
      armedEvict = true;
      expect(evictCache.pruneSettled()).toBe(0);
      expect(reenteredEvict).toBe(true);
      expect(evictCache.hasSettled('k1')).toBe(true);
      await expect(
        evictCache.execute(
          'k1',
          'fp-conflict',
          (): Promise<string> => Promise.resolve('bad'),
        ),
      ).rejects.toBeInstanceOf(IdempotencyKeyConflictError);

      // Case 2: Reentrant execute() during isPinned cannot admit 1 pinned + 2 pending under maxPinned: 2.
      const live2 = new Set<string>();
      let armedCap = false;
      let reenteredCap = false;
      const gateB = deferred<string>();
      let promiseB: Promise<string> | undefined;
      let outerACalls = 0;
      const cap2Cache = new IdempotencyReservationCache<string>({
        maxSettled: 2,
        maxPending: 3,
        maxPinned: 2,
        isPinned: (key): boolean => {
          if (armedCap && key === 'k1' && !reenteredCap) {
            reenteredCap = true;
            live2.add('k1');
            promiseB = cap2Cache.execute(
              'b',
              'fp-b',
              (): Promise<string> => gateB.promise,
            );
          }
          return live2.has(key);
        },
      });
      await cap2Cache.execute(
        'k1',
        'fp-k1',
        (): Promise<string> => Promise.resolve('v1'),
      );
      armedCap = true;
      await expect(
        cap2Cache.execute('a', 'fp-a', (): Promise<string> => {
          outerACalls += 1;
          return Promise.resolve('va');
        }),
      ).rejects.toBeInstanceOf(IdempotencyRetentionCapacityError);
      expect(reenteredCap).toBe(true);
      expect(outerACalls).toBe(0);
      expect(cap2Cache.pendingSize).toBe(1);
      gateB.resolve('vb');
      await expect(promiseB).resolves.toBe('vb');
    });
  });
}
