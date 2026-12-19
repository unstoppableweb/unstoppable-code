import type * as CorePlans from '@canopy/core-runtime/node/plans';
import type * as DaemonPlanReads from '@canopy/core-runtime/node/plans/daemon-plan-reads';
import type * as PlanRecords from '@canopy/core-runtime/plans';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  DetectedPlanClearParamsSchema,
  PlanCommentsRefreshParamsSchema,
  PlanCommentsSaveParamsSchema,
  PlanCreateParamsSchema,
  PlanDeleteParamsSchema,
  PlanRecordWriteParamsSchema,
  PlanUpdateParamsSchema,
} from '@canopy/protocol/canopy-core';
import type * as PlanWriteRoute from '../../lib/daemon-plan-write-route';
import type * as DetectedPlanWriteRoute from '../../lib/daemon-plan-detected-write-route';
import type * as DaemonDetectedPlans from '@canopy/core-runtime/node/plans/daemon-detected-plans';
import { getDataDir } from '../../lib/paths';
import * as resolveWorktree from '../../lib/resolve-worktree';

/**
 * The daemon's tracked-plans writer (CAN-9910) run in process, for goldens
 * with no daemon process: each write crosses as the wire carries it (JSON,
 * then the operation's params schema) and runs the daemon's own writer over
 * main's tracked-plans resolver, so a golden that redirects the resolver
 * redirects the writes too. The writer's modules are loaded apart, so its
 * file lock is its own, as the daemon process's is, and a refusal reaches
 * main as the route rethrows it: its payload, in main's error class.
 *
 *   jest.mock('../lib/daemon-plan-write-route', () =>
 *     jest
 *       .requireActual<typeof InProcessPlanWrites>('./helpers/in-process-plan-writes')
 *       .inProcessPlanWriteRoute(),
 *   );
 */
export function inProcessPlanWriteRoute(
  /** The shared plan's Cloud comment threads a comment refresh reads. */
  pullComments: (remoteId: string) => Promise<unknown> = () =>
    Promise.reject(new Error('No Cloud in this golden.')),
): typeof PlanWriteRoute {
  let daemon!: {
    plans: typeof CorePlans;
    reads: typeof DaemonPlanReads;
    records: typeof PlanRecords;
  };
  jest.isolateModules(() => {
    daemon = {
      plans: jest.requireActual('@canopy/core-runtime/node/plans'),
      reads: jest.requireActual(
        '@canopy/core-runtime/node/plans/daemon-plan-reads',
      ),
      records: jest.requireActual('@canopy/core-runtime/plans'),
    };
  });
  const statePath = ({
    projectId,
    worktreeId,
  }: {
    projectId: string;
    worktreeId: string;
  }): string =>
    resolveWorktree.resolveTrackedPlansFilePath(projectId, worktreeId);
  const writer = daemon.reads.createTrackedPlanWriter({
    statePath,
    // Admitted as the daemon admits a write: the comment merges' custody
    // check runs right before it, and marks that it wrote.
    engineFor: (_admission, check) =>
      daemon.plans.createPlanEngine({
        statePath,
        onContentChange: daemon.records.withContentDerivedFields,
        admit: async (): Promise<() => void> => {
          await check?.();
          return (): void => undefined;
        },
      }),
  });
  async function send<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const payload =
        typeof error === 'object' && error !== null && 'payload' in error
          ? error.payload
          : undefined;
      throw payload === undefined
        ? error
        : new CanopyOperationError(
            payload as CanopyOperationError['payload'],
            error,
          );
    }
  }
  const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
  type Read = Awaited<ReturnType<DaemonPlanReads.SharedCommentsSource['pull']>>;
  /** Kept by a prefetch, for the next refresh of its shared plan. */
  const kept = new Map<string, Promise<Read>>();
  const read = async (remoteId: string): Promise<Read> => {
    const order = daemon.reads.nextCommentRefreshOrder();
    const answer = wire(await pullComments(remoteId));
    return {
      threads: Reflect.get(Object(answer), 'commentThreads'),
      order,
      assertCustody: (): Promise<void> => Promise.resolve(),
    };
  };
  return {
    DAEMON_PLAN_WRITE_PLATFORMS: { darwin: true, linux: true, win32: true },
    createPlanOnDaemon: (params) =>
      send(() => writer.create(PlanCreateParamsSchema.parse(wire(params)))),
    updatePlanOnDaemon: (params) =>
      send(() => writer.update(PlanUpdateParamsSchema.parse(wire(params)))),
    deletePlanOnDaemon: (params) =>
      send(() => writer.delete(PlanDeleteParamsSchema.parse(wire(params)))),
    writePlanRecordOnDaemon: (params) =>
      send(() =>
        writer.recordWrite(PlanRecordWriteParamsSchema.parse(wire(params))),
      ),
    saveCommentsOnDaemon: (params) =>
      send(() =>
        writer.commentsSave(PlanCommentsSaveParamsSchema.parse(wire(params))),
      ),
    refreshCommentsOnDaemon: (params, accountId) =>
      send(() =>
        writer.commentsRefresh(
          PlanCommentsRefreshParamsSchema.parse(wire(params)),
          {
            pull: (remoteId, keep) => {
              // Kept per account, as the daemon keeps them.
              const key = `${accountId ?? ''}\0${remoteId}`;
              if (keep) {
                const pending = read(remoteId);
                kept.set(key, pending);
                pending.catch(() => kept.delete(key));
                return pending;
              }
              const taken = kept.get(key);
              kept.delete(key);
              return taken ?? read(remoteId);
            },
            assertPushCustody: (): Promise<void> => Promise.resolve(),
          },
        ),
      ),
  };
}

/**
 * The daemon's detected-plans clear (CAN-4494) run in process, for goldens
 * with no daemon process: the daemon's own `core.plan.detected.clear` handler
 * over the current data root, with `assertHeld` standing in for its fence's
 * dataCleanup check. A refusal reaches main as the route rethrows it.
 *
 *   jest.mock('../daemon-plan-detected-write-route', () => ({
 *     ...jest.requireActual('../daemon-plan-detected-write-route'),
 *     clearDetectedPlansOnDaemon: jest
 *       .requireActual<typeof InProcessPlanWrites>('../../__tests__/helpers/in-process-plan-writes')
 *       .inProcessDetectedPlanClear((key) => mockAssertHeld(key)),
 *   }));
 */
export function inProcessDetectedPlanClear(
  assertHeld: (key: string) => void,
): typeof DetectedPlanWriteRoute.clearDetectedPlansOnDaemon {
  // Not loaded apart: the clear reads the worktree list through the row
  // source this process installs, as the daemon reads it through its own.
  const daemon = jest.requireActual<typeof DaemonDetectedPlans>(
    '@canopy/core-runtime/node/plans/daemon-detected-plans',
  );
  const unused = (): Promise<never> =>
    Promise.reject(new Error('Only the clear runs in this golden.'));
  type Clear = (
    params: unknown,
    context: unknown,
  ) => Promise<{ removed: boolean }>;
  return async (params) => {
    // Built per call: each golden case has its own data root.
    const module = daemon.createCorePlanDetectedModule({
      dataRoot: getDataDir(),
      writes: { rules: unused, checkout: unused, admit: unused },
      assertDataCleanupHeld: assertHeld,
    });
    const clear = Reflect.get(
      module.handlers.instructions,
      'core.plan.detected.clear',
    ) as Clear;
    try {
      return await clear(
        DetectedPlanClearParamsSchema.parse(JSON.parse(JSON.stringify(params))),
        {
          requestId: 'in-process-detected-clear',
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:plan-detected-writes',
            authorityId: 'golden-daemon',
            interfaceKind: 'desktop',
            grants: ['core.plan.write'],
          },
          metadata: { idempotencyKey: `clear-${Math.random()}` },
          signal: new AbortController().signal,
        },
      );
    } catch (error) {
      // A golden may load the daemon's modules apart, with their own class.
      const payload =
        typeof error === 'object' && error !== null && 'payload' in error
          ? error.payload
          : undefined;
      throw payload === undefined
        ? error
        : new CanopyOperationError(
            payload as CanopyOperationError['payload'],
            error,
          );
    }
  };
}
