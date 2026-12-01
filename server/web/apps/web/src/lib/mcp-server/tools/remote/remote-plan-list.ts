import { z } from 'zod';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostPlanListInput,
  HostPlanListResult,
} from '../../host-wire/task-chat';
import { projectContentMetadata } from '../../host-wire/content';
import { resolveConnectedContentTarget } from './content-target';
import {
  planPageSchema,
  planSummarySchema,
  type PlanSummary,
} from '@canopy/protocol/portable-tasks';
import type { RemoteControlPlanSummary } from '@canopy/protocol/remote-control/shell';
import type { ToolServiceOutcome } from '../../define-tool';
import { mintRemoteEntityIds } from '../../remotes/entity-identities';
import type { ResolvedRemote } from '../../remotes/types';
import type { ServerAuthorizedToolContext } from '../../types';
import { toolError } from '../../tool-errors';
import { iso, name, remoteNotFound } from './projection';
import { readDirectHost } from './direct-reads';
import {
  desktopRpcMetadata,
  openDirectSession,
  pageFrozenSnapshot,
  requireActiveRemote,
  SNAPSHOT_ITEM_CAP,
  type RemoteReadTarget,
} from './target';

// Keep a full successful MCP result below 64 KiB even for maximally bounded
// non-ASCII titles and statuses after JSON serialization.
const MAX_RESULT_PAGE_ITEMS = 40;

type PlanListInput = HostPlanListInput;
type PlanListOutput = z.infer<typeof planPageSchema>;

const LOCAL_ID_MAX_CODE_POINTS = 2048;

function validLocalIdentity(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= LOCAL_ID_MAX_CODE_POINTS * 2 &&
    Array.from(value).length <= LOCAL_ID_MAX_CODE_POINTS
  );
}

function planNamespace(workspaceId: string, worktreeId: string): string {
  return JSON.stringify(['plan', workspaceId, worktreeId]);
}

function commonObservedAt(
  plans: readonly RemoteControlPlanSummary[],
): string | null {
  if (plans.length === 0) return null;
  const first = iso(plans[0]?.updatedAt);
  if (first === null) return null;
  return plans.every((plan) => iso(plan.updatedAt) === first) ? first : null;
}

async function projectPlans(
  context: Parameters<typeof mintRemoteEntityIds>[0],
  target: RemoteReadTarget,
  plans: readonly RemoteControlPlanSummary[],
): Promise<{ items: PlanSummary[]; cut: boolean }> {
  const worktreeLocalId = target.localWorktreeId;
  const worktreeId = target.worktreeId;
  if (worktreeLocalId === null || worktreeId === null) {
    return { items: [], cut: plans.length > 0 };
  }

  const eligible: RemoteControlPlanSummary[] = [];
  const seen = new Set<string>();
  let cut = false;
  for (const plan of plans) {
    if (
      plan.workspaceLocalId !== target.localWorkspaceId ||
      plan.worktreeLocalId !== worktreeLocalId
    ) {
      continue;
    }
    if (!validLocalIdentity(plan.planId) || seen.has(plan.planId)) {
      cut = true;
      continue;
    }
    if (eligible.length >= SNAPSHOT_ITEM_CAP) {
      cut = true;
      continue;
    }
    seen.add(plan.planId);
    eligible.push(plan);
  }

  const parentNamespace = planNamespace(
    target.localWorkspaceId,
    worktreeLocalId,
  );
  const ids = await mintRemoteEntityIds(context, target.remote, {
    entityKind: 'PLAN',
    parentNamespace,
    localIds: eligible.map((plan) => plan.planId),
  });
  const items: PlanSummary[] = [];
  for (const plan of eligible) {
    const planId = ids.get(plan.planId);
    if (planId === undefined) {
      cut = true;
      continue;
    }
    const item = {
      planId,
      projectId: target.projectId,
      worktreeId,
      title: name(plan.title, 'Untitled plan', 300),
      status: name(plan.status, 'unknown', 64),
      reviewStatus: null,
      updatedAt: iso(plan.updatedAt),
    };
    const parsed = planSummarySchema.safeParse(item);
    if (parsed.success) items.push(parsed.data);
    else cut = true;
  }
  return { items, cut };
}

/** Shared plans listing core for the legacy and host-selected tools. */
async function planList(
  input: PlanListInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<PlanListOutput>> {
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
      toolName: 'plan_list',
      binding: {
        remoteId: target.remote.remoteId,
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        noCache: input.noCache,
        filters: {},
      },
      cursor: input.cursor,
      limit: Math.min(input.limit, MAX_RESULT_PAGE_ITEMS),
      itemSchema: planSummarySchema,
      load: async () => {
        const inactive = await requireActiveRemote(target.remote);
        if (inactive !== null) return inactive;
        const worktreeLocalId = target.localWorktreeId;
        if (worktreeLocalId === null) return remoteNotFound();
        const request = {
          projectId: target.localWorkspaceId,
          worktreeId: worktreeLocalId,
        };
        // `tracked-plans:list`, projected as the desktop's Portal list is.
        const read = await readDirectHost(
          () => openDirectSession(target.remote),
          (session) => session.host.listPlans(request),
        );
        if (!read.ok) return read;
        const listed: { plans: RemoteControlPlanSummary[] } = {
          plans: read.value,
        };
        const repliedAt = new Date();
        const projected = await projectPlans(context, target, listed.plans);
        return {
          ok: true,
          items: projected.items,
          metadata: desktopRpcMetadata(
            commonObservedAt(
              listed.plans.filter(
                (plan) =>
                  plan.workspaceLocalId === target.localWorkspaceId &&
                  plan.worktreeLocalId === worktreeLocalId,
              ),
            ),
            repliedAt,
          ),
          cut: projected.cut,
        };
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
        ? 'Loaded plans. Some results were omitted.'
        : 'Loaded plans.',
    };
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Plans could not be loaded.'),
    };
  }
}

export const connectedPlanListRoute: ConnectedHostRoute<
  HostPlanListInput,
  HostPlanListResult
> = {
  connected: async (input, context, remote) => {
    const outcome = await planList(input, context, remote);
    if (!outcome.ok) return outcome;
    return {
      ok: true,
      output: {
        host: input.host,
        items: outcome.output.items.map((item) => ({
          ...item,
          host: input.host,
        })),
        nextCursor: outcome.output.nextCursor,
        ...projectContentMetadata(outcome.output),
      },
      text: outcome.text,
    };
  },
};
