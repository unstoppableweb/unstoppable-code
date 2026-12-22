import { corePipelineExecutionSourceUnavailableError } from '@canopy/core-runtime/node/pipeline';
import { CanopyOperationError } from '@canopy/core-runtime';
import type {
  CorePipelineAdvisorGetResult,
  CorePipelineAdvisorListResult,
  CorePipelineExecutionGetResult,
  CorePipelineExecutionListParams,
  CorePipelineExecutionListResult,
  CorePipelineExecutionLogLocator,
  CorePipelineExecutionLogReadResult,
  CorePipelineExecutionReportKind,
  CorePipelineExecutionReportReadResult,
  CorePipelineExecutionQueuedListParams,
  CorePipelineExecutionQueuedListResult,
  CorePipelineHistoryGetParams,
  CorePipelineHistoryGetResult,
  CorePipelineWorktreeExecutionListParams,
  CorePipelineWorktreeExecutionListResult,
  CorePipelineWorktreeExecutionGetParams,
  CorePipelineWorktreeExecutionGetResult,
  CorePipelineWorktreeListParams,
  CorePipelineWorktreeListResult,
  CorePipelineWorktreeGetResult,
} from '@canopy/protocol/canopy-core';
import {
  isPipelineExecutionNotFound,
  pipelineExecutionErrorCode,
  runQueryOnDaemon,
} from './daemon-pipeline-execution-session-route';

export {
  DAEMON_PIPELINE_EXECUTION_PLATFORMS,
  DAEMON_PIPELINE_EXECUTION_WRITE_PLATFORMS,
  selectDaemonPipelineExecutionRoute,
  stopDaemonPipelineExecutionRoute,
  withPipelineExecutionVisibilityWrite,
  setPipelineExecutionHiddenInDaemon,
  reconcilePendingPipelineExecutionVisibilityInDaemon,
} from './daemon-pipeline-execution-session-route';

function requirePipelineRead<T>(
  result: { served: true; data: T } | { served: false },
): T {
  if (!result.served) {
    throw corePipelineExecutionSourceUnavailableError();
  }
  return result.data;
}

export async function getPipelineAdvisorInDaemon(
  executionId: string,
  options?: { readonly signal?: AbortSignal },
): Promise<CorePipelineAdvisorGetResult> {
  return requirePipelineRead(
    await runQueryOnDaemon('core.pipeline.execution.advisor.get', (session) =>
      options?.signal
        ? session.query(
            'core.pipeline.execution.advisor.get',
            { executionId },
            { signal: options.signal },
          )
        : session.query('core.pipeline.execution.advisor.get', { executionId }),
    ),
  );
}

export async function listPipelineAdvisorsInDaemon(
  executionIds?: string[],
): Promise<CorePipelineAdvisorListResult> {
  return requirePipelineRead(
    await runQueryOnDaemon('core.pipeline.execution.advisor.list', (session) =>
      session.query(
        'core.pipeline.execution.advisor.list',
        executionIds ? { executionIds } : {},
      ),
    ),
  );
}

export async function getPipelineExecutionInDaemon(
  executionId: string,
): Promise<
  | { readonly served: true; readonly data: CorePipelineExecutionGetResult }
  | { readonly served: false }
> {
  return runQueryOnDaemon('core.pipeline.execution.get', (session) =>
    session.query('core.pipeline.execution.get', { executionId }),
  );
}

export async function listPipelineExecutionSummariesInDaemon(
  params: CorePipelineExecutionListParams = {},
): Promise<
  | { readonly served: true; readonly data: CorePipelineExecutionListResult }
  | { readonly served: false }
> {
  return runQueryOnDaemon('core.pipeline.execution.list', (session) =>
    session.query('core.pipeline.execution.list', params),
  );
}

export async function readPipelineReportFileInDaemon(
  executionId: string,
  kind: CorePipelineExecutionReportKind,
): Promise<
  | {
      readonly served: true;
      readonly data: CorePipelineExecutionReportReadResult;
    }
  | {
      readonly served: true;
      readonly error: string;
      readonly code?: string;
    }
  | { readonly served: false }
> {
  try {
    return await runQueryOnDaemon(
      'core.pipeline.execution.report.read',
      (session) =>
        session.query('core.pipeline.execution.report.read', {
          executionId,
          kind,
        }),
    );
  } catch (error) {
    if (error instanceof CanopyOperationError) {
      const code = pipelineExecutionErrorCode(error);
      if (
        code === 'core.pipeline.executionNotFound' ||
        code === 'core.pipeline.reportNotFound' ||
        code === 'core.pipeline.invalidReportPath'
      ) {
        return { served: true, error: error.payload.message, code };
      }
    }
    throw error;
  }
}

export async function readPipelineStepLogInDaemon(
  locator: CorePipelineExecutionLogLocator,
  format?: 'lines' | 'text',
): Promise<
  | { readonly served: true; readonly data: CorePipelineExecutionLogReadResult }
  | { readonly served: false }
> {
  return runQueryOnDaemon('core.pipeline.execution.log.read', (session) =>
    session.query('core.pipeline.execution.log.read', {
      locator,
      ...(format !== undefined ? { format } : {}),
    }),
  );
}

export async function getWorktreePipelineInDaemon(params: {
  readonly projectId: string;
  readonly worktreeId?: string;
  readonly pipelineId: string;
}): Promise<
  | {
      readonly served: true;
      readonly found: true;
      readonly data: CorePipelineWorktreeGetResult;
    }
  | { readonly served: true; readonly found: false }
  | { readonly served: false }
> {
  try {
    const result = await runQueryOnDaemon(
      'core.pipeline.worktree.get',
      (session) => session.query('core.pipeline.worktree.get', params),
    );
    return result.served
      ? { served: true, found: true, data: result.data }
      : { served: false };
  } catch (error) {
    if (isPipelineExecutionNotFound(error)) {
      return { served: true, found: false };
    }
    throw error;
  }
}

export async function listQueuedPipelineExecutionsInDaemon(
  params: CorePipelineExecutionQueuedListParams,
): Promise<
  | {
      readonly served: true;
      readonly data: CorePipelineExecutionQueuedListResult;
    }
  | { readonly served: false }
> {
  return runQueryOnDaemon('core.pipeline.execution.queued.list', (session) =>
    session.query('core.pipeline.execution.queued.list', params),
  );
}

/**
 * CAN-9910 W623: `pipelines:list-queued-executions` on core-daemon, which
 * writes the hook queue and lists only the entries its ledger still holds as
 * queued. Fail closed: an unserved session is a typed refusal, never a list
 * read from main.
 */
export async function listQueuedPipelineExecutions(): Promise<
  CorePipelineExecutionQueuedListResult['entries']
> {
  return requirePipelineRead(await listQueuedPipelineExecutionsInDaemon({}))
    .entries;
}

export async function getPipelineHistoryInDaemon(
  params: CorePipelineHistoryGetParams,
): Promise<
  | { readonly served: true; readonly data: CorePipelineHistoryGetResult }
  | { readonly served: false }
> {
  return runQueryOnDaemon('core.pipeline.history.get', (session) =>
    session.query('core.pipeline.history.get', params),
  );
}

export async function listWorktreePipelineExecutionsInDaemon(
  params: CorePipelineWorktreeExecutionListParams,
): Promise<
  | {
      readonly served: true;
      readonly data: CorePipelineWorktreeExecutionListResult;
    }
  | { readonly served: false }
> {
  return runQueryOnDaemon('core.pipeline.worktree.execution.list', (session) =>
    session.query('core.pipeline.worktree.execution.list', params),
  );
}

export async function getWorktreePipelineExecutionInDaemon(
  params: CorePipelineWorktreeExecutionGetParams,
): Promise<
  | {
      readonly served: true;
      readonly data: CorePipelineWorktreeExecutionGetResult;
    }
  | { readonly served: false }
> {
  return runQueryOnDaemon('core.pipeline.worktree.execution.get', (session) =>
    session.query('core.pipeline.worktree.execution.get', params),
  );
}

export async function listWorktreePipelinesInDaemon(
  params: CorePipelineWorktreeListParams,
): Promise<
  | { readonly served: true; readonly data: CorePipelineWorktreeListResult }
  | { readonly served: false }
> {
  return runQueryOnDaemon('core.pipeline.worktree.list', (session) =>
    session.query('core.pipeline.worktree.list', params),
  );
}

// The dispatcher admits these queries under core.pipeline.execution.read.
// An unserved session is a typed refusal, never permission to read in main.
function bindRead<P, T>(
  send: (params: P) => Promise<{ served: true; data: T } | { served: false }>,
): (params: P) => Promise<T> {
  return async (params) => requirePipelineRead(await send(params));
}

export const pipelineExecutionReadQueries = {
  'core.pipeline.execution.queued.list': bindRead(
    listQueuedPipelineExecutionsInDaemon,
  ),
  'core.pipeline.history.get': bindRead(getPipelineHistoryInDaemon),
  'core.pipeline.worktree.execution.list': bindRead(
    listWorktreePipelineExecutionsInDaemon,
  ),
  'core.pipeline.worktree.execution.get': bindRead(
    getWorktreePipelineExecutionInDaemon,
  ),
  'core.pipeline.worktree.list': bindRead(listWorktreePipelinesInDaemon),
};
