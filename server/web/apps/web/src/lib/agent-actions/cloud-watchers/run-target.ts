import 'server-only';
import { AgentPortError } from '@canopy/agent-actions';
import {
  WorkerPipelineExecutionGetResultSchema,
  WorkerPipelineExecutionListResultSchema,
} from '@canopy/protocol/canopy-core';
import { isUuid } from '@/lib/uuid';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { WebCoreError } from '@/lib/web-core/operations';
import type { WebAgentActionHost } from '../host-context';

const TERMINAL: ReadonlySet<string> = new Set([
  'success',
  'failure',
  'cancelled',
]);

export interface WatchableCloudRun {
  readonly executionId: string;
  readonly pipelineName: string;
}

export interface CloudRunTargetDeps {
  readonly session: (host: WebAgentActionHost) => Promise<WebCoreSession>;
  readonly get: (
    session: WebCoreSession,
    executionId: string,
  ) => Promise<unknown>;
  readonly list: (
    session: WebCoreSession,
    params: { readonly pipelineId?: string; readonly limit: number },
  ) => Promise<unknown>;
}

const DEFAULT_DEPS: CloudRunTargetDeps = {
  session: async (host) =>
    (await import('../agent-core-session')).webAgentCoreSession(host),
  get: async (session, executionId) =>
    (await import('@/lib/web-core/in-process')).callWebCoreOperation(
      session,
      'worker.pipeline.execution.get',
      { executionId, detail: true },
      WorkerPipelineExecutionGetResultSchema,
    ),
  list: async (session, params) =>
    (await import('@/lib/web-core/in-process')).callWebCoreOperation(
      session,
      'worker.pipeline.execution.list',
      params,
      WorkerPipelineExecutionListResultSchema,
    ),
};

function refusal(error: unknown, notFound: () => AgentPortError): unknown {
  if (!(error instanceof WebCoreError)) return error;
  const { kind, message } = error.payload;
  if (kind === 'not_found' || kind === 'permission_denied') return notFound();
  if (
    kind === 'unavailable' ||
    kind === 'capability_unavailable' ||
    kind === 'deadline_exceeded' ||
    kind === 'resource_exhausted'
  )
    return new AgentPortError('surface_unavailable', message, true);
  return new AgentPortError('execution_failed', message);
}

function notWatchable(executionId: string): AgentPortError {
  return new AgentPortError(
    'not_found',
    `No workflow run this chat started has the id ${executionId}.`,
  );
}

export async function readWatchableCloudRun(
  host: WebAgentActionHost,
  executionId: string,
  pipelineId?: string,
  deps: CloudRunTargetDeps = DEFAULT_DEPS,
): Promise<WatchableCloudRun> {
  if (!isUuid(executionId)) throw notWatchable(executionId);
  const session = await deps.session(host);
  let raw: unknown;
  try {
    raw = await deps.get(session, executionId.toLowerCase());
  } catch (error) {
    throw refusal(error, () => notWatchable(executionId));
  }
  const view = WorkerPipelineExecutionGetResultSchema.parse(raw);
  const initiator = view.detail?.initiation.initiator;
  if (
    initiator?.kind !== 'agent' ||
    initiator.chat.projectId !== host.scope.workspaceId ||
    initiator.chat.worktreeId !== host.scope.worktreeId
  )
    throw notWatchable(executionId);
  const { execution } = view;
  if (TERMINAL.has(execution.status))
    throw new AgentPortError(
      'invalid_target',
      `Workflow run ${executionId} already ended (${execution.status}).`,
    );
  if (pipelineId !== undefined && execution.pipelineId !== pipelineId)
    throw new AgentPortError(
      'invalid_target',
      `Workflow run ${executionId} is not a run of workflow ${pipelineId}.`,
    );
  return { executionId: execution.executionId, pipelineName: execution.name };
}

export async function assertLaterCloudRunsWatchable(
  host: WebAgentActionHost,
  pipelineId: string | undefined,
  deps: CloudRunTargetDeps = DEFAULT_DEPS,
): Promise<void> {
  const session = await deps.session(host);
  try {
    await deps.list(session, {
      ...(pipelineId === undefined ? {} : { pipelineId }),
      limit: 1,
    });
  } catch (error) {
    throw refusal(
      error,
      () =>
        new AgentPortError(
          'surface_unavailable',
          'Workflow runs cannot be read here right now.',
          true,
        ),
    );
  }
}
