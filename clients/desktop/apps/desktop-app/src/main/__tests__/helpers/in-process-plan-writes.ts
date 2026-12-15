import type * as CorePlans from '@canopy/core-runtime/node/plans';
import type * as DaemonPlanReads from '@canopy/core-runtime/node/plans/daemon-plan-reads';
import type * as PlanRecords from '@canopy/core-runtime/plans';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  PlanCreateParamsSchema,
  PlanDeleteParamsSchema,
  PlanRecordWriteParamsSchema,
  PlanUpdateParamsSchema,
} from '@canopy/protocol/canopy-core';
import type * as PlanWriteRoute from '../../lib/daemon-plan-write-route';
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
export function inProcessPlanWriteRoute(): typeof PlanWriteRoute {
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
    engineFor: () =>
      daemon.plans.createPlanEngine({
        statePath,
        onContentChange: daemon.records.withContentDerivedFields,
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
  };
}
