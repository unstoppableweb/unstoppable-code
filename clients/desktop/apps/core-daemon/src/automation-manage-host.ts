import { randomUUID } from 'node:crypto';
import type {
  AutomationManageHost,
  AutomationManageOwnerRequest,
} from '@canopy/core-runtime/node/automation/module';
import {
  liveNonDaemonPeers,
  type ScheduleCustodyPeer,
} from '@canopy/core-runtime/node/automation/occurrences';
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
const REMOTE_CALLER_REVISION = 3;
const LIST_DEADLINE_MS = 120_000;
const WRITE_DEADLINE_MS = 15 * 60_000;

export function createAutomationManageHost(
  owner: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>,
  deadlines: { readonly listMs?: number; readonly writeMs?: number } = {},
  schedulePeers?: () => Promise<readonly ScheduleCustodyPeer[] | null>,
): AutomationManageHost {
  return {
    presence() {
      if (!owner.ownerSubscribed()) return 'detached';
      return owner.broker.servesOwner(ACTION, REMOTE_CALLER_REVISION)
        ? 'attached'
        : 'unserved';
    },
    async peerHeld() {
      if (!schedulePeers) return true;
      const peers = await schedulePeers().catch(() => null);
      return liveNonDaemonPeers(peers).length > 0;
    },
    async raise(request: AutomationManageOwnerRequest, signal: AbortSignal) {
      if (
        !owner.ownerSubscribed() ||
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
