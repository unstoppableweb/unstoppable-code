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
  findProjectTask,
  type ProjectTask,
  type ProjectTaskLookupReader,
} from '@canopy/desktop-shared/lib/project-tasks';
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
      taskId?: string;
      workspaceType: WorkspaceType;
    }
  | { kind: 'bot'; botId: BotId; taskId: string };

export type PipelineHostOwnerCheck = (
  caller: PipelineHostActionCaller,
  target: PipelineHostTarget,
) => Promise<void>;

export interface ResolvedTask {
  target: PipelineHostTarget;
  scope: SidebarItemGroupScope | null;
}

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

export interface ResolvedHostBot {
  botId: BotId;
  projectId: string;
}

export interface ResolvedHostProject {
  projectId: string;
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

export async function hasWorkEntry(
  workspaceId: string,
  entryId: string,
): Promise<boolean> {
  const entry = await findHostTask(
    { workspaceId, workspaceType: 'cowork' },
    entryId,
  );
  return entry !== undefined;
}

const hostTaskReader: ProjectTaskLookupReader = {
  readWorkEntries: async (workspaceId) =>
    (await readWorkEntriesFileStrict(workspaceId)).entries,
  readWorktree: findWorktree,
};

function findHostTask(
  project: Pick<ResolvedHostProject, 'workspaceId' | 'workspaceType'>,
  taskId: string,
): Promise<ProjectTask | undefined> {
  return findProjectTask(
    { projectId: project.workspaceId, type: project.workspaceType },
    taskId,
    hostTaskReader,
  );
}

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

export async function hostProjectHasWorktree(
  project: ResolvedHostProject,
  taskId: string,
): Promise<boolean> {
  return (await findHostTask(project, taskId))?.runsIn === 'worktree';
}

export async function hostProjectWorktreeCreatedAt(
  project: ResolvedHostProject,
  taskId: string,
): Promise<string | null> {
  const task = await findHostTask(project, taskId);
  return task?.runsIn === 'worktree' ? task.createdAt : null;
}

export interface HostBotResolverDeps {
  isEnabled: () => boolean;
  readRecords: () => Promise<readonly BotRecord[]>;
  assertAccess: (caller: PipelineHostActionCaller) => Promise<void>;
}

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
    if (record.archive !== undefined)
      throw new PipelineHostRefusal(
        'not_found',
        botArchived(botId, record.name),
      );
    return { botId, projectId: projectIdForBotId(botId) };
  };
}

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

export async function resolveHostBot(
  botId: string,
  caller?: PipelineHostActionCaller,
): Promise<ResolvedHostBot> {
  const { pairedProjectRefusal } =
    await import('../automations/paired-schedule-limit');
  const refused = await pairedProjectRefusal(caller?.initiator, undefined);
  if (refused !== null) throw new PipelineHostRefusal('not_found', refused);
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

export async function resolveTask(
  task: MoveToGroupInputs['task'],
  caller?: PipelineHostActionCaller,
  resolveBot: typeof resolveHostBot = resolveHostBot,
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
  const found = await findHostTask(project, task.taskId).catch(
    (error: unknown) => {
      throw new HostTaskLookupError(target, error);
    },
  );
  if (!found) {
    throw new HostTaskNotFoundError(
      target,
      taskNotInProject(task.taskId, task.projectId),
    );
  }
  return {
    target,
    scope: { workspaceLocalId: project.workspaceId },
  };
}
