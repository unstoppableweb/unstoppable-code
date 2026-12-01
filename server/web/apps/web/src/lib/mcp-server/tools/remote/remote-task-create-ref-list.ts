import { z } from 'zod';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ConnectedHostRoute } from '../../host-tool';
import {
  hostTaskCreateRefListResultSchema,
  type HostTaskCreateRefListInput,
  type HostTaskCreateRefListResult,
} from '../../host-wire/task-chat';
import type { HostedBranchTargets } from '../../remotes/direct/hosted-host-operations';
import {
  mintRemoteEntityIds,
  remoteTaskEntityKind,
  workspaceTaskNamespace,
} from '../../remotes/entity-identities';
import type { LiveReadHandle } from '../../remotes/reads';
import type { ResolvedRemote } from '../../remotes/types';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { fitReadPage } from '../hosts/read-result-budget';
import { connectedOrganizationError } from './connected-organization';
import { readDirectHost } from './direct-reads';
import {
  refreshRemote,
  remoteNotFound,
  resolveProjectIdentity,
  selectedRemoteProjectIds,
} from './projection';
import {
  authorizeRemoteProject,
  openDirectSession,
  remoteAgentReads,
  requireActiveRemote,
} from './target';

const TOOL_NAME = 'task_create_ref_list';
const MAX_BRANCHES = 10_000;
const PLACEHOLDER_CURSOR = '00000000-0000-4000-8000-000000000000';

const cursorPayloadSchema = z.strictObject({
  offset: z.number().int().positive().max(MAX_BRANCHES),
});

type RefItem = HostTaskCreateRefListResult['items'][number];
type BranchRow = {
  name: string;
  local: boolean;
  remote: boolean;
  checkedOut: boolean;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function cursorBinding(
  input: HostTaskCreateRefListInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  localWorkspaceId: string,
): Record<string, unknown> {
  const selected = selectedRemoteProjectIds(context, remote);
  return {
    host: input.host,
    remoteId: remote.remoteId,
    remoteIdentityId: remote.identityId,
    remoteSessionId: remote.sessionId,
    projectId: input.projectId,
    localWorkspaceId,
    kind: input.kind ?? null,
    query: input.query ?? null,
    limit: input.limit,
    selectedProjectIds: selected === null ? null : [...selected].sort(),
    policy: context.policy,
  };
}

function invalidCursor(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError(
      'invalid_argument',
      'This cursor is invalid or has expired.',
    ),
  };
}

function unavailable(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError('unavailable', 'Task references could not be loaded.'),
  };
}

function tooLarge(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError(
      'resource_exhausted',
      'The result is larger than this server returns in one call.',
    ),
  };
}

function emptyList(input: HostTaskCreateRefListInput) {
  return {
    ok: true as const,
    output: {
      host: input.host,
      items: [],
      nextCursor: null,
      source: 'live' as const,
      observedAt: null,
    },
    text: 'Loaded 0 task references.',
  };
}

/**
 * One row per bare branch name. The legacy catalogue a hosted session reads
 * may list a name once for its local ref and once for its remote ref.
 */
export function mergeConnectedBranches(
  targets: HostedBranchTargets,
): BranchRow[] {
  const rows = new Map<string, BranchRow>();
  for (const branch of targets.branches) {
    const prior = rows.get(branch.name);
    rows.set(branch.name, {
      name: branch.name,
      local: (prior?.local ?? false) || branch.hasLocalRef,
      remote: (prior?.remote ?? false) || branch.hasRemoteRef,
      checkedOut:
        (prior?.checkedOut ?? false) ||
        branch.isCurrent ||
        branch.isUsedByWorktree,
    });
  }
  return [...rows.values()];
}

/** Worktrees in the live workspace snapshot, keyed by their branch. */
function worktreesByBranch(
  handle: LiveReadHandle,
  localWorkspaceId: string,
): Map<string, string> {
  const byBranch = new Map<string, string>();
  for (const entity of handle.snapshot.entities) {
    if (entity.entityType !== 'worktree' || !record(entity.payload)) continue;
    const workspace =
      text(entity.payload.workspaceLocalId) ?? text(entity.parentLocalId);
    if (workspace !== localWorkspaceId) continue;
    const branch =
      text(entity.payload.branch) ?? text(entity.payload.branchName);
    if (branch !== null && !byBranch.has(branch)) {
      byBranch.set(branch, entity.localId);
    }
  }
  return byBranch;
}

/** A branch item that fits the result contract, or `null` to leave it out. */
function branchItem(
  host: string,
  row: BranchRow,
  defaultBranch: string | null,
  existingTaskId: string | undefined,
): RefItem | null {
  const item: RefItem = {
    kind: 'branch',
    target: row.name,
    name: row.name,
    local: row.local,
    remote: row.remote,
    isDefault: row.name === defaultBranch,
    checkedOut: row.checkedOut || existingTaskId !== undefined,
    ...(existingTaskId === undefined ? {} : { existingTaskId }),
  };
  // A name the create contract cannot take (too long, or not a usable
  // target) is not offered, rather than failing the whole page.
  const valid = hostTaskCreateRefListResultSchema.safeParse({
    host,
    items: [item],
    nextCursor: null,
    source: 'live',
    observedAt: null,
  });
  return valid.success ? item : null;
}

/**
 * Branches a task can start from on a connected computer. Direct creates
 * take a listed `target` only as `from: {kind: 'base_branch', target}`; pull
 * requests are not listed (`kind: 'pr'` is refused).
 */
export async function runConnectedTaskCreateRefList(
  input: HostTaskCreateRefListInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<HostTaskCreateRefListResult>> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  try {
    const localWorkspaceId = await resolveProjectIdentity(
      context,
      remote,
      input.projectId,
    );
    if (localWorkspaceId === null) return remoteNotFound();
    const authorized = await authorizeRemoteProject(
      context,
      remote,
      localWorkspaceId,
    );
    if (!authorized.ok) return authorized;
    if (authorized.scope.projectId !== input.projectId) return remoteNotFound();
    // A cowork project has no repository to create from.
    if (authorized.scope.projectKind === 'no_repository') {
      return emptyList(input);
    }
    if (input.kind === 'pr') {
      return {
        ok: false,
        error: toolError(
          'capability_missing',
          'Listing pull requests is not available for computers connected directly for agents. List branches instead.',
        ),
      };
    }

    const binding = cursorBinding(input, context, remote, localWorkspaceId);
    let offset = 0;
    if (input.cursor !== undefined) {
      const parsed = cursorPayloadSchema.safeParse(
        await readToolCursor(context, {
          toolName: TOOL_NAME,
          cursor: input.cursor,
          binding,
        }),
      );
      if (!parsed.success) return invalidCursor();
      offset = parsed.data.offset;
    }

    const inactive = await requireActiveRemote(remote);
    if (inactive !== null) return inactive;
    const read = await readDirectHost(
      () => openDirectSession(remote),
      (session) => session.host.listBranchTargets(localWorkspaceId),
    );
    if (!read.ok) return read;
    const targets = read.value;
    if (!targets.supported) {
      return {
        ok: false,
        error: toolError(
          'capability_missing',
          "Listing branches is not available for this project's repository.",
        ),
      };
    }
    // A repository with no commit yet has no branch to start from.
    if (targets.headUnborn === true) return emptyList(input);

    const needle = input.query?.toLocaleLowerCase();
    const rows = mergeConnectedBranches(targets).filter(
      (row) =>
        needle === undefined || row.name.toLocaleLowerCase().includes(needle),
    );
    if (rows.length > MAX_BRANCHES) return tooLarge();
    if (offset > 0 && offset >= rows.length) return invalidCursor();

    const snapshot = await refreshRemote(
      remoteAgentReads(remote),
      context,
      remote,
      { scope: 'workspace', localWorkspaceId },
    );
    if (!snapshot.ok) return snapshot;
    const worktrees = worktreesByBranch(snapshot.value, localWorkspaceId);
    const page = rows.slice(offset, offset + input.limit);
    const localTaskIds = [
      ...new Set(
        page.flatMap((row) => {
          const localId = worktrees.get(row.name);
          return localId === undefined ? [] : [localId];
        }),
      ),
    ];
    const taskIds =
      localTaskIds.length === 0
        ? new Map<string, string>()
        : await mintRemoteEntityIds(context, remote, {
            entityKind: remoteTaskEntityKind('worktree'),
            parentNamespace: workspaceTaskNamespace(localWorkspaceId),
            localIds: localTaskIds,
          });

    const entries: { item: RefItem; consumed: number }[] = [];
    for (const [index, row] of page.entries()) {
      const localTaskId = worktrees.get(row.name);
      const existingTaskId =
        localTaskId === undefined ? undefined : taskIds.get(localTaskId);
      if (localTaskId !== undefined && existingTaskId === undefined) {
        return unavailable();
      }
      const item = branchItem(
        input.host,
        row,
        targets.defaultBranch,
        existingTaskId,
      );
      // `consumed` keeps the next cursor aligned to the branch list.
      if (item !== null) entries.push({ item, consumed: index + 1 });
    }

    const pageEnd = offset + page.length;
    const fitted = fitReadPage(entries, (candidate) => ({
      structuredContent: {
        host: input.host,
        items: candidate.map((entry) => entry.item),
        nextCursor:
          candidate.length < entries.length || pageEnd < rows.length
            ? PLACEHOLDER_CURSOR
            : null,
        source: 'live',
        observedAt: null,
      },
      text: `Loaded ${candidate.length} task references.`,
    }));
    if (fitted === null) return tooLarge();

    const last = fitted.items.at(-1);
    const nextOffset =
      fitted.hasMore && last !== undefined
        ? offset + last.consumed
        : pageEnd < rows.length
          ? pageEnd
          : undefined;
    const nextCursor =
      nextOffset === undefined
        ? null
        : await createToolCursor(context, {
            toolName: TOOL_NAME,
            binding,
            payload: { offset: nextOffset },
          });
    const output = hostTaskCreateRefListResultSchema.safeParse({
      host: input.host,
      items: fitted.items.map((entry) => entry.item),
      nextCursor,
      source: 'live',
      // The branch catalogue reports no observation time; keep that fact
      // absent rather than substituting the server clock.
      observedAt: null,
    });
    if (!output.success) return unavailable();
    return {
      ok: true,
      output: output.data,
      text: `Loaded ${fitted.items.length} branches. Start a task from one with from: {kind: "base_branch", target}.`,
    };
  } catch {
    const inactive = await requireActiveRemote(remote).catch(() => null);
    return inactive ?? unavailable();
  }
}

export const connectedTaskCreateRefListRoute: ConnectedHostRoute<
  HostTaskCreateRefListInput,
  HostTaskCreateRefListResult
> = {
  connected: runConnectedTaskCreateRefList,
};
