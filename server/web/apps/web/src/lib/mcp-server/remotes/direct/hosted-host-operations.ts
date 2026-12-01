import 'server-only';
import {
  USAGE_LIMITS_MAX_ACCOUNTS,
  UsageLimitsSnapshotSchema,
  type UsageLimitsSnapshot,
} from '@canopy/protocol/provider-usage';
import {
  REMOTE_CONTROL_ENTITY_TYPES,
  type RemoteControlEntityEnvelope,
  type RemoteControlPipelineExecutionListResult,
  type RemoteControlPipelineListResult,
  type RemoteControlPipelineRun,
  type RemoteControlPlanSummary,
  type RemoteControlPluginCatalog,
} from '@canopy/protocol/remote-control/shell';
import type { RemoteIpcTransport } from '@canopy/protocol/remote-control';
import {
  HOSTED_ARCHIVE_CHANNELS,
  HOSTED_CHAT_CANCEL_CHANNEL,
  HOSTED_IPC_CHANNELS,
  HOSTED_TASK_CHANNELS,
  HOSTED_WORK_ENTRY_CREATE_CHANNEL,
} from '@canopy/protocol/remote-control/channels';
import {
  SIDEBAR_ITEM_GROUP_COLORS,
  type SidebarItemGroupColor,
} from '@canopy/protocol/sidebar';
import { hostWorktreeRowId } from '@canopy/protocol/worktree-reference';
import { z } from 'zod';
import {
  validPipelineExecutionListResult,
  validPipelineListResult,
  validPipelineRun,
  withKnownPipelineTriggers,
} from '@/lib/mcp-server/remotes/reads/pipeline-results';

/**
 * The hosted tools' direct channel calls (CAN-5985), outside the CanopyClient
 * manifest: each reads or does one reviewed thing on the computer, held to
 * the hosted allowlist by the guarded transport, and validates the reply
 * before a tool projects it. A reply of the wrong shape rejects with
 * {@link HostedReplyMalformedError}; the call ran, its result is unusable.
 */

const HOSTED_REPLY_MALFORMED_CODE = 'hosted_reply_malformed';

export class HostedReplyMalformedError extends Error {
  readonly code = HOSTED_REPLY_MALFORMED_CODE;
  constructor(readonly channel: string) {
    super(`The computer returned an unreadable reply on ${channel}.`);
    this.name = 'HostedReplyMalformedError';
  }
}

export class HostedUsageLimitsTooLargeError extends Error {
  readonly code = 'resource_exhausted';

  constructor() {
    super(
      'The host returned more provider accounts than this server can page.',
    );
    this.name = 'HostedUsageLimitsTooLargeError';
  }
}

/** One worktree on the computer, by its local IDs. */
export interface HostedWorktreeRef {
  readonly projectId: string;
  readonly worktreeId: string;
}

/** One changed file as `activity:changed-files` reports it. */
export interface HostedChangedFile {
  readonly path: string;
  readonly status: string;
  readonly insertions: number;
  readonly deletions: number;
  readonly previousPath?: string;
  readonly repoId?: string;
  readonly binary?: boolean;
}

export interface HostedChangedFiles {
  readonly uncommitted: readonly HostedChangedFile[];
  readonly committed: readonly HostedChangedFile[];
}

export type HostedTurnStopOutcome = 'stop_requested' | 'turn_not_active';

/** One branch from `home:list-branch-targets` (bare name, never `origin/`). */
export interface HostedBranchEntry {
  readonly name: string;
  readonly isRemote: boolean;
  readonly isCurrent: boolean;
  readonly isUsedByWorktree: boolean;
  readonly hasLocalRef: boolean;
  readonly hasRemoteRef: boolean;
}

/**
 * A workspace's branch catalogue. A hosted session reads the legacy
 * catalogue: bare branch names, the form `worktree:set-tracked-base-branch`
 * and a `base_branch` task source take.
 */
export interface HostedBranchTargets {
  /** False when the workspace has no canonical repository to list. */
  readonly supported: boolean;
  readonly branches: readonly HostedBranchEntry[];
  readonly defaultBranch: string | null;
  /** The source's HEAD has no commit yet; absent is unknown. */
  readonly headUnborn?: boolean;
}

/** `hook:change-pause`'s answer; a refusal changed nothing. */
export type HostedHookPauseReply =
  | { readonly ok: true; readonly pausedHookKeys: readonly string[] }
  | {
      readonly ok: false;
      readonly code: 'not_found' | 'invalid_payload';
      readonly error: string;
    };

/** Which hooks one `hook:change-pause` call pauses or resumes. */
export type HostedHookPauseTarget = {
  readonly kind: 'pause' | 'resume';
} & ({ readonly hookKey: string } | { readonly all: true });

/** One queued message of one worktree chat. */
export interface HostedQueueEntryRef extends HostedWorktreeRef {
  readonly chatId: string;
  readonly entryId: string;
}

/** A sidebar group as `sidebar-item-groups:create` returns it. */
export interface HostedSidebarGroup {
  readonly id: string;
  readonly name: string;
  readonly color: SidebarItemGroupColor;
  readonly memberIds: readonly string[];
}

export interface HostedHostOperations {
  /** A sanitized provider usage-limits snapshot for this host. */
  getUsageLimits(): Promise<UsageLimitsSnapshot>;
  /**
   * Recover checkout readiness after a task-create step, without another
   * write. `missing` means a fresh read no longer lists the worktree.
   */
  worktreeSetup(
    worktree: HostedWorktreeRef,
  ): Promise<'ready' | 'pending' | 'failed' | 'missing'>;
  /** `tracked-plans:list`, as Portal's plan list projects it. */
  listPlans(worktree: HostedWorktreeRef): Promise<RemoteControlPlanSummary[]>;
  /** `activity:changed-files`. */
  changedFiles(worktree: HostedWorktreeRef): Promise<HostedChangedFiles>;
  /** `github:get-pr-state`: Portal's pull request state record. */
  pullRequestState(
    worktree: HostedWorktreeRef,
  ): Promise<Readonly<Record<string, unknown>>>;
  /**
   * `pipelines:list-for-worktree`; without a worktree, the project's default
   * one.
   */
  listPipelines(scope: {
    readonly projectId: string;
    readonly worktreeId?: string;
  }): Promise<RemoteControlPipelineListResult>;
  /** `pipelines:list-worktree-executions`. */
  listPipelineRuns(
    worktree: HostedWorktreeRef,
  ): Promise<RemoteControlPipelineExecutionListResult>;
  /** `pipelines:get-worktree-execution`; null when the run is gone. */
  getPipelineRun(
    worktree: HostedWorktreeRef,
    executionId: string,
  ): Promise<RemoteControlPipelineRun | null>;
  /**
   * `chat:cancel` for one exact turn: stops it only while it runs or waits,
   * never a newer turn.
   */
  stopTurn(
    worktree: HostedWorktreeRef,
    input: { readonly chatId: string; readonly turnId: string },
  ): Promise<HostedTurnStopOutcome>;
  /**
   * `work-entries:create`: an empty work entry in a cowork project (a new
   * one, or one no chat has written to yet).
   */
  createWorkEntry(projectId: string): Promise<string>;

  // CAN-7445: the Tasks tools on a connected computer.

  /** `plugin-catalog:list`: the computer's plugin, skill, collection and MCP catalogue. */
  listPluginCatalog(projectId: string): Promise<RemoteControlPluginCatalog>;
  /** `home:list-branch-targets`: may contact the remote once for the default branch. */
  listBranchTargets(workspaceId: string): Promise<HostedBranchTargets>;
  /** `worktree:activity-entities`: hooks, plans, scripts and the like. */
  listActivityEntities(
    worktree: HostedWorktreeRef,
  ): Promise<readonly RemoteControlEntityEnvelope[]>;
  /** `hook:change-pause` for one named hook or all of a worktree's hooks. */
  changeHookPause(
    worktree: HostedWorktreeRef,
    target: HostedHookPauseTarget,
  ): Promise<HostedHookPauseReply>;
  /**
   * `chat:queue-cancel`, `chat:queue-edit` and `chat:queue-force`. The
   * computer resolves these for every outcome, so a resolved call does not
   * prove the entry changed: confirm with a live re-read.
   */
  cancelQueued(entry: HostedQueueEntryRef): Promise<void>;
  /**
   * Replaces the text. Carries no attachments or file references, and the
   * computer clears an entry's when they are omitted: callers refuse an entry
   * that has any.
   */
  editQueued(entry: HostedQueueEntryRef, text: string): Promise<void>;
  forceQueued(entry: HostedQueueEntryRef): Promise<void>;
  /** `worktree:set-label`; `null` clears the label. */
  setWorktreeLabel(
    worktree: HostedWorktreeRef,
    label: string | null,
  ): Promise<void>;
  /** `worktree:set-hidden`. */
  setWorktreeHidden(
    worktree: HostedWorktreeRef,
    hidden: boolean,
  ): Promise<void>;
  /** `worktree:set-tracked-base-branch` with a bare branch name. */
  setTrackedBaseBranch(
    worktree: HostedWorktreeRef,
    baseBranch: string,
  ): Promise<void>;
  /** `work-entries:update`, the title only; `null` clears it. */
  updateWorkEntryTitle(
    entry: { readonly projectId: string; readonly entryId: string },
    title: string | null,
  ): Promise<void>;
  /** `sidebar-item-groups:move-item`; a `null` group takes the item out of its group. */
  moveGroupItem(input: {
    readonly workspaceLocalId: string;
    readonly itemId: string;
    readonly groupId: string | null;
  }): Promise<void>;
  /**
   * `sidebar-item-groups:create`: always a new group, even when one with the
   * same name exists. A reply of the wrong shape rejects with
   * {@link HostedReplyMalformedError} after the group exists.
   */
  createGroup(input: {
    readonly workspaceLocalId: string;
    readonly itemId: string;
    readonly name: string;
    readonly color?: SidebarItemGroupColor;
  }): Promise<HostedSidebarGroup>;
  /**
   * Archives a worktree task as locked, keeping its branch (CAN-7446):
   * `worktree:archive` with `projectId` for a single-repo workspace,
   * `workspace:archive-worktree` with `workspaceId` for a multi-repo one.
   * Resolves with the reply's `success` only; its warnings may carry host
   * paths and are dropped. A reply without a boolean `success` rejects with
   * {@link HostedReplyMalformedError}.
   */
  archiveWorktree(
    worktree: HostedWorktreeRef,
    options: {
      readonly kind: HostedWorkspaceKind;
      readonly expectedCreatedAt?: string;
    },
  ): Promise<{ readonly success: boolean }>;
  /**
   * `work-entries:delete` as a locked archive (`lockAfterArchive: true`), never
   * the Delete path (CAN-7446). The reply carries no outcome flag: it resolves
   * once the archive committed, and its body is ignored.
   */
  archiveWorkEntry(entry: {
    readonly projectId: string;
    readonly entryId: string;
  }): Promise<void>;
}

/** Which archive channel a worktree task's workspace takes. */
export type HostedWorkspaceKind = 'single-repo' | 'multi-repo';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

/** The desktop's `toPlanSummary`, over a `tracked-plans:list` row. */
function planSummary(value: unknown): RemoteControlPlanSummary | null {
  if (
    !isRecord(value) ||
    !nonEmpty(value.id) ||
    !nonEmpty(value.projectId) ||
    !nonEmpty(value.worktreeId) ||
    typeof value.title !== 'string' ||
    !nonEmpty(value.reviewStatus) ||
    (value.updatedAt !== undefined && typeof value.updatedAt !== 'string') ||
    (value.source !== undefined && typeof value.source !== 'string')
  ) {
    return null;
  }
  return {
    workspaceLocalId: value.projectId,
    worktreeLocalId: value.worktreeId,
    planId: value.id,
    title: value.title,
    status: value.reviewStatus,
    ...(typeof value.source === 'string' ? { source: value.source } : {}),
    ...(value.source === 'imported' && nonEmpty(value.sourceFilePath)
      ? { sourceFilePath: value.sourceFilePath }
      : {}),
    ...(typeof value.updatedAt === 'string'
      ? { updatedAt: value.updatedAt }
      : {}),
  };
}

function changedFile(value: unknown): HostedChangedFile | null {
  if (!isRecord(value) || !nonEmpty(value.path) || !nonEmpty(value.status)) {
    return null;
  }
  const insertions = count(value.insertions);
  const deletions = count(value.deletions);
  if (insertions === null || deletions === null) return null;
  if (value.previousPath !== undefined && !nonEmpty(value.previousPath))
    return null;
  if (value.repoId !== undefined && !nonEmpty(value.repoId)) return null;
  return {
    path: value.path,
    status: value.status,
    insertions,
    deletions,
    ...(nonEmpty(value.previousPath)
      ? { previousPath: value.previousPath }
      : {}),
    ...(nonEmpty(value.repoId) ? { repoId: value.repoId } : {}),
    ...(value.binary === true ? { binary: true } : {}),
  };
}

function changedFileList(
  channel: string,
  value: unknown,
): readonly HostedChangedFile[] {
  if (!Array.isArray(value)) throw new HostedReplyMalformedError(channel);
  return value.map((entry) => {
    const file = changedFile(entry);
    if (file === null) throw new HostedReplyMalformedError(channel);
    return file;
  });
}

/** A `plugin-catalog:list` reply, as the hosted session validates it. */
export const pluginCatalogSchema = z
  .object({
    collections: z
      .array(
        z.object({
          id: z.string().min(1).max(1024),
          name: z.string().min(1).max(255),
          description: z.string().max(32_768),
          skillCount: z.number().int().nonnegative(),
          pluginCount: z.number().int().nonnegative(),
          mcpServerCount: z.number().int().nonnegative(),
        }),
      )
      .max(10_000),
    skills: z
      .array(
        z.object({
          sourceId: z.string().min(1).max(1024),
          skillName: z.string().min(1).max(255),
          name: z.string().min(1).max(255),
          description: z.string().max(32_768),
          source: z.string().max(255),
        }),
      )
      .max(10_000),
    plugins: z
      .array(
        z.object({
          marketplaceId: z.string().min(1).max(1024),
          pluginName: z.string().min(1).max(255),
          name: z.string().min(1).max(255),
          description: z.string().max(32_768),
          marketplaceName: z.string().max(255),
          claudeSupported: z.boolean(),
          codexSupported: z.boolean(),
        }),
      )
      .max(10_000),
    mcpServers: z
      .array(
        z.object({
          serverId: z.string().min(1).max(1024),
          configId: z.string().min(1).max(1024),
          serverName: z.string().min(1).max(255),
          configName: z.string().min(1).max(255),
          description: z.string().max(32_768),
          transport: z.enum(['command', 'http']),
          authMode: z.enum(['OAUTH', 'BEARER', 'NONE']).optional(),
          connectionState: z
            .enum([
              'connected',
              'reauth_required',
              'not_connected',
              'desktop_only',
            ])
            .optional(),
          connectionId: z.string().max(1024).optional(),
          enabledTools: z
            .array(z.string().max(255))
            .max(1000)
            .nullable()
            .optional(),
          connectionRequiresAuth: z.boolean().optional(),
          upstreamHost: z.string().max(255).optional(),
          connectionEnabled: z.boolean().optional(),
        }),
      )
      .max(10_000),
  })
  .passthrough();

const branchTargetsSchema = z.object({
  supported: z.boolean(),
  branches: z
    .array(
      z.object({
        name: z.string().min(1).max(1024),
        isRemote: z.boolean(),
        isCurrent: z.boolean(),
        isUsedByWorktree: z.boolean(),
        hasLocalRef: z.boolean(),
        hasRemoteRef: z.boolean(),
      }),
    )
    .max(100_000),
  defaultBranch: z.string().min(1).max(1024).nullable(),
  headUnborn: z.boolean().optional(),
});

const hookPauseReplySchema = z.union([
  z.object({
    ok: z.literal(true),
    pausedHookKeys: z.array(z.string()).max(10_000),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(['not_found', 'invalid_payload']),
    error: z.string().max(4096),
  }),
]);

const createdGroupSchema = z.object({
  id: z.string().startsWith('grp-').min(5).max(256),
  name: z.string().max(1024),
  color: z.enum(SIDEBAR_ITEM_GROUP_COLORS),
  memberIds: z.array(z.string()).max(10_000),
});

function activityEntity(value: unknown): RemoteControlEntityEnvelope | null {
  if (!isRecord(value) || !nonEmpty(value.localId) || !('payload' in value))
    return null;
  const entityType = REMOTE_CONTROL_ENTITY_TYPES.find(
    (type) => type === value.entityType,
  );
  if (entityType === undefined) return null;
  if (value.parentLocalId !== undefined && !nonEmpty(value.parentLocalId))
    return null;
  return {
    entityType,
    localId: value.localId,
    ...(nonEmpty(value.parentLocalId)
      ? { parentLocalId: value.parentLocalId }
      : {}),
    payload: value.payload,
  };
}

export function createHostedHostOperations(
  transport: RemoteIpcTransport,
): HostedHostOperations {
  const worktreeArgs = (worktree: HostedWorktreeRef) => ({
    projectId: worktree.projectId,
    worktreeId: worktree.worktreeId,
  });
  return {
    async getUsageLimits() {
      const channel = HOSTED_IPC_CHANNELS.providerUsageLimitsGet;
      const reply = await transport.invoke(channel, {});
      if (
        isRecord(reply) &&
        Array.isArray(reply.accounts) &&
        reply.accounts.length > USAGE_LIMITS_MAX_ACCOUNTS
      ) {
        throw new HostedUsageLimitsTooLargeError();
      }
      const parsed = UsageLimitsSnapshotSchema.safeParse(reply);
      if (!parsed.success) throw new HostedReplyMalformedError(channel);
      return parsed.data;
    },
    async worktreeSetup(worktree) {
      const value = await transport.invoke('projects:load');
      if (!isRecord(value) || !Array.isArray(value.items)) {
        throw new HostedReplyMalformedError('projects:load');
      }
      const project = value.items.find(
        (item: unknown) => isRecord(item) && item.id === worktree.projectId,
      );
      if (!isRecord(project) || !Array.isArray(project.worktrees)) {
        throw new HostedReplyMalformedError('projects:load');
      }
      const row = project.worktrees.find(
        (item: unknown) =>
          isRecord(item) && hostWorktreeRowId(item) === worktree.worktreeId,
      );
      if (!isRecord(row)) {
        // `worktree:create` replies only after its row is persisted, so a
        // fresh read without it shows a rollback or removal. A projection-only
        // read (`stale`) can omit rows, so it decides nothing.
        return value.stale === true ? 'pending' : 'missing';
      }
      const creation = isRecord(row.creation) ? row.creation : undefined;
      if (creation?.state === 'recovery-required') return 'failed';
      if (row.setupPhase === 'git-ready' || creation?.state === 'complete') {
        return 'ready';
      }
      // A row with no setup phase is ready. Every create in progress carries a
      // pending phase or a creation record.
      if (row.setupPhase === undefined && creation === undefined) {
        return 'ready';
      }
      // A refused deferred checkout keeps its reservation, marked broken.
      return isRecord(row.healthIssue) && row.healthIssue.status === 'broken'
        ? 'failed'
        : 'pending';
    },
    async listPlans(worktree) {
      const channel = 'tracked-plans:list';
      const reply = await transport.invoke(channel, worktreeArgs(worktree));
      if (!Array.isArray(reply)) throw new HostedReplyMalformedError(channel);
      return reply.map((row) => {
        const summary = planSummary(row);
        if (summary === null) throw new HostedReplyMalformedError(channel);
        return summary;
      });
    },
    async changedFiles(worktree) {
      const channel = 'activity:changed-files';
      const reply = await transport.invoke(channel, worktreeArgs(worktree));
      if (!isRecord(reply)) throw new HostedReplyMalformedError(channel);
      return {
        uncommitted: changedFileList(channel, reply.uncommitted),
        committed: changedFileList(channel, reply.committed),
      };
    },
    async pullRequestState(worktree) {
      const channel = HOSTED_IPC_CHANNELS.githubGetPrState;
      const reply = await transport.invoke(channel, worktreeArgs(worktree));
      if (
        !isRecord(reply) ||
        reply.workspaceLocalId !== worktree.projectId ||
        reply.worktreeLocalId !== worktree.worktreeId
      ) {
        throw new HostedReplyMalformedError(channel);
      }
      return reply;
    },
    async listPipelines(scope) {
      const channel = HOSTED_IPC_CHANNELS.pipelinesListForWorktree;
      const reply = withKnownPipelineTriggers(
        await transport.invoke(channel, {
          projectId: scope.projectId,
          ...(scope.worktreeId === undefined
            ? {}
            : { worktreeId: scope.worktreeId }),
        }),
      );
      if (!validPipelineListResult(reply)) {
        throw new HostedReplyMalformedError(channel);
      }
      return reply;
    },
    async listPipelineRuns(worktree) {
      const channel = HOSTED_IPC_CHANNELS.pipelinesListWorktreeExecutions;
      const reply = await transport.invoke(channel, worktreeArgs(worktree));
      if (!validPipelineExecutionListResult(reply)) {
        throw new HostedReplyMalformedError(channel);
      }
      return reply;
    },
    async getPipelineRun(worktree, executionId) {
      const channel = HOSTED_IPC_CHANNELS.pipelinesGetWorktreeExecution;
      const reply = await transport.invoke(channel, {
        ...worktreeArgs(worktree),
        executionId,
      });
      if (reply === null || reply === undefined) return null;
      if (!validPipelineRun(reply))
        throw new HostedReplyMalformedError(channel);
      return reply;
    },
    async stopTurn(worktree, input) {
      const reply = await transport.invoke(HOSTED_CHAT_CANCEL_CHANNEL, {
        ...worktreeArgs(worktree),
        chatId: input.chatId,
        expectedUserMessageId: input.turnId,
      });
      if (
        !isRecord(reply) ||
        (reply.outcome !== 'stop_requested' &&
          reply.outcome !== 'turn_not_active')
      ) {
        throw new HostedReplyMalformedError(HOSTED_CHAT_CANCEL_CHANNEL);
      }
      return reply.outcome;
    },
    async createWorkEntry(projectId) {
      const reply = await transport.invoke(HOSTED_WORK_ENTRY_CREATE_CHANNEL, {
        projectId,
      });
      // The new entry, or an existing entry no chat has written to yet, which
      // the computer reuses rather than add a duplicate empty row.
      const entryId =
        isRecord(reply) && isRecord(reply.entry) ? reply.entry.id : undefined;
      if (!nonEmpty(entryId)) {
        throw new HostedReplyMalformedError(HOSTED_WORK_ENTRY_CREATE_CHANNEL);
      }
      return entryId;
    },
    async listPluginCatalog(projectId) {
      const channel = HOSTED_TASK_CHANNELS.pluginCatalogList;
      const parsed = pluginCatalogSchema.safeParse(
        await transport.invoke(channel, { projectId }),
      );
      if (!parsed.success) throw new HostedReplyMalformedError(channel);
      return parsed.data;
    },
    async listBranchTargets(workspaceId) {
      const channel = HOSTED_TASK_CHANNELS.homeListBranchTargets;
      const parsed = branchTargetsSchema.safeParse(
        await transport.invoke(channel, { workspaceId }),
      );
      if (!parsed.success) throw new HostedReplyMalformedError(channel);
      return parsed.data;
    },
    async listActivityEntities(worktree) {
      const channel = HOSTED_TASK_CHANNELS.worktreeActivityEntities;
      const reply = await transport.invoke(channel, worktreeArgs(worktree));
      if (!isRecord(reply) || !Array.isArray(reply.entities)) {
        throw new HostedReplyMalformedError(channel);
      }
      return reply.entities.flatMap((value: unknown) => {
        // A newer computer may list entity types this server doesn't know.
        if (
          isRecord(value) &&
          typeof value.entityType === 'string' &&
          !REMOTE_CONTROL_ENTITY_TYPES.some((type) => type === value.entityType)
        ) {
          return [];
        }
        const entity = activityEntity(value);
        if (entity === null) throw new HostedReplyMalformedError(channel);
        return [entity];
      });
    },
    async changeHookPause(worktree, target) {
      const channel = HOSTED_TASK_CHANNELS.hookChangePause;
      const parsed = hookPauseReplySchema.safeParse(
        await transport.invoke(channel, {
          ...worktreeArgs(worktree),
          kind: target.kind,
          ...('hookKey' in target
            ? { hookKey: target.hookKey }
            : { all: true }),
        }),
      );
      if (!parsed.success) throw new HostedReplyMalformedError(channel);
      return parsed.data;
    },
    async cancelQueued(entry) {
      await transport.invoke(HOSTED_TASK_CHANNELS.chatQueueCancel, {
        ...worktreeArgs(entry),
        chatId: entry.chatId,
        entryId: entry.entryId,
      });
    },
    async editQueued(entry, text) {
      await transport.invoke(HOSTED_TASK_CHANNELS.chatQueueEdit, {
        ...worktreeArgs(entry),
        chatId: entry.chatId,
        entryId: entry.entryId,
        text,
      });
    },
    async forceQueued(entry) {
      await transport.invoke(HOSTED_TASK_CHANNELS.chatQueueForce, {
        ...worktreeArgs(entry),
        chatId: entry.chatId,
        entryId: entry.entryId,
      });
    },
    async setWorktreeLabel(worktree, label) {
      // An omitted label clears it; the hosted policy refuses an empty one.
      await transport.invoke(HOSTED_TASK_CHANNELS.worktreeSetLabel, {
        ...worktreeArgs(worktree),
        ...(label === null ? {} : { label }),
      });
    },
    async setWorktreeHidden(worktree, hidden) {
      await transport.invoke(HOSTED_TASK_CHANNELS.worktreeSetHidden, {
        ...worktreeArgs(worktree),
        hidden,
      });
    },
    async setTrackedBaseBranch(worktree, baseBranch) {
      await transport.invoke(
        HOSTED_TASK_CHANNELS.worktreeSetTrackedBaseBranch,
        {
          workspaceId: worktree.projectId,
          worktreeId: worktree.worktreeId,
          baseBranch,
        },
      );
    },
    async updateWorkEntryTitle(entry, title) {
      await transport.invoke(HOSTED_TASK_CHANNELS.workEntriesUpdate, {
        projectId: entry.projectId,
        entryId: entry.entryId,
        title,
      });
    },
    async moveGroupItem(input) {
      await transport.invoke(HOSTED_TASK_CHANNELS.sidebarItemGroupsMoveItem, {
        scope: { workspaceLocalId: input.workspaceLocalId },
        itemId: input.itemId,
        groupId: input.groupId,
      });
    },
    async createGroup(input) {
      const channel = HOSTED_TASK_CHANNELS.sidebarItemGroupsCreate;
      const parsed = createdGroupSchema.safeParse(
        await transport.invoke(channel, {
          scope: { workspaceLocalId: input.workspaceLocalId },
          itemId: input.itemId,
          name: input.name,
          ...(input.color === undefined ? {} : { color: input.color }),
        }),
      );
      if (!parsed.success) throw new HostedReplyMalformedError(channel);
      return parsed.data;
    },
    async archiveWorktree(worktree, options) {
      const channel =
        options.kind === 'multi-repo'
          ? HOSTED_ARCHIVE_CHANNELS.workspaceArchiveWorktree
          : HOSTED_ARCHIVE_CHANNELS.worktreeArchive;
      const reply = await transport.invoke(channel, {
        ...(options.kind === 'multi-repo'
          ? { workspaceId: worktree.projectId }
          : { projectId: worktree.projectId }),
        worktreeId: worktree.worktreeId,
        lockAfterArchive: true,
        deleteBranch: false,
        ...(options.expectedCreatedAt === undefined
          ? {}
          : { expectedCreatedAt: options.expectedCreatedAt }),
      });
      if (!isRecord(reply) || typeof reply.success !== 'boolean')
        throw new HostedReplyMalformedError(channel);
      return { success: reply.success };
    },
    async archiveWorkEntry(entry) {
      await transport.invoke(HOSTED_ARCHIVE_CHANNELS.workEntriesDelete, {
        projectId: entry.projectId,
        entryId: entry.entryId,
        lockAfterArchive: true,
      });
    },
  };
}
