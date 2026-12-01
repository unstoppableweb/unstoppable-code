import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  botIdForProjectId,
  isBotProjectId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { logMainProcessWarn } from '../../lib/main-process-logging';
import { readWorkspaceConfigDetailed } from '../../lib/workspace-persistence';
import { resolveMemoryWorkspaceId } from './workspace-scope';

export type LocalMemoryPolicy =
  | { kind: 'unscoped' }
  /**
   * A Bot's chat: its own Bot scope, resolved from the calling chat's
   * project ID (never from a tool argument).
   */
  | { kind: 'bot'; botId: BotId }
  | { kind: 'blocked'; workspaceId: string }
  | {
      kind: 'scoped';
      workspaceId: string;
      privateMemory: boolean;
      /** The organization project the workspace belongs to, when it has one. */
      owner?: { organizationId: string; projectId: string };
    };

async function botMemoryPolicy(projectId: string): Promise<LocalMemoryPolicy> {
  const isDefault = projectId === APP_ADVISOR_PROJECT_ID;
  const blocked: LocalMemoryPolicy = {
    kind: 'blocked',
    workspaceId: projectId,
  };
  const botId = botIdForProjectId(projectId);
  if (botId === null) return blocked;
  try {
    const { isBotsExperimentEnabled } = await import('../../bots/gate');
    if (!isBotsExperimentEnabled()) {
      return isDefault ? { kind: 'unscoped' } : blocked;
    }
    const { getBotRegistryStore, readBotRegistryLoadState } =
      await import('../../bots/registry-store');
    const { status, record } = await readBotRegistryLoadState(
      getBotRegistryStore(),
      botId,
    );
    if (
      status === 'unreadable' ||
      status === 'unsupported' ||
      record === null ||
      record.deletedAt !== null ||
      !isBotsExperimentEnabled()
    ) {
      return blocked;
    }
    return { kind: 'bot', botId };
  } catch {
    return blocked;
  }
}

/** Read the current policy at the operation boundary. */
export async function resolveLocalMemoryPolicy(options: {
  projectId: string;
  worktreeId: string;
}): Promise<LocalMemoryPolicy> {
  if (isBotProjectId(options.projectId)) {
    return botMemoryPolicy(options.projectId);
  }
  let workspaceId: string | null;
  try {
    workspaceId = await resolveMemoryWorkspaceId(options);
  } catch (error) {
    logMainProcessWarn(
      '[local-memory] project resolution failed; memory blocked',
      error,
    );
    return { kind: 'blocked', workspaceId: options.projectId };
  }
  if (workspaceId === null) {
    if (
      options.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
      options.projectId === CODE_REVIEW_CHAT_PROJECT_ID
    ) {
      return { kind: 'blocked', workspaceId: options.projectId };
    }
    return { kind: 'unscoped' };
  }
  try {
    const read = await readWorkspaceConfigDetailed(workspaceId);
    if (
      read.authority !== 'ok' ||
      read.ownerMalformed ||
      read.memoryMalformed
    ) {
      logMainProcessWarn(
        '[local-memory] project config unavailable; memory blocked',
        {
          workspaceId,
          authority: read.authority,
          ownerMalformed: read.ownerMalformed,
          memoryMalformed: read.memoryMalformed,
        },
      );
      return { kind: 'blocked', workspaceId };
    }
    const owner = read.config.owner;
    return {
      kind: 'scoped',
      workspaceId,
      privateMemory: read.config.privateMemory === true,
      ...(owner === undefined
        ? {}
        : {
            owner: {
              organizationId: owner.organizationId,
              projectId: owner.projectId,
            },
          }),
    };
  } catch (error) {
    logMainProcessWarn(
      '[local-memory] project config read failed; memory blocked',
      {
        workspaceId,
        error,
      },
    );
    return { kind: 'blocked', workspaceId };
  }
}

/**
 * Bot memory is not admitted: the Bot was deleted, never existed, its
 * registry cannot be read, or the `bots` experiment is off. One answer for
 * every case, so a refusal never says whether a Bot exists (CAN-8146).
 */
export class BotMemoryUnavailableError extends Error {
  constructor() {
    super('Choose a memory workspace.');
    this.name = 'BotMemoryUnavailableError';
  }
}

/**
 * Whether the memory policy admits the Bot's own memory now. The policy is
 * the admission for Bot memory (CAN-8146): Bot memory code checks it again
 * where it returns Bot data and, under the scope's write lock, before it
 * commits a write.
 */
export async function isBotMemoryAdmitted(botId: BotId): Promise<boolean> {
  const projectId = projectIdForBotId(botId);
  const policy = await resolveLocalMemoryPolicy({
    projectId,
    worktreeId: projectId,
  });
  return policy.kind === 'bot' && policy.botId === botId;
}

/** Rejects with {@link BotMemoryUnavailableError} unless the Bot is admitted. */
export async function assertBotMemoryAdmitted(botId: BotId): Promise<void> {
  if (!(await isBotMemoryAdmitted(botId)))
    throw new BotMemoryUnavailableError();
}
