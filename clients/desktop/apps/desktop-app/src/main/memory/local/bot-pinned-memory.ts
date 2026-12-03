import { isBotProjectId, type BotId } from '@canopy/protocol/chat-targets';
import type { LocalMemoryPolicy } from './policy';

/**
 * What a Bot's pinned-project memory read checks, each answered now (BOTS-25
 * phase 03, D29, R3-D08).
 */
export interface BotPinnedMemoryDependencies {
  /** The memory policy admits the Bot's own memory: Bots on, Bot not deleted. */
  botAdmitted(botId: BotId): Promise<boolean>;
  /** The Bot's pins to saved local projects, from the Bot registry snapshot. */
  pinnedProjectIds(botId: BotId): Promise<readonly string[]>;
  /** The project's own memory policy, as its chats resolve it. */
  projectPolicy(projectId: string): Promise<LocalMemoryPolicy>;
  /** The signed-in account belongs to the organization now. */
  organizationMember(organizationId: string): Promise<boolean>;
}

/** The project memory one pinned read may use, checked at that read. */
export interface BotPinnedMemoryProject {
  projectId: string;
  workspaceId: string;
}

export interface BotPinnedMemoryAccess {
  /** The Bot's pinned project IDs in pin order, none when not admitted. */
  pinnedProjects(botId: BotId): Promise<readonly string[]>;
  /**
   * The project's memory when the Bot may read it now, or null. Every check
   * runs on every call, and any failure is null (fail closed).
   */
  access(
    botId: BotId,
    projectId: string,
  ): Promise<BotPinnedMemoryProject | null>;
}

/**
 * A Bot reads the memory of a project it is pinned to, read-only, when all of
 * these hold at the read: the Bot's own memory is admitted, the pin is still
 * there, the project's memory policy is `scoped` with private memory off, and
 * for an organization project the account still belongs to the organization.
 * A pin and the local files can outlive access to an organization project,
 * so neither one alone grants a read.
 */
export function createBotPinnedMemoryAccess(
  dependencies: BotPinnedMemoryDependencies,
): BotPinnedMemoryAccess {
  async function pinnedProjects(botId: BotId): Promise<readonly string[]> {
    try {
      if (!(await dependencies.botAdmitted(botId))) return [];
      const ids = await dependencies.pinnedProjectIds(botId);
      return Array.from(new Set(ids)).filter((id) => !isBotProjectId(id));
    } catch {
      return [];
    }
  }

  async function access(
    botId: BotId,
    projectId: string,
  ): Promise<BotPinnedMemoryProject | null> {
    try {
      if (isBotProjectId(projectId)) return null;
      if (!(await dependencies.botAdmitted(botId))) return null;
      if (!(await dependencies.pinnedProjectIds(botId)).includes(projectId))
        return null;
      const policy = await dependencies.projectPolicy(projectId);
      if (
        policy.kind !== 'scoped' ||
        policy.privateMemory ||
        policy.workspaceId !== projectId
      )
        return null;
      if (
        policy.owner !== undefined &&
        !(await dependencies.organizationMember(policy.owner.organizationId))
      )
        return null;
      return { projectId, workspaceId: policy.workspaceId };
    } catch {
      return null;
    }
  }

  return { pinnedProjects, access };
}

/** Electron main's answers: the memory policy, the Bot registry, the account. */
export function desktopBotPinnedMemoryAccess(): BotPinnedMemoryAccess {
  return createBotPinnedMemoryAccess({
    botAdmitted: async (botId) =>
      (await import('./policy')).isBotMemoryAdmitted(botId),
    pinnedProjectIds: async (botId) =>
      (await import('../../bots/visibility')).readBotPinnedProjectIds(botId),
    projectPolicy: async (projectId) =>
      (await import('./policy')).resolveLocalMemoryPolicy({
        projectId,
        worktreeId: projectId,
      }),
    organizationMember: async (organizationId) =>
      (
        await import('../../lib/app-advisor-project-agent-access')
      ).isCurrentOrganizationMember(organizationId),
  });
}
