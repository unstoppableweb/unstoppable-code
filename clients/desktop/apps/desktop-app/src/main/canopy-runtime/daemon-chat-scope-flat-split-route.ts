import { randomUUID } from 'node:crypto';
import {
  CanopyClientError,
  runAgentHostWrite,
  type AgentHostWriteAttempt,
} from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type {
  CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS,
  CanopySchemaInput,
  CanopySchemaOutput,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from './electron-daemon-host';

type FlatSplitDefinition =
  (typeof CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS)['core.chat.scope.flatSplit'];
export type FlatSplitParams = CanopySchemaInput<FlatSplitDefinition['params']>;
export type FlatSplitResult = CanopySchemaOutput<FlatSplitDefinition['result']>;
type FlatSplitCopied = Extract<FlatSplitResult, { outcome: 'copied' }>;
type FlatSplitRetired = Extract<FlatSplitResult, { outcome: 'retired' }>;

export interface FlatSplitRouteOptions {
  readonly route: () => AgentHostRoute;
  readonly session: () => Promise<Pick<ElectronDaemonClient, 'instruction'>>;
}

export interface FlatSplitRoute {
  isDaemon(): boolean;
  copy(
    projectId: string,
    inUseChatIds: readonly string[],
  ): Promise<FlatSplitCopied>;
  retire(
    projectId: string,
    inUseChatIds: readonly string[],
  ): Promise<FlatSplitRetired>;
}

function wrongStep(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'internal',
    message: 'The background service answered another step of the chat split.',
    retry: { kind: 'never' },
  });
}

export function createFlatSplitRoute(
  options: FlatSplitRouteOptions,
): FlatSplitRoute {
  const daemon = async (
    params: FlatSplitParams,
    attempt: AgentHostWriteAttempt,
  ): Promise<FlatSplitResult> => {
    const client = await options.session();
    attempt.markReached();
    attempt.markDispatched();
    return client.instruction('core.chat.scope.flatSplit', params);
  };
  const sendOnce = async (
    params: FlatSplitParams,
  ): Promise<FlatSplitResult> => {
    try {
      return await runAgentHostWrite({
        operation: 'core.chat.scope.flatSplit',
        daemon: (attempt) => daemon(params, attempt),
      });
    } catch (error) {
      if (error instanceof CanopyOutcomeUnknownError) throw error;
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }
  };
  const send = async (
    projectId: string,
    step: FlatSplitParams['step'],
    inUseChatIds: readonly string[],
  ): Promise<FlatSplitResult> => {
    const params: FlatSplitParams = {
      projectId,
      step,
      ...(inUseChatIds.length > 0 && { inUseChatIds: [...inUseChatIds] }),
      _meta: { idempotencyKey: randomUUID() },
    };
    try {
      return await sendOnce(params);
    } catch (error) {
      if (!(error instanceof CanopyOutcomeUnknownError)) throw error;
      return sendOnce(params);
    }
  };
  return {
    isDaemon: () => options.route() === 'daemon',
    copy: async (projectId, inUseChatIds) => {
      const result = await send(projectId, 'copy', inUseChatIds);
      if (result.outcome !== 'copied') throw wrongStep();
      return result;
    },
    retire: async (projectId, inUseChatIds) => {
      const result = await send(projectId, 'retire', inUseChatIds);
      if (result.outcome !== 'retired') throw wrongStep();
      return result;
    },
  };
}
