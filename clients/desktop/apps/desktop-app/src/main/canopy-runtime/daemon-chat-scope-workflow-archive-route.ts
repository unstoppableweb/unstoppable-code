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

/*
 * CAN-6995 (boss ruling, push 12): `core.chat.scope.workflowArchive`, the
 * workflow assistant Library archive, sent when Electron main composes no
 * chat state service. Its caller (ipc/pipeline-editor.ts) hands in the chat
 * scope route's decision, resolveChatScopeRoute (DAEMON_CHAT_SCOPE_PLATFORMS:
 * darwin, linux, win32, then selectAgentHostRoute), and the scope route's
 * proven-peer session under the existing core.chat.host grant, so this module
 * imports no main module that writes daemon-owned storage. Under
 * `in_process` the pipeline editor keeps
 * ChatStateService.copyWorkflowLibraryArchive; under the daemon route it never
 * falls back to main.
 */

type WorkflowArchiveDefinition =
  (typeof CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS)['core.chat.scope.workflowArchive'];
export type WorkflowArchiveParams = CanopySchemaInput<
  WorkflowArchiveDefinition['params']
>;
export type WorkflowArchiveResult = CanopySchemaOutput<
  WorkflowArchiveDefinition['result']
>;

/** `core.chat.scope.workflowArchive`'s daemon side; tests inject it. */
export type DaemonWorkflowArchive = (
  params: WorkflowArchiveParams,
  attempt: AgentHostWriteAttempt,
) => Promise<WorkflowArchiveResult>;

export interface WorkflowArchiveRouteOptions {
  /** The chat scope route's decision (resolveChatScopeRoute). */
  readonly route: () => AgentHostRoute;
  /** The chat scope route's proven-peer session (daemonSession). */
  readonly session: () => Promise<Pick<ElectronDaemonClient, 'instruction'>>;
  /** Replaces the instruction on that session; tests inject it. */
  readonly workflowArchive?: DaemonWorkflowArchive;
}

export interface WorkflowArchiveRoute {
  /** Whether the daemon hosts the archive on this platform and build. */
  isDaemon(): boolean;
  /**
   * One plan or apply under the caller's key. A lost reply is retried once
   * under that key; a failed retry leaves the outcome unknown.
   */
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
    isDaemon: () => options.route() === 'daemon',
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
