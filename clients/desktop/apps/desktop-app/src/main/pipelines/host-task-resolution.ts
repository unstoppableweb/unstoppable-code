/**
 * Target resolution shared by desktop main's pipeline host actions: maps a
 * request's project or bot to what main stores, reading persisted lists only.
 * Every miss is a `PipelineHostRefusal('not_found')`; an incompletely read
 * list or config is an error, never a miss.
 */
import {
  APP_ADVISOR_PROJECT_ID,
  type WorkspaceType,
  type WorktreeData,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotId,
  isBotProjectId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type { BotRecord } from '@canopy/protocol/canopy-core';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  PipelineHostRefusal,
  type MoveToGroupInputs,
} from '@canopy/execution-engine/pipelines/host-actions';
import type { SidebarItemGroupScope } from '@canopy/protocol/sidebar';
import type { PipelineHostActionCaller } from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  ADVISOR_ACCESS_DISABLED,
  ADVISOR_ACCESS_DISABLED_MESSAGE,
} from '../lib/app-advisor-project-agent-access';
import {
  readWorkspaceConfigDetailed,
  readWorkspaceWorktreesDetailed,
} from '../lib/workspace-persistence';
import { readWorkEntriesFileStrict } from '../lib/cowork-work-entries';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { isWritableScope } from '../lib/read-only-scope';
import { isBotPrimaryScopeTask } from '../bots/primary-chat';

export type PipelineHostTarget =
  | {
      kind: 'project';
      projectId: string;
      /** Absent when the step creates the task. */
      taskId?: string;
      workspaceType: WorkspaceType;
    }
  | { kind: 'bot'; botId: BotId; taskId: string };

/**
 * Owner-policy seam. Throw `PipelineHostRefusal` to refuse; a cross-owner
 * target must read exactly like a missing one.
 */
export type PipelineHostOwnerCheck = (
  caller: PipelineHostActionCaller,
  target: PipelineHostTarget,
) => Promise<void>;

export interface ResolvedTask {
  target: PipelineHostTarget;
  /** Null where sidebar groups aren't available: a custom Bot's tasks. */
  scope: SidebarItemGroupScope | null;
}

/** A task miss after its project or Bot was resolved. */
export class HostTaskNotFoundError extends PipelineHostRefusal {
  constructor(
    readonly target: PipelineHostTarget,
    message: string,
  ) {
    super('not_found', message);
    this.name = 'HostTaskNotFoundError';
  }
}

export class HostTaskLookupError extends Error {
  constructor(
    readonly target: PipelineHostTarget,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    Object.defineProperty(this, 'cause', { value: cause });
    this.name = 'HostTaskLookupError';
  }
}

/** A Bot a workflow step may target: registered, visible and active. */
export interface ResolvedHostBot {
  botId: BotId;
  /** Where its Work Entries and chat tabs live. */
  projectId: string;
}

export interface ResolvedHostProject {
  projectId: string;
  /** The id main stores the project under (a legacy cowork id maps to its workspace). */
  workspaceId: string;
  workspaceType: WorkspaceType;
}

export function taskNotInProject(taskId: string, projectId: string): string {
  return `Task \`${taskId}\` isn't in project \`${projectId}\``;
}

export function projectUnavailable(projectId: string): string {
  return `Project \`${projectId}\` isn't available to this pipeline`;
}

export function botUnavailable(botId: string): string {
  return `Bot \`${botId}\` isn't available to this pipeline`;
}

export const BOTS_OFF_MESSAGE = "Bots aren't available.";

/** Custom Bots only work while Bots are available (the `bots` flag, CAN-10543). */
export function botsOffRefusal(botId: string): string {
  return `${botUnavailable(botId)}. ${BOTS_OFF_MESSAGE}`;
}

export function botDeleted(botId: string, name: string): string {
  return `Bot "${name}" (\`${botId}\`) was deleted`;
}

export function botArchived(botId: string, name: string): string {
  return `Bot "${name}" (\`${botId}\`) is archived`;
}

export const BOT_GROUPS_UNAVAILABLE_MESSAGE =
  "Sidebar groups aren't available in a Bot's workspace yet";

export function taskNotInBot(taskId: string, botId: string): string {
  return `Task \`${taskId}\` isn't in bot \`${botId}\``;
}

export function chatNotInTask(chatId: string, taskId: string): string {
  return `Chat \`${chatId}\` isn't in task \`${taskId}\``;
}

export function messageNotInChat(messageId: string, chatId: string): string {
  return `Message \`${messageId}\` isn't in chat \`${chatId}\``;
}

/** A missing file reads as empty; any other read error is unexpected and propagates. */
export async function hasWorkEntry(
  workspaceId: string,
  entryId: string,
): Promise<boolean> {
  const { entries } = await readWorkEntriesFileStrict(workspaceId);
  return entries.some((entry) => entry.id === entryId);
}

/**
 * Reads the persisted list only: no worktree stats, fetch or cleanup write. A
 * miss is proof only when the list was read completely (or doesn't exist yet).
 * Archived worktrees aren't in the list, so they read as misses.
 */
export async function hasWorktree(
  projectId: string,
  worktreeId: string,
): Promise<boolean> {
  return (await findWorktree(projectId, worktreeId)) !== undefined;
}

/** {@link hasWorktree}, returning the listed row. */
async function findWorktree(
  projectId: string,
  worktreeId: string,
): Promise<WorktreeData | undefined> {
  const { worktrees, authority } = await readWorkspaceWorktreesDetailed(
    projectId,
    { persistRemovalCleanup: false },
  );
  const found = worktrees.find((worktree) => worktree.uuid === worktreeId);
  if (found || authority === 'ok' || authority === 'absent') return found;
  throw new Error(
    `Worktrees for project \`${projectId}\` couldn't be fully read`,
  );
}

/** Null only for a missing project; an unreadable config is a read error, not a miss. */
export async function readProjectType(
  projectId: string,
  workspaceId: string,
): Promise<WorkspaceType | null> {
  const detail = await readWorkspaceConfigDetailed(workspaceId);
  if (detail.authority === 'unreadable') {
    throw new Error(`Project \`${projectId}\` couldn't be read`);
  }
  return detail.authority === 'ok' ? detail.config.type : null;
}

/**
 * The project half of {@link resolveTask}: App Advisor and the read-only
 * shared-container viewer aren't projects a pipeline can change, and a legacy
 * cowork chat-project id reads through its workspace.
 */
export async function resolveHostProject(
  projectId: string,
): Promise<ResolvedHostProject> {
  if (isBotProjectId(projectId) || !isWritableScope(projectId)) {
    throw new PipelineHostRefusal('not_found', projectUnavailable(projectId));
  }
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  const workspaceType = await readProjectType(projectId, workspaceId);
  if (workspaceType === null) {
    throw new PipelineHostRefusal('not_found', projectUnavailable(projectId));
  }
  return { projectId, workspaceId, workspaceType };
}

/** Whether a worktree project lists `taskId`; incompletely read lists throw. */
export function hostProjectHasWorktree(
  project: ResolvedHostProject,
  taskId: string,
): Promise<boolean> {
  return hasWorktree(project.workspaceId, taskId);
}

/** The listed task's `createdAt`, or null when the project doesn't list it; incompletely read lists throw. */
export async function hostProjectWorktreeCreatedAt(
  project: ResolvedHostProject,
  taskId: string,
): Promise<string | null> {
  return (await findWorktree(project.workspaceId, taskId))?.createdAt ?? null;
}

export interface HostBotResolverDeps {
  isEnabled: () => boolean;
  /** The registry's records, loaded without a write. */
  readRecords: () => Promise<readonly BotRecord[]>;
  /**
   * An agent-originated run's Bot access (the Orchestrator access setting of
   * the agent's project); throws a typed refusal when it is off.
   */
  assertAccess: (caller: PipelineHostActionCaller) => Promise<void>;
}

/**
 * Resolves a step's `bot_id` (BOTS-15). The default Bot resolves as before,
 * without reading the registry. A custom Bot needs the `bots` Labs
 * experiment on and an active registry record; the run's access is checked
 * before the registry is read, so a refused agent learns nothing about the
 * Bot. Every miss is a typed `PipelineHostRefusal` naming the Bot; nothing
 * falls back to the default Bot.
 */
export function createHostBotResolver(
  deps: HostBotResolverDeps,
): (
  botId: string,
  caller?: PipelineHostActionCaller,
) => Promise<ResolvedHostBot> {
  return async (botId, caller) => {
    if (botId === APP_ADVISOR_BOT_ID)
      return { botId: APP_ADVISOR_BOT_ID, projectId: APP_ADVISOR_PROJECT_ID };
    if (!isBotId(botId))
      throw new PipelineHostRefusal('not_found', botUnavailable(botId));
    // Labs off: every custom Bot ID reads the same, existing or not.
    if (!deps.isEnabled())
      throw new PipelineHostRefusal('not_found', botsOffRefusal(botId));
    if (caller !== undefined) await deps.assertAccess(caller);
    const record = (await deps.readRecords()).find(
      (candidate) => candidate.botId === botId,
    );
    if (record?.kind !== 'custom')
      throw new PipelineHostRefusal('not_found', botUnavailable(botId));
    if (record.deletedAt !== null)
      throw new PipelineHostRefusal(
        'not_found',
        botDeleted(botId, record.name),
      );
    // BOTS-56: from the moment an archive starts, the Bot starts nothing new.
    if (record.archive !== undefined)
      throw new PipelineHostRefusal(
        'not_found',
        botArchived(botId, record.name),
      );
    return { botId, projectId: projectIdForBotId(botId) };
  };
}

/**
 * The Bot access check of an agent-originated run: an agent in a project
 * whose Orchestrator access is off reaches no Bot. Person-started and
 * Bot-originated runs have no such setting.
 */
async function assertPipelineBotAccess(
  caller: PipelineHostActionCaller,
): Promise<void> {
  const origin = caller.agentOrigin;
  if (origin === undefined || isBotProjectId(origin.projectId)) return;
  const owner = parseWorkspaceContext(caller.executionContext ?? 'personal');
  if (owner === null)
    throw new PipelineHostRefusal(
      'owner_context_unavailable',
      "This pipeline's owner can't be checked right now. Try again.",
    );
  const [{ requireBotAccess }, { DiscoveryError }] = await Promise.all([
    import('../project-discovery/bots/target'),
    import('../project-discovery/errors'),
  ]);
  try {
    await requireBotAccess({ kind: 'pipeline', owner, agentOrigin: origin });
  } catch (error) {
    if (
      error instanceof DiscoveryError &&
      error.code === ADVISOR_ACCESS_DISABLED
    )
      throw new PipelineHostRefusal(
        'advisor_access_disabled',
        ADVISOR_ACCESS_DISABLED_MESSAGE,
      );
    throw error;
  }
}

/** The production resolver: main's Labs gate and Bot registry. */
export async function resolveHostBot(
  botId: string,
  caller?: PipelineHostActionCaller,
): Promise<ResolvedHostBot> {
  const [{ isBotsExperimentEnabled }, { getBotRegistryStore }] =
    await Promise.all([
      import('../bots/gate'),
      import('../bots/store-runtime'),
    ]);
  return createHostBotResolver({
    isEnabled: isBotsExperimentEnabled,
    readRecords: async () => {
      const store = getBotRegistryStore();
      await store.loadForRead();
      return store.snapshot();
    },
    assertAccess: assertPipelineBotAccess,
  })(botId, caller);
}

/** Throws a typed `PipelineHostRefusal` for any miss. */
export async function resolveTask(
  task: MoveToGroupInputs['task'],
  caller?: PipelineHostActionCaller,
  resolveBot: typeof resolveHostBot = resolveHostBot,
  /**
   * CAN-10645: chat steps admit a Bot's Primary scope (`home`) by the agent
   * action's rule, `isBotPrimaryScopeTask`; move-to-group keeps refusing it.
   */
  admitPrimaryScope = false,
): Promise<ResolvedTask> {
  if (task.kind === 'bot') {
    const bot = await resolveBot(task.botId, caller);
    const target = {
      kind: 'bot' as const,
      botId: bot.botId,
      taskId: task.taskId,
    };
    if (admitPrimaryScope && task.taskId === BOT_PRIMARY_SCOPE_ID) {
      // The Orchestrator resolves without reading the registry; the rule does.
      const { ensureBotRegistryLoaded } =
        await import('../project-discovery/bots/registry');
      await ensureBotRegistryLoaded();
    }
    if (admitPrimaryScope && isBotPrimaryScopeTask(bot.botId, task.taskId))
      return {
        target,
        scope: bot.botId === APP_ADVISOR_BOT_ID ? { appAdvisor: true } : null,
      };
    const found = await hasWorkEntry(bot.projectId, task.taskId).catch(
      (error: unknown) => {
        throw new HostTaskLookupError(target, error);
      },
    );
    if (!found) {
      throw new HostTaskNotFoundError(
        target,
        taskNotInBot(task.taskId, bot.botId),
      );
    }
    return {
      target,
      scope: bot.botId === APP_ADVISOR_BOT_ID ? { appAdvisor: true } : null,
    };
  }

  const project = await resolveHostProject(task.projectId);
  const target = {
    kind: 'project' as const,
    projectId: task.projectId,
    taskId: task.taskId,
    workspaceType: project.workspaceType,
  };
  const found = await (
    project.workspaceType === 'cowork'
      ? hasWorkEntry(project.workspaceId, task.taskId)
      : hasWorktree(project.workspaceId, task.taskId)
  ).catch((error: unknown) => {
    throw new HostTaskLookupError(target, error);
  });
  if (!found) {
    throw new HostTaskNotFoundError(
      target,
      taskNotInProject(task.taskId, task.projectId),
    );
  }
  return {
    target,
    // The sidebar service maps cowork ids in its own scope resolution.
    scope: { workspaceLocalId: task.projectId },
  };
}
