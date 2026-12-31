import { isLocalMemoryWorkspaceId } from '@canopy/desktop-shared/lib/local-memory-scope';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import {
  botMemoryScope,
  type MemoryPanelScope,
  type MemoryScopeBotsState,
} from '@canopy/ui-app/local-memory';

export interface MemorySectionScopesInput {
  readonly projectId: string;
  readonly projectName: string;
  readonly privateMemory: boolean;
  /** The person's own memories, such as "Your memories". */
  readonly userScope: MemoryPanelScope;
  /**
   * The name of the Bot this activity page belongs to, from
   * {@link memorySectionBotName}; otherwise `null`.
   */
  readonly botName: string | null;
}

/**
 * The name of the Bot whose page this is, when its Memory section lists the
 * Bot's own memory: main lists the Bot (`core.memory.scopes.list`, Bots on
 * in Labs), or the window could not read that list and the registry has a
 * live row for the page's own Bot. The second keeps the section from
 * reading as if the Bot had no memory; main checks the Bot again on every
 * read, so with Bots off the panel shows the read's error, not another
 * scope. `null` on any other page, with Bots off, or without a live row.
 */
export function memorySectionBotName(
  state: MemoryScopeBotsState,
  projectId: string,
): string | null {
  const botId = botIdForProjectId(projectId);
  if (botId === null || state.status === 'none') return null;
  const rows = state.status === 'listed' ? state.bots : state.registry;
  const bot = rows.find((candidate) => candidate.botId === botId);
  return bot && !bot.deletedAt ? bot.name : null;
}

/**
 * The scopes an activity page's Memory section lists. A Bot's page lists
 * the Bot's own memory, then the person's, which its chats also read. Any
 * other page lists the person's memories and the project's; a project with
 * private memory lists only its own, and a chat sentinel only the person's.
 */
export function memorySectionScopes({
  projectId,
  projectName,
  privateMemory,
  userScope,
  botName,
}: MemorySectionScopesInput): MemoryPanelScope[] {
  const botId = botIdForProjectId(projectId);
  if (botId !== null && botName !== null)
    return [botMemoryScope({ botId, name: botName }), userScope];
  if (!isLocalMemoryWorkspaceId(projectId)) return [userScope];
  const workspace: MemoryPanelScope = {
    scope: { scope: 'workspace', workspaceId: projectId },
    label: projectName,
    savedFor: projectName,
  };
  return privateMemory ? [workspace] : [userScope, workspace];
}

/** A different scope list is a different panel: it starts fresh. */
export function memorySectionKey(scopes: readonly MemoryPanelScope[]): string {
  return scopes
    .map(({ scope }) =>
      scope.scope === 'user'
        ? 'user'
        : scope.scope === 'bot'
          ? `bot:${scope.botId}`
          : scope.workspaceId,
    )
    .join('+');
}
