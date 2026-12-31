import type { QueueLaunchWait } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { CoreClaudeTerminalState } from '@canopy/protocol/canopy-core';
import { getProviderForModel } from './chat-repository-port';
import type { ChatTab } from './chat-turn-dispatch-match';

type SavedTerminal = NonNullable<ChatTab['claudeTerminal']>;
type TerminalWait = Extract<QueueLaunchWait, 'terminal_view' | 'terminal_turn'>;

export interface LiveClaudeTerminal extends Pick<
  CoreClaudeTerminalState,
  | 'turnState'
  | 'terminalId'
  | 'startedAt'
  | 'lastHookAt'
  | 'lastSyncAt'
  | 'readyForInput'
> {
  readonly held: boolean;
}

export interface DaemonChatTerminals {
  find(sessionKey: string): LiveClaudeTerminal | undefined;
  beginClose(sessionKey: string): (() => void) | undefined;
  isRunning(terminalId: string): boolean;
  close(terminalId: string): Promise<void>;
}

export const mayFreeClaudeTerminal = (patch: {
  readonly claudeTerminal?: Pick<SavedTerminal, 'turnState'> | null;
  readonly interfaceMode?: unknown;
}): boolean =>
  'interfaceMode' in patch ||
  ('claudeTerminal' in patch &&
    !['starting', 'running', 'cleaning_up'].includes(
      patch.claudeTerminal?.turnState ?? 'exited',
    ));

const LAUNCH_MS = 2 * 60_000;
const SETTLE_MS = 3_000;

const hasEnded = ({ turnState }: Pick<SavedTerminal, 'turnState'>): boolean =>
  turnState === 'exited' || turnState === 'error';

export function openClaudeTerminal(tab: ChatTab): SavedTerminal | undefined {
  const terminal = tab.claudeTerminal;
  if (tab.kind === 'file' || !terminal || hasEnded(terminal)) return undefined;
  const provider =
    tab.providerType ?? (tab.model ? getProviderForModel(tab.model) : 'claude');
  return provider === undefined || provider === 'claude' ? terminal : undefined;
}

export const showsClaudeTerminal = ({
  interfaceMode,
}: Pick<ChatTab, 'interfaceMode'>): boolean =>
  interfaceMode === 'claude-code' || interfaceMode === 'auto';

function isStarting(
  live: LiveClaudeTerminal | undefined,
  saved: SavedTerminal,
  now: number,
): boolean {
  if (live?.held) return !hasEnded(live);
  return (
    saved.turnState === 'starting' && now - (saved.startedAt ?? 0) < LAUNCH_MS
  );
}

function mayClose(
  state: LiveClaudeTerminal | SavedTerminal,
  now: number,
): boolean {
  if (hasEnded(state)) return true;
  if (state.turnState !== 'idle') return false;
  if (state.readyForInput !== true)
    return now - (state.startedAt ?? 0) >= LAUNCH_MS;
  return (
    now - Math.max(state.lastHookAt ?? 0, state.lastSyncAt ?? 0) >= SETTLE_MS
  );
}

async function saveEnded(
  repository: Pick<ChatStateV2Repository, 'transactWith'>,
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  sessionKey: string | undefined,
): Promise<boolean> {
  let free = false;
  await repository.transactWith(
    scope,
    (current) => {
      const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
      const terminal = tab && openClaudeTerminal(tab);
      free = !terminal || terminal.sessionKey === sessionKey;
      return terminal && free
        ? [
            {
              type: 'tab.metadata_patched',
              tabId: chatId,
              patch: { claudeTerminal: { ...terminal, turnState: 'exited' } },
            },
          ]
        : [];
    },
    { source: 'provider', chatIds: [chatId] },
  );
  return free;
}

interface FreeTerminal {
  readonly close?: string;
  readonly live?: LiveClaudeTerminal;
  readonly sessionKey?: string;
}

function readTerminal(
  tab: ChatTab,
  saved: SavedTerminal,
  terminals: DaemonChatTerminals,
): TerminalWait | FreeTerminal {
  const wait = showsClaudeTerminal(tab) ? 'terminal_view' : 'terminal_turn';
  const { sessionKey } = saved;
  const live =
    sessionKey === undefined ? undefined : terminals.find(sessionKey);
  const terminalId = live?.terminalId ?? saved.terminalId;
  const now = Date.now();
  if (terminalId === undefined)
    return isStarting(live, saved, now) ? wait : { sessionKey };
  if (!terminals.isRunning(terminalId)) return { sessionKey };
  return wait === 'terminal_view' || !mayClose(live ?? saved, now)
    ? wait
    : { close: terminalId, live, sessionKey };
}

export function heldByClaudeTerminal(
  tab: ChatTab,
  terminals: DaemonChatTerminals,
): TerminalWait | undefined {
  const saved = openClaudeTerminal(tab);
  const found = saved && readTerminal(tab, saved, terminals);
  return typeof found === 'string' ? found : undefined;
}

export async function waitForClaudeTerminal(
  repository: Pick<ChatStateV2Repository, 'getState' | 'transactWith'>,
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  terminals: DaemonChatTerminals,
  onError?: (error: unknown, context: string) => void,
): Promise<TerminalWait | undefined> {
  const { tabsFile } = await repository.getState(scope, { chatIds: [chatId] });
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  const saved = tab && openClaudeTerminal(tab);
  if (!saved) return undefined;
  const found = readTerminal(tab, saved, terminals);
  if (typeof found === 'string') return found;
  const { close, live, sessionKey } = found;
  if (close !== undefined) {
    const undo =
      live && sessionKey !== undefined
        ? terminals.beginClose(sessionKey)
        : undefined;
    if (live && !undo) return 'terminal_turn';
    try {
      await terminals.close(close);
    } catch (error) {
      undo?.();
      onError?.(error, 'chat-turn-terminal:close');
      return 'terminal_turn';
    }
  }
  return (await saveEnded(repository, scope, chatId, sessionKey))
    ? undefined
    : showsClaudeTerminal(tab)
      ? 'terminal_view'
      : 'terminal_turn';
}
