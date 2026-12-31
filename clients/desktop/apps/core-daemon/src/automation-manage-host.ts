import { randomUUID } from 'node:crypto';
import type {
  AutomationManageHost,
  AutomationManageOwnerRequest,
} from '@canopy/core-runtime/node/automation/module';
import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import {
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  workerPipelineOwnerRequestRevision,
} from '@canopy/protocol/canopy-core';

const AUTOMATION_OWNER_SCOPE = 'core:automation';
const ACTION = 'owner.automation.manage';
/**
 * A list reads the owner's schedules and their workflow targets, and waits
 * behind main's mutation queue only when its cache must reload.
 */
const LIST_DEADLINE_MS = 120_000;
/**
 * A write waits as long as the page always did: Run now answers once its run
 * started, which can include preparing a worktree and an If command, and a
 * move chains cloud calls. Past this the page sees a failure while main may
 * still finish the change, so it must outlast those.
 */
const WRITE_DEADLINE_MS = 15 * 60_000;

/**
 * CAN-9910 (W611): Electron main, over the daemon's one owner channel,
 * answers the Automations page requests the daemon admitted against its
 * store (`owner.automation.manage`, scope `core:automation`). No owner, one
 * that does not serve the action, or one that leaves or misses its deadline
 * answers `null`: the daemon fails the call closed and nothing runs
 * anywhere else. An owner failure throws.
 */
export function createAutomationManageHost(
  owner: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>,
  deadlines: { readonly listMs?: number; readonly writeMs?: number } = {},
): AutomationManageHost {
  return {
    async raise(request: AutomationManageOwnerRequest, signal: AbortSignal) {
      if (
        !owner.ownerSubscribed() ||
        // An install or review approval (CAN-9910 W622) needs an owner
        // serving manage revision 2; an older one never receives it.
        !owner.broker.servesOwner(
          ACTION,
          workerPipelineOwnerRequestRevision(request) ??
            WORKER_PIPELINE_OWNER_SERVED_REVISIONS[ACTION],
        )
      )
        return null;
      const deadlineMs =
        request.request.op === 'list'
          ? (deadlines.listMs ?? LIST_DEADLINE_MS)
          : (deadlines.writeMs ?? WRITE_DEADLINE_MS);
      const deadline = AbortSignal.timeout(deadlineMs);
      let settlement: Awaited<
        ReturnType<PipelineOwnerChannel['broker']['raiseOwner']>
      >;
      try {
        settlement = await owner.broker.raiseOwner(
          {
            requestId: randomUUID(),
            executionId: AUTOMATION_OWNER_SCOPE,
            jobId: '_run',
            stepId: '_run',
            childExecutionId: null,
            attempt: 0,
            iteration: 0,
            owner: null,
            deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
            request,
          },
          AbortSignal.any([signal, deadline]),
        );
      } catch (error) {
        // The caller's own cancel stays a cancel.
        if (signal.aborted) throw error;
        if (
          error instanceof PipelineHostUnavailableError ||
          !owner.ownerSubscribed() ||
          deadline.aborted
        )
          return null;
        throw error;
      }
      const { result } = settlement;
      if (
        result.status !== 'owner' ||
        result.value.kind !== 'automation.manage'
      )
        throw new Error(
          result.status === 'failure' && result.message
            ? result.message
            : `Desktop owner failed request ${ACTION}.`,
        );
      return result.value.response;
    },
  };
}
