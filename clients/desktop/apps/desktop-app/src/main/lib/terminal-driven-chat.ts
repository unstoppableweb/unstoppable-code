import {
  getModelSource,
  getProviderForModel,
  isTerminalBackedInterfaceMode,
  type ChatInterfaceMode,
  type ClaudeTerminalTurnState,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { getEffectiveClaudeChatInterfaceMode } from './claude-tui-chats';

export type TerminalDrivenChatTab = Pick<
  PersistedChatTab,
  'kind' | 'providerType' | 'model' | 'interfaceMode' | 'sdkSessionId'
>;

export function persistedTabProvider(
  tab: TerminalDrivenChatTab | undefined,
):
  | 'claude'
  | 'codex'
  | 'ollama'
  | 'cursor'
  | 'copilot'
  | 'antigravity'
  | 'opencode'
  | undefined {
  if (!tab || tab.kind === 'file') return undefined;
  return (
    tab.providerType ?? (tab.model ? getProviderForModel(tab.model) : undefined)
  );
}

export function isTerminalDrivenChat(
  tab: TerminalDrivenChatTab | undefined,
  terminalTurnState: ClaudeTerminalTurnState | undefined,
): boolean {
  if (!tab || persistedTabProvider(tab) !== 'claude') return false;
  return (
    terminalTurnState === 'starting' ||
    terminalTurnState === 'running' ||
    terminalTurnState === 'cleaning_up' ||
    (isTerminalBackedInterfaceMode(tab.interfaceMode) &&
      tab.sdkSessionId !== undefined)
  );
}

export function isTerminalBackedClaudeTab(tab: TerminalDrivenChatTab): boolean {
  const source = tab.model
    ? getModelSource(tab.model)
    : tab.providerType === 'claude' || tab.providerType === undefined
      ? 'claude-managed'
      : undefined;
  return (
    source === 'claude-managed' &&
    isTerminalBackedInterfaceMode(
      getEffectiveClaudeChatInterfaceMode(tab.interfaceMode),
    )
  );
}

export function mayBeInClaudeTerminal(tab: TerminalDrivenChatTab): boolean {
  if (tab.model && getModelSource(tab.model) !== undefined)
    return isTerminalBackedClaudeTab(tab);
  return (
    (tab.providerType ?? 'claude') === 'claude' &&
    isTerminalBackedInterfaceMode(
      getEffectiveClaudeChatInterfaceMode(tab.interfaceMode),
    )
  );
}

export async function resolveTerminalDrivenChat(target: {
  projectId: string;
  worktreeId: string;
  tab: PersistedChatTab | undefined;
}): Promise<boolean> {
  if (!target.tab || persistedTabProvider(target.tab) !== 'claude') {
    return false;
  }
  const turnState = await claudeTerminalTurnStates();
  return isTerminalDrivenChat(
    target.tab,
    turnState({ ...target, chatId: target.tab.id }),
  );
}

type TerminalTarget = Parameters<typeof resolveTerminalDrivenChat>[0];

export async function isClaudeTerminalLaunching({
  projectId,
  worktreeId,
  tab,
}: TerminalTarget): Promise<boolean> {
  if (!tab || (persistedTabProvider(tab) ?? 'claude') !== 'claude')
    return false;
  const { getClaudeTerminalSessionService } =
    await import('../integration/claude-terminal-session-service');
  return getClaudeTerminalSessionService().isLaunching(
    projectId,
    worktreeId,
    tab.id,
  );
}

export async function doesTerminalHoldSend(
  target: TerminalTarget,
): Promise<boolean> {
  return (
    (await isClaudeTerminalLaunching(target)) ||
    resolveTerminalDrivenChat(target)
  );
}

export async function claudeTerminalTurnStates(): Promise<
  (chat: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }) => ClaudeTerminalTurnState | undefined
> {
  const { getClaudeTerminalSessionService } =
    await import('../integration/claude-terminal-session-service');
  const service = getClaudeTerminalSessionService();
  return (chat) =>
    service.getState(chat.projectId, chat.worktreeId, chat.chatId)?.turnState;
}

export function isLiveClaudeTerminalTurnState(
  turnState: ClaudeTerminalTurnState | undefined,
): boolean {
  return (
    turnState === 'starting' ||
    turnState === 'running' ||
    turnState === 'cleaning_up'
  );
}

export async function leftClaudeTerminalOpen(chat: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  interfaceMode?: ChatInterfaceMode;
}): Promise<boolean> {
  if (!isTerminalBackedInterfaceMode(chat.interfaceMode)) return false;
  const turnState = (await claudeTerminalTurnStates())(chat);
  return (
    turnState !== undefined && turnState !== 'exited' && turnState !== 'error'
  );
}

export async function hasLiveClaudeTerminalTurn(chat: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): Promise<boolean> {
  return isLiveClaudeTerminalTurnState(
    (await claudeTerminalTurnStates())(chat),
  );
}

export async function liveClaudeTerminalTurnChatIds(scope: {
  projectId: string;
  worktreeId: string;
}): Promise<readonly string[]> {
  const { getClaudeTerminalSessionService } =
    await import('../integration/claude-terminal-session-service');
  return getClaudeTerminalSessionService().liveTurnChatIds(
    scope.projectId,
    scope.worktreeId,
  );
}
