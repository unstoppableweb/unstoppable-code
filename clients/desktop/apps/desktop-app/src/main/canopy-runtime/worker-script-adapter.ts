import type {
  ScriptExecutionObserver,
  ScriptExecutionWorker,
  WorkerScriptHandlers,
} from '@canopy/core-runtime/node/script/execution';
import { randomUUID } from 'node:crypto';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import {
  createWorkerScriptHandlers,
  idempotencyKeyReusedError,
} from '@canopy/core-runtime/node/script/execution';
import { recordScriptStopRoute } from '@canopy/desktop-shared/node/work-counters';
import type {
  CanopyCallerDescriptor,
  WorkerScriptExecutionClearResult,
  WorkerScriptExecutionStopResult,
  WorkerScriptScope,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from './electron-daemon-host';
import type { forDaemonScriptScope } from '../lib/daemon-script-read-route';
import { recordDaemonRoute } from './daemon-route-telemetry';
import {
  currentDaemonScriptRoute,
  isDaemonScriptRunEligible,
  isDaemonScriptStopPlatform,
} from '../lib/daemon-script-route-context';

function hostPlatform(): ReturnType<typeof hostPlatformOperatingSystem> | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/*
 * Registers `worker.script.*` on the desktop dispatcher (CAN-4143) over this
 * process's local worker script execution. The worker and its host load on
 * the first script call, because the host modules import back into the
 * runtime. A renderer run the `script:run` handler routed runs in the daemon
 * instead (CAN-5087).
 */

export interface WorkerScriptAdapter extends WorkerScriptHandlers {
  /** The worker's in-process observation of a run, for core script runs. */
  observe(
    executionId: string,
    observer: ScriptExecutionObserver,
  ): Promise<() => void>;
}

export function createWorkerScriptAdapter(
  load: () => Promise<ScriptExecutionWorker> = async () =>
    (await import('../lib/script-runner')).desktopScriptWorker,
): WorkerScriptAdapter {
  let loading: Promise<WorkerScriptHandlers> | undefined;
  let worker: Promise<ScriptExecutionWorker> | undefined;
  const loadWorker = (): Promise<ScriptExecutionWorker> => (worker ??= load());
  const handlers = (): Promise<WorkerScriptHandlers> =>
    (loading ??= loadWorker().then(createWorkerScriptHandlers));
  // One replay for a clear on either route: the daemon and this process keep
  // separate outcomes, so a retry after the route changes would miss its own.
  // A rejection is not kept, so a retry sends the same key again.
  const clears = new KeyedOutcomes<WorkerScriptExecutionClearResult>({
    reusedError: idempotencyKeyReusedError,
    forget: (): boolean => true,
  });
  // A served Stop leaves the run no longer orphaned, so a repeat with the same
  // key would route to this process; it replays the first outcome instead.
  // A rejection is not kept, so a retry sends the same key again.
  const stops = new KeyedOutcomes<WorkerScriptExecutionStopResult>({
    reusedError: idempotencyKeyReusedError,
    forget: (): boolean => true,
  });
  const runRead = async <T>(
    op: 'get' | 'list' | 'groupMembers',
    scope: WorkerScriptScope,
    caller: CanopyCallerDescriptor,
    daemon: (
      session: ElectronDaemonClient,
      forScope: typeof forDaemonScriptScope,
    ) => Promise<T>,
    local: (queries: WorkerScriptHandlers['queries']) => Promise<T> | T,
  ): Promise<T> => {
    const reads = await import('../lib/daemon-script-read-route');
    return reads.readScriptRunsInDaemon(
      op,
      scope,
      caller,
      (session) => daemon(session, reads.forDaemonScriptScope),
      async () => local((await handlers()).queries),
    );
  };
  return {
    queries: {
      // The daemon reads the same run logs, never signalling a run's process
      // as it reads (CAN-7663).
      'worker.script.execution.get': (params, context) =>
        runRead(
          'get',
          params.scope,
          context.caller,
          (session, forScope) =>
            session.query('worker.script.execution.get', forScope(params), {
              signal: context.signal,
            }),
          (queries) => queries['worker.script.execution.get'](params, context),
        ),
      'worker.script.execution.list': (params, context) =>
        runRead(
          'list',
          params.scope,
          context.caller,
          (session, forScope) =>
            session.query('worker.script.execution.list', forScope(params), {
              signal: context.signal,
            }),
          (queries) => queries['worker.script.execution.list'](params, context),
        ),
      // Read from the shared run logs and the host's process table, so the
      // daemon answers it on a selected host (CAN-7663).
      'worker.script.execution.groupMembers': (params, context) =>
        runRead(
          'groupMembers',
          params.scope,
          context.caller,
          (session, forScope) =>
            session.query(
              'worker.script.execution.groupMembers',
              forScope(params),
              { signal: context.signal },
            ),
          (queries) =>
            queries['worker.script.execution.groupMembers'](params, context),
        ),
    },
    instructions: {
      // The daemon branch needs no keyed replay: LocalWorkerExecution never
      // sends a dispatch twice, and a lost reply is resolved through the
      // executor receipt of this handler's result.
      'worker.script.execute': async (params, context) => {
        const route = currentDaemonScriptRoute();
        const runEligible = isDaemonScriptRunEligible(params);
        if (route !== undefined && !runEligible)
          recordDaemonRoute('scripts', 'run_kind');
        if (route !== undefined && runEligible && route.claim()) {
          const daemon = await import('../lib/daemon-script-route');
          const { result, servedByDaemon } = await daemon.executeScriptInDaemon(
            {
              params,
              signal: context.signal,
              worker: await loadWorker(),
            },
          );
          if (servedByDaemon) route.servedByDaemon();
          return result;
        }
        return (await handlers()).instructions['worker.script.execute'](
          params,
          context,
        );
      },
      'worker.script.execution.cancel': async (params, context) =>
        (await handlers()).instructions['worker.script.execution.cancel'](
          params,
          context,
        ),
      // Electron main and the daemon change the same run logs under one lock
      // (CAN-5087, CAN-5839), so the daemon clears on a selected host (CAN-7663).
      'worker.script.execution.clear': (params, context) =>
        clears.run(context, params, async () => {
          const writes = await import('../lib/daemon-script-write-route');
          return writes.clearScriptRunInDaemon(
            params,
            context.caller,
            writes.forwardedClearKey(
              context.caller.principalId,
              context.metadata.idempotencyKey ?? randomUUID(),
            ),
            async () =>
              (await handlers()).instructions['worker.script.execution.clear'](
                params,
                context,
              ),
          );
        }),
      // This read only routes; each host refuses a run it may not end.
      'worker.script.execution.stop': (params, context) =>
        stops.run(context, params, async () => {
          if (isDaemonScriptStopPlatform(hostPlatform())) {
            const spawner = await (await loadWorker())
              .orphanSpawner(params)
              .catch(() => null);
            if (spawner === 'daemon') {
              const daemon = await import('../lib/daemon-script-route');
              return daemon.stopScriptInDaemon(
                params,
                context.metadata.idempotencyKey ?? randomUUID(),
              );
            }
          }
          recordScriptStopRoute('direct');
          return (await handlers()).instructions[
            'worker.script.execution.stop'
          ](params, context);
        }),
    },
    observe: async (executionId, observer) =>
      (await loadWorker()).observe(executionId, observer),
  };
}
