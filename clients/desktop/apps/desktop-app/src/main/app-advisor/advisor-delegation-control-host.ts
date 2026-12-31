import { CanopyClientError } from '@canopy/core-client';
import { CoreOperationCancelParamsSchema } from '@canopy/protocol/canopy-core';
import type {
  AgentDelegationError,
  AgentDelegationResult,
} from '@canopy/protocol/delegation';
import {
  isDaemonControlFallback,
  mapStopErrorMessage,
} from '../canopy-runtime/core-managed-delegation-adapter';
import {
  selectDaemonDelegationControl,
  stopAllDelegationsForDispatcher,
  stopDelegationForDispatcher,
} from '../canopy-runtime/daemon-delegation-control-route';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import {
  NO_SUCH_DELEGATION,
  type AdvisorDelegationControlHost,
} from './advisor-delegation-control';

function daemonStopError(error: unknown): AgentDelegationError {
  if (daemonUnreachableReason(error) !== null)
    return {
      code: 'runtime_error',
      message:
        "Couldn't confirm the stop: the background service isn't answering. Try again.",
      retryable: true,
    };
  const payload = error instanceof CanopyClientError ? error.payload : null;
  return {
    code:
      payload?.kind === 'invalid_argument'
        ? 'invalid_request'
        : payload?.code === 'core.managedDelegation.parentUnavailable' ||
            payload?.code === 'core.managedDelegation.notFound'
          ? 'parent_unavailable'
          : 'runtime_error',
    message: mapStopErrorMessage(error, "Couldn't stop the delegation."),
    retryable: payload !== null && payload.retry.kind !== 'never',
  };
}

async function askDaemon<T>(
  stop: () => Promise<T>,
): Promise<AgentDelegationResult<T> | null> {
  if (!selectDaemonDelegationControl()) return null;
  try {
    return { ok: true, value: await stop() };
  } catch (error) {
    if (
      daemonUnreachableReason(error) === null &&
      isDaemonControlFallback(error)
    )
      return null;
    return { ok: false, error: daemonStopError(error) };
  }
}

export function mainAdvisorDelegationControlHost(options: {
  chatId: string;
}): AdvisorDelegationControlHost {
  return {
    stopInDaemon: async (target, delegationId) => {
      const answer = await askDaemon(async () => {
        const { accepted } = await stopDelegationForDispatcher(
          target,
          delegationId,
        );
        if (!accepted) throw new Error('The stop was not accepted.');
      });
      return answer?.ok === false &&
        answer.error.code === 'parent_unavailable' &&
        !answer.error.retryable
        ? { ok: false, error: { ...answer.error, message: NO_SUCH_DELEGATION } }
        : answer;
    },
    inspect: async (target, delegationId) => {
      const { inspectManagedDelegationForUser } =
        await import('../agents/delegation/service');
      return inspectManagedDelegationForUser(target, delegationId);
    },
    findLiveRun: (delegationId, runGeneration) =>
      getActiveDesktopRuntime().subagentRuns.findLive(
        delegationId,
        runGeneration,
      )?.operationId ?? null,
    isSubagentRun: (operationId) =>
      getActiveDesktopRuntime().subagentRuns.isSubagentRun(operationId),
    cancelOperation: async (operationId) => {
      await getActiveDesktopRuntime().instruction(
        'core.operation.cancel',
        CoreOperationCancelParamsSchema.parse({
          operationId,
          reason: 'Stopped by App Advisor',
        }),
        {
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: `agent-action:${options.chatId}`,
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            interfaceKind: 'mcp',
            grants: ['core.operation.cancel'],
          },
        },
      );
    },
    stopWithoutRun: async (target, delegationId) => {
      const { stopManagedDelegationForUser } =
        await import('../agents/delegation/service');
      return stopManagedDelegationForUser(target, delegationId);
    },
    stopAll: async (target, stopRoot) => {
      const answer = await askDaemon(() =>
        stopAllDelegationsForDispatcher(target),
      );
      if (answer) return answer;
      const { stopAllManagedDelegationsForUser } =
        await import('../agents/delegation/service');
      return stopAllManagedDelegationsForUser(target, { stopRoot });
    },
  };
}
