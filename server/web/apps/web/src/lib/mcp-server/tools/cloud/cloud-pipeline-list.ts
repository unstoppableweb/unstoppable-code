import { z } from 'zod';
import {
  CLOUD_PIPELINE_RUN_TARGET_ID,
  WORKER_PIPELINE_QUERY_DEFINITIONS,
  type WorkerPipelineExecution,
} from '@canopy/protocol/canopy-core';
import { parseSharedPipelineLocalId } from '@canopy/protocol/pipelines';
import { callWebCoreOperation } from '@/lib/web-core/in-process';
import type { ManagedHostRoute } from '../../host-tool';
import type { pipelineSummarySchema } from '../../host-wire/content';
import type {
  HostPipelineListInput,
  HostPipelineListResult,
} from '../../host-wire/task-chat';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { toolError } from '../../tool-errors';
import { name } from '../remote/projection';
import {
  cloudPipelineSession,
  cloudRunOwner,
  cloudRunToolError,
  projectCloudRun,
} from './cloud-pipeline-runs';
import { authorityReadMetadata } from './common';

const TOOL_NAME = 'pipeline_list';
// Matches the connected route: schema-sized summaries and their display text
// stay below the 64 KiB MCP result ceiling.
const MAX_PAGE_RUNS = 14;

const cursorPayloadSchema = z.strictObject({
  cursor: z.string().min(1).max(2048),
});

type PipelineSummary = z.infer<typeof pipelineSummarySchema>;

/** Each pipeline once, with its newest run on the page; the list is newest first. */
function pipelinesOf(
  executions: readonly WorkerPipelineExecution[],
): PipelineSummary[] {
  const seen = new Map<string, PipelineSummary>();
  for (const execution of executions) {
    if (seen.has(execution.pipelineId)) continue;
    const run = projectCloudRun(execution);
    seen.set(execution.pipelineId, {
      host: 'linux-managed',
      pipelineId: execution.pipelineId,
      projectId: null,
      worktreeId: null,
      name: name(execution.name, 'Pipeline', 200),
      description: null,
      origin:
        parseSharedPipelineLocalId(execution.pipelineId) === null
          ? null
          : 'shared',
      triggerTypes: [],
      latestRun: {
        host: 'linux-managed',
        runId: run.runId,
        status: run.status,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
      },
    });
  }
  return [...seen.values()];
}

/**
 * Lists the pipelines of an owner's cloud runs, newest run first, through
 * `worker.pipeline.execution.list`. A page reads a bounded number of runs,
 * so a pipeline run often may appear again on a later page.
 */
export const managedPipelineListRoute: ManagedHostRoute<
  HostPipelineListInput,
  HostPipelineListResult
> = {
  managed: async (input, context) => {
    if (input.projectId !== undefined || input.taskId !== undefined)
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          'Runs on this host belong to no project. Omit projectId and taskId.',
        ),
      };
    const owner = await cloudRunOwner(context, input.organizationId, 'read');
    if (!owner.ok) return owner;
    const binding = { host: input.host, owner: owner.owner };
    let after: string | undefined;
    if (input.cursor !== undefined) {
      const parsed = cursorPayloadSchema.safeParse(
        await readToolCursor(context, {
          toolName: TOOL_NAME,
          cursor: input.cursor,
          binding,
        }),
      );
      if (!parsed.success)
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'The cursor is invalid or expired.',
          ),
        };
      after = parsed.data.cursor;
    }
    const opened = await cloudPipelineSession(context);
    if (!opened.ok) return opened;
    const method = 'worker.pipeline.execution.list';
    let page: z.output<
      (typeof WORKER_PIPELINE_QUERY_DEFINITIONS)[typeof method]['result']
    >;
    try {
      page = await callWebCoreOperation(
        opened.session,
        method,
        {
          scope: { targetId: CLOUD_PIPELINE_RUN_TARGET_ID },
          owner: owner.owner,
          limit: Math.min(input.limit, MAX_PAGE_RUNS),
          ...(after === undefined ? {} : { cursor: after }),
        },
        WORKER_PIPELINE_QUERY_DEFINITIONS[method].result,
      );
    } catch (error) {
      return {
        ok: false,
        error: cloudRunToolError(error, {
          notFound: 'Pipeline runs were not found.',
          keyed: false,
        }),
      };
    }
    const items = pipelinesOf(page.executions.map((view) => view.execution));
    const nextCursor =
      page.nextCursor === null
        ? null
        : await createToolCursor(context, {
            toolName: TOOL_NAME,
            binding,
            payload: { cursor: page.nextCursor },
          });
    return {
      ok: true,
      output: {
        host: 'linux-managed',
        items,
        nextCursor,
        ...authorityReadMetadata(new Date()),
      },
      text: `Listed ${items.length} pipeline${items.length === 1 ? '' : 's'}.`,
    };
  },
};
