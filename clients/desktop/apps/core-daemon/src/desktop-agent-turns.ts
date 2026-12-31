import { canopyUnavailableError } from '@canopy/core-runtime';
import {
  agentRunLaunchUnavailableError,
  controlRevisionStaleError,
  steeringUnavailableError,
  turnRunNotFoundError,
  type TurnExecutionWorker,
  type TurnControlWorker,
} from '@canopy/core-runtime/node/agent/turns';
import {
  WORKER_AGENT_TURN_SESSION_MISSING,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type {
  DaemonAgentTurnBinding,
  DaemonAgentWorker,
} from './agent-host-worker';
import type {
  DaemonChatTurnAttempts,
  DaemonChatTurnRun,
} from './chat-turn-launch';
import { isDaemonChatSplitLockedError } from './chat-turn-split-lock';

import type { DaemonChatTransientRetryHost } from './chat-host-transient-retry';

interface BoundRun {
  readonly run: DaemonChatTurnRun;
  readonly binding: DaemonAgentTurnBinding;
  readonly scope: WorkerAgentTurnScope;
  readonly turnId: string;
}

export function createDesktopAgentTurns(
  worker: Pick<DaemonAgentWorker, 'turns' | 'sessions'>,
  attemptsForHost: () => DaemonChatTurnAttempts | undefined,
  revision: (scope: WorkerAgentTurnScope) => number | null,
  committedMode: (scope: WorkerAgentTurnScope) => Promise<string | null>,
  stopRetry?: DaemonChatTransientRetryHost['stopForwarded'],
): TurnExecutionWorker & TurnControlWorker {
  const invalidate = ({ run, turnId, binding }: BoundRun): void => {
    stopRetry?.(run, turnId, binding.result);
  };
  const owners = new Map<string, BoundRun>();
  const current = (id: string): BoundRun => {
    const owner = owners.get(id);
    if (
      !owner ||
      worker.sessions.live(owner.scope)?.turnRunId !== owner.run.turnRunId
    )
      throw turnRunNotFoundError();
    return owner;
  };
  return {
    run: async (params, signal, sink) => {
      const attempts = attemptsForHost();
      if (!attempts?.launchWorker) throw agentRunLaunchUnavailableError();
      const { turnRunId, scope } = params;
      let owned: BoundRun | undefined;
      try {
        const outcome = await attempts.launchWorker({
          params,
          signal,
          sink,
          bound: (run, binding) => {
            owned = { run, binding, scope, turnId: params.turnId };
            owners.set(turnRunId, owned);
          },
        });
        if (!owned || outcome.disposition !== 'accepted')
          throw agentRunLaunchUnavailableError();
        const result = await owned.binding.result;
        const resumed = params.launch?.session.providerSessionId;
        await attempts.settleRun(
          result.status === 'failed' &&
            result.error.reason === WORKER_AGENT_TURN_SESSION_MISSING &&
            resumed
            ? { ...owned.run, missingSession: resumed }
            : owned.run,
          result.status,
        );
        return { ...result, turnRunId };
      } catch (error) {
        if (!owned && isDaemonChatSplitLockedError(error)) throw error;
        if (owned) {
          owned.binding.revoke();
          throw canopyUnavailableError(
            'The turn outcome could not be confirmed.',
            { kind: 'never' },
          );
        }
        throw agentRunLaunchUnavailableError();
      } finally {
        if (owned && owners.get(turnRunId) === owned) owners.delete(turnRunId);
      }
    },
    control: async ({ turnRunId, control }, signal, markDispatched) => {
      const pending = owners.get(turnRunId);
      if (
        pending &&
        (control.kind === 'stop' || control.kind === 'interrupt') &&
        worker.sessions.live(pending.scope)?.turnRunId !== pending.run.turnRunId
      ) {
        if (control.kind === 'interrupt') {
          pending.binding.revoke();
          invalidate(pending);
          return { kind: 'interrupt' };
        }
        if (
          control.fence !== undefined ||
          control.userMessageId !== pending.turnId
        )
          return { kind: 'stop', outcome: 'turn_not_active' };
        pending.binding.revoke();
        invalidate(pending);
        return { kind: 'stop', outcome: 'stop_requested' };
      }
      const owner = current(turnRunId);
      if (control.kind === 'approvalMode') {
        if (revision(owner.scope) !== control.authorityRevision)
          throw controlRevisionStaleError();
        if ((await committedMode(owner.scope)) !== control.mode)
          throw controlRevisionStaleError();
        if (revision(owner.scope) !== control.authorityRevision)
          throw controlRevisionStaleError();
      }
      const result = await worker.turns.control(
        { turnRunId: owner.run.turnRunId, control },
        signal,
        markDispatched,
      );
      if (
        result.kind === 'interrupt' ||
        (result.kind === 'stop' && result.outcome === 'stop_requested')
      )
        invalidate(owner);
      return result;
    },
    steer: async (params, signal) => {
      const owner = current(params.turnRunId);
      const attempts = attemptsForHost();
      if (!worker.turns.steer || !attempts) throw steeringUnavailableError();
      if (attempts.ownerAtSend) throw steeringUnavailableError();
      return worker.turns.steer(
        { ...params, turnRunId: owner.run.turnRunId },
        signal,
      );
    },
  };
}
