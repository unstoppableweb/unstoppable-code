import {
  CanopyClientError,
  runAgentHostWrite,
  type AgentHostWriteAttempt,
} from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime';
import type {
  CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS,
  CanopySchemaInput,
  CanopySchemaOutput,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from './electron-daemon-host';

type WorkflowArchiveDefinition =
  (typeof CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS)['core.chat.scope.workflowArchive'];
export type WorkflowArchiveParams = CanopySchemaInput<
  WorkflowArchiveDefinition['params']
>;
export type WorkflowArchiveResult = CanopySchemaOutput<
  WorkflowArchiveDefinition['result']
>;

export type DaemonWorkflowArchive = (
  params: WorkflowArchiveParams,
  attempt: AgentHostWriteAttempt,
) => Promise<WorkflowArchiveResult>;

export interface WorkflowArchiveRouteOptions {
  readonly session: () => Promise<Pick<ElectronDaemonClient, 'instruction'>>;
  readonly workflowArchive?: DaemonWorkflowArchive;
}

export interface WorkflowArchiveRoute {
  send(params: WorkflowArchiveParams): Promise<WorkflowArchiveResult>;
}

export function createWorkflowArchiveRoute(
  options: WorkflowArchiveRouteOptions,
): WorkflowArchiveRoute {
  const daemon: DaemonWorkflowArchive =
    options.workflowArchive ??
    (async (params, attempt): Promise<WorkflowArchiveResult> => {
      const client = await options.session();
      attempt.markReached();
      attempt.markDispatched();
      return client.instruction('core.chat.scope.workflowArchive', params);
    });
  const sendOnce = async (
    params: WorkflowArchiveParams,
  ): Promise<WorkflowArchiveResult> => {
    try {
      return await runAgentHostWrite({
        operation: 'core.chat.scope.workflowArchive',
        daemon: (attempt) => daemon(params, attempt),
      });
    } catch (error) {
      if (error instanceof CanopyOutcomeUnknownError) throw error;
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }
  };
  return {
    send: async (params) => {
      try {
        return await sendOnce(params);
      } catch (error) {
        if (!(error instanceof CanopyOutcomeUnknownError)) throw error;
        try {
          return await sendOnce(params);
        } catch {
          throw error;
        }
      }
    },
  };
}
