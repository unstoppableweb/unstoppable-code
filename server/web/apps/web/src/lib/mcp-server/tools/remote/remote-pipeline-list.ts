import { z } from 'zod';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostPipelineListInput,
  HostPipelineListResult,
} from '../../host-wire/task-chat';
import { projectContentMetadata } from '../../host-wire/content';
import { resolveConnectedContentTarget } from './content-target';
import {
  pipelinePageSchema,
  pipelineRunRefSchema,
  pipelineSummarySchema,
  type PipelineRunRef,
  type PipelineSummary,
} from '@canopy/protocol/portable-tasks';
import type {
  RemoteControlPipelineRun,
  RemoteControlPipelineSummary,
} from '@canopy/protocol/remote-control/shell';
import type { ToolServiceOutcome } from '../../define-tool';
import { mintRemoteEntityIds } from '../../remotes/entity-identities';
import type { ResolvedRemote } from '../../remotes/types';
import type { ServerAuthorizedToolContext } from '../../types';
import { toolError, type ToolError } from '../../tool-errors';
import { name } from './projection';
import { readDirectHost } from './direct-reads';
import {
  desktopRpcMetadata,
  openDirectSession,
  pageFrozenSnapshot,
  requireActiveRemote,
  worktreeParentNamespace,
  type RemoteReadTarget,
} from './target';

// Full schema-sized display text stays below the 64 KiB MCP result ceiling
// when each page is limited to this many summaries.
const MAX_RESULT_PAGE_ITEMS = 14;

type PipelineListInput = HostPipelineListInput;
type PipelineListOutput = z.infer<typeof pipelinePageSchema>;

const LOCAL_ID_MAX_CODE_POINTS = 2048;

function validLocalIdentity(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= LOCAL_ID_MAX_CODE_POINTS * 2 &&
    Array.from(value).length <= LOCAL_ID_MAX_CODE_POINTS
  );
}

function pipelineNamespace(workspaceId: string, worktreeId: string): string {
  return JSON.stringify(['pipeline', workspaceId, worktreeId]);
}

function pipelineRunNamespace(workspaceId: string, worktreeId: string): string {
  return JSON.stringify(['pipeline_run', workspaceId, worktreeId]);
}

function runObservedAt(run: RemoteControlPipelineRun): number | null {
  const startedAt =
    run.startedAt === undefined ? null : Date.parse(run.startedAt);
  const finishedAt =
    run.finishedAt === undefined ? null : Date.parse(run.finishedAt);
  if (startedAt !== null && Number.isFinite(startedAt)) return startedAt;
  return finishedAt !== null && Number.isFinite(finishedAt) ? finishedAt : null;
}

function containsPathSeparator(value: string): boolean {
  return value.includes('/') || value.includes('\\');
}

function newestRuns(
  runs: readonly RemoteControlPipelineRun[],
  workspaceLocalId: string,
  worktreeLocalId: string,
): Map<string, RemoteControlPipelineRun> {
  const latest = new Map<string, RemoteControlPipelineRun>();
  const latestAt = new Map<string, number>();
  for (const run of runs) {
    if (
      run.workspaceLocalId !== workspaceLocalId ||
      run.worktreeLocalId !== worktreeLocalId ||
      !validLocalIdentity(run.pipelineId) ||
      !validLocalIdentity(run.localId)
    ) {
      continue;
    }
    const observedAt = runObservedAt(run);
    const previous = latest.get(run.pipelineId);
    if (observedAt === null) {
      // The desktop list is newest-first. Retain its first timestamp-less run
      // unless a later row supplies a trustworthy timestamp.
      if (previous === undefined) latest.set(run.pipelineId, run);
      continue;
    }
    const previousAt = latestAt.get(run.pipelineId);
    if (previousAt !== undefined && previousAt >= observedAt) continue;
    latest.set(run.pipelineId, run);
    latestAt.set(run.pipelineId, observedAt);
  }
  return latest;
}

async function projectLatestRuns(
  context: Parameters<typeof mintRemoteEntityIds>[0],
  remote: Parameters<typeof mintRemoteEntityIds>[1],
  workspaceLocalId: string,
  worktreeLocalId: string,
  runs: readonly RemoteControlPipelineRun[],
): Promise<ReadonlyMap<string, PipelineRunRef>> {
  const latest = newestRuns(runs, workspaceLocalId, worktreeLocalId);
  const parentNamespace = pipelineRunNamespace(
    workspaceLocalId,
    worktreeLocalId,
  );
  const runIds = await mintRemoteEntityIds(context, remote, {
    entityKind: 'PIPELINE_RUN',
    parentNamespace,
    localIds: Array.from(latest.values(), (run) => run.localId),
  });
  const result = new Map<string, PipelineRunRef>();
  for (const [pipelineId, run] of latest) {
    const runId = runIds.get(run.localId);
    if (runId === undefined) continue;
    const reference = {
      runId,
      status: name(run.status, 'unknown', 16),
      startedAt: run.startedAt === undefined ? null : validIso(run.startedAt),
      finishedAt:
        run.finishedAt === undefined ? null : validIso(run.finishedAt),
    };
    if (pipelineRunRefSchema.safeParse(reference).success) {
      result.set(pipelineId, reference);
    }
  }
  return result;
}

function validIso(value: string): string | null {
  if (!Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

async function projectPipelines(
  context: Parameters<typeof mintRemoteEntityIds>[0],
  target: RemoteReadTarget,
  pipelines: readonly RemoteControlPipelineSummary[],
  runs: readonly RemoteControlPipelineRun[],
): Promise<PipelineSummary[]> {
  const eligible = pipelines.filter(
    (pipeline) =>
      // Shared rows come from the desktop's selected organization and are
      // stamped with the requested project's IDs without owner facts, so the
      // connection's organization policy cannot be applied to them.
      pipeline.origin !== 'shared' &&
      pipeline.workspaceLocalId === target.localWorkspaceId &&
      (target.localWorktreeId === null ||
        pipeline.worktreeLocalId === target.localWorktreeId) &&
      validLocalIdentity(pipeline.worktreeLocalId) &&
      validLocalIdentity(pipeline.pipelineId),
  );
  const worktreeLocalIds = Array.from(
    new Set(eligible.map((pipeline) => pipeline.worktreeLocalId)),
  );
  const worktreeIds = await mintRemoteEntityIds(context, target.remote, {
    entityKind: target.taskKind === 'work_entry' ? 'WORK_ENTRY' : 'WORKTREE',
    parentNamespace: worktreeParentNamespace(target.localWorkspaceId),
    localIds: worktreeLocalIds,
  });
  const latestRunsByWorktree = new Map<
    string,
    ReadonlyMap<string, PipelineRunRef>
  >();
  if (target.localWorktreeId !== null) {
    latestRunsByWorktree.set(
      target.localWorktreeId,
      await projectLatestRuns(
        context,
        target.remote,
        target.localWorkspaceId,
        target.localWorktreeId,
        runs,
      ),
    );
  }

  const output: PipelineSummary[] = [];
  for (const worktreeLocalId of worktreeLocalIds) {
    const scopedPipelines = eligible.filter(
      (pipeline) => pipeline.worktreeLocalId === worktreeLocalId,
    );
    const pipelineIds = await mintRemoteEntityIds(context, target.remote, {
      entityKind: 'PIPELINE',
      parentNamespace: pipelineNamespace(
        target.localWorkspaceId,
        worktreeLocalId,
      ),
      localIds: scopedPipelines.map((pipeline) => pipeline.pipelineId),
    });
    const latestRuns = latestRunsByWorktree.get(worktreeLocalId);
    const worktreeId = worktreeIds.get(worktreeLocalId);
    if (
      worktreeId === undefined ||
      (target.worktreeId !== null && worktreeId !== target.worktreeId)
    ) {
      continue;
    }
    for (const pipeline of scopedPipelines) {
      const pipelineId = pipelineIds.get(pipeline.pipelineId);
      if (pipelineId === undefined) continue;
      const displayName = containsPathSeparator(pipeline.name)
        ? 'Pipeline'
        : name(pipeline.name, 'Pipeline', 200);
      const description =
        pipeline.description === undefined
          ? null
          : name(pipeline.description, '', 1000);
      const projected: PipelineSummary = {
        pipelineId,
        projectId: target.projectId,
        worktreeId,
        name: displayName,
        description,
        origin: pipeline.origin ?? null,
        triggerTypes: pipeline.triggerTypes ?? [],
        latestRun: latestRuns?.get(pipeline.pipelineId) ?? null,
      };
      if (pipelineSummarySchema.safeParse(projected).success) {
        output.push(projected);
      }
    }
  }
  return output;
}

/**
 * A direct remote's pipelines: the same worktree reads the desktop's Portal
 * pipeline commands run (`pipelines:list-for-worktree`, then its runs when a
 * worktree was named), projected by {@link projectPipelines}. Without a
 * worktree the computer lists its project default worktree, as on Portal.
 */
async function loadDirectPipelines(
  context: ServerAuthorizedToolContext,
  target: RemoteReadTarget,
): Promise<
  | {
      ok: true;
      items: PipelineSummary[];
      metadata: ReturnType<typeof desktopRpcMetadata>;
      cut: boolean;
    }
  | { ok: false; error: ToolError }
> {
  const read = await readDirectHost(
    () => openDirectSession(target.remote),
    async (session) => {
      const listed = await session.host.listPipelines({
        projectId: target.localWorkspaceId,
        ...(target.localWorktreeId === null
          ? {}
          : { worktreeId: target.localWorktreeId }),
      });
      const executions =
        target.localWorktreeId === null
          ? null
          : await session.host.listPipelineRuns({
              projectId: target.localWorkspaceId,
              worktreeId: target.localWorktreeId,
            });
      return { listed, executions };
    },
  );
  if (!read.ok) return read;
  const { listed, executions } = read.value;
  const projected = await projectPipelines(
    context,
    target,
    listed.pipelines,
    executions?.runs ?? [],
  );
  return {
    ok: true,
    items: projected,
    metadata: desktopRpcMetadata(null, new Date()),
    cut: listed.truncated === true || executions?.truncated === true,
  };
}

/** Shared pipeline listing core for the legacy and host-selected tools. */
async function pipelineList(
  input: PipelineListInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<PipelineListOutput>> {
  try {
    const resolved = await resolveConnectedContentTarget(
      context,
      input,
      remote,
      true,
    );
    if (!resolved.ok) return resolved;
    const target = resolved.target;
    if (target.taskKind === 'work_entry' && target.localWorktreeId !== null) {
      return {
        ok: false,
        error: toolError('invalid_argument', 'This task has no repository.'),
      };
    }
    const page = await pageFrozenSnapshot(context, {
      toolName: 'pipeline_list',
      binding: {
        remoteId: target.remote.remoteId,
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        noCache: input.noCache,
        filters: {},
      },
      cursor: input.cursor,
      limit: Math.min(input.limit, MAX_RESULT_PAGE_ITEMS),
      itemSchema: pipelineSummarySchema,
      load: async () => {
        const inactive = await requireActiveRemote(target.remote);
        if (inactive !== null) return inactive;
        return loadDirectPipelines(context, target);
      },
    });
    if (!page.ok) return page;
    return {
      ok: true,
      output: {
        items: page.items,
        nextCursor: page.nextCursor,
        ...page.metadata,
      },
      text: page.cut
        ? 'Loaded pipelines. Some results were truncated.'
        : 'Loaded pipelines.',
    };
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Pipelines could not be loaded.'),
    };
  }
}

export const connectedPipelineListRoute: ConnectedHostRoute<
  HostPipelineListInput,
  HostPipelineListResult
> = {
  connected: async (input, context, remote) => {
    const outcome = await pipelineList(input, context, remote);
    if (!outcome.ok) return outcome;
    return {
      ok: true,
      output: {
        host: input.host,
        items: outcome.output.items.map((item) => ({
          ...item,
          host: input.host,
          latestRun:
            item.latestRun === null
              ? null
              : { ...item.latestRun, host: input.host },
        })),
        nextCursor: outcome.output.nextCursor,
        ...projectContentMetadata(outcome.output),
      },
      text: outcome.text,
    };
  },
};
