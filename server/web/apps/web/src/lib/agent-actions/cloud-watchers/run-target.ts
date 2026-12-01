// ---------------------------------------------------------------------------
// The cloud runs a cloud chat may watch (CAN-6339, plan CP-41): one its own
// task started with pipeline.run, read through `worker.pipeline.execution.get`
// as the chat owner's web core session, behind the dispatcher's gates, or the
// ones its task starts later (CAN-6391, plan CP-49).
// ---------------------------------------------------------------------------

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

/** What arming reads of a run. */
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
  /** One page of the runs the owner reads. */
  readonly list: (
    session: WebCoreSession,
    params: { readonly pipelineId?: string; readonly limit: number },
  ) => Promise<unknown>;
}

// Loaded lazily, as the pipelines port loads them: the web core's handlers
// load the whole server graph.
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

/** A web core refusal as the port's; `notFound` for a run it hides. */
function refusal(error: unknown, notFound: () => AgentPortError): unknown {
  if (!(error instanceof WebCoreError)) return error;
  const { kind, message } = error.payload;
  if (kind === 'not_found' || kind === 'permission_denied') return notFound();
  // Nothing was armed, and cloud runs may be served again (a rollout flag
  // turned back on): the caller may retry.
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

/**
 * The run, once it is one the calling chat's task started (its agent
 * initiator names this project and task) and it has not ended. Any other
 * run, including one the owner may not read, is `not_found`; one that
 * already ended, or that is not a run of `pipelineId` when it is given, is
 * `invalid_target`.
 */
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

/**
 * Refuse a watcher on the runs the calling chat starts later (CAN-6391)
 * when the owner's web core does not serve cloud runs now, by reading one
 * row of them, as a run watcher is refused when its run cannot be read.
 */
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
