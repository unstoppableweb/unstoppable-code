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
  readonly userScope: MemoryPanelScope;
  readonly botName: string | null;
}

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
