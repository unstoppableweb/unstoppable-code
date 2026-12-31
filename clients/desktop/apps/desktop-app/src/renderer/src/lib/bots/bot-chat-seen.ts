import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { readShownCustomBotId } from './bot-workspace';
import { __chatStoreSurface } from '@/stores/chat/surface';
import { useNavigationStore } from '@/stores/navigationStore';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';

export interface SeenBotChat {
  readonly projectId: string;
  readonly worktreeId: string;
}

type ShownEntrySource = () => SeenBotChat | null;

let botRendererShownEntry: ShownEntrySource | null = null;

export function setBotRendererShownEntrySource(
  source: ShownEntrySource | null,
): void {
  botRendererShownEntry = source;
}

export function seenBotChat(): SeenBotChat | null {
  const nav = useNavigationStore.getState();
  if (!nav.appAdvisorOpen || !nav.appAdvisorOnScreen) return null;
  if (__chatStoreSurface === 'app-advisor') {
    const shown = botRendererShownEntry?.() ?? null;
    return shown !== null && isBotProjectId(shown.projectId) ? shown : null;
  }
  const slice: unknown =
    useCurrentUiStateStore.getState().slices['appAdvisor.window'];
  if (typeof slice !== 'object' || slice === null) return null;
  const worktreeId: unknown = Reflect.get(slice, 'shownWorkEntryId');
  if (typeof worktreeId !== 'string' || worktreeId === '') return null;
  const botId = readShownCustomBotId(slice) ?? APP_ADVISOR_BOT_ID;
  return { projectId: projectIdForBotId(botId), worktreeId };
}

export function seenPrimaryScopeChatId(
  activeTabId: string | null | undefined,
): string | null {
  if (__chatStoreSurface === 'app-advisor') return activeTabId ?? null;
  const slice: unknown =
    useCurrentUiStateStore.getState().slices['appAdvisor.window'];
  if (typeof slice !== 'object' || slice === null) return null;
  const chatId: unknown = Reflect.get(slice, 'activeChatId');
  return typeof chatId === 'string' && chatId !== '' ? chatId : null;
}

let scopeLanding: {
  readonly projectId: string;
  readonly chatId: string | null;
  readonly token: number;
} | null = null;
let scopeLandingToken = 0;

export function beginBotScopeLanding(
  projectId: string,
  chatId: string | null = null,
): () => void {
  scopeLandingToken += 1;
  const token = scopeLandingToken;
  scopeLanding = { projectId, chatId, token };
  return (): void => {
    if (scopeLanding?.token === token) scopeLanding = null;
  };
}

export function botScopeLandingChatId(
  projectId: string,
  scope: SeenBotChatScope | undefined,
): string | undefined {
  if (scopeLanding?.projectId !== projectId) return undefined;
  return (
    scopeLanding.chatId ??
    (scope === undefined ? undefined : primaryScopeOpeningTabId(scope)) ??
    undefined
  );
}

export function primaryScopeOpeningTabId(
  scope: SeenBotChatScope,
): string | null {
  return (
    scope.tabs.find((tab) => tab.id === scope.activeTabId)?.id ??
    scope.tabs.find((tab) => tab.role === 'primary')?.id ??
    null
  );
}

export interface SeenBotChatScope {
  readonly activeTabId?: string | null;
  readonly tabs: readonly { readonly id: string; readonly role?: 'primary' }[];
}

export function isBotChatSeen(
  projectId: string,
  worktreeId: string,
  chat?: {
    readonly chatId: string;
    readonly scope: SeenBotChatScope | undefined;
  },
): boolean {
  const seen = seenBotChat();
  if (
    seen === null ||
    seen.projectId !== projectId ||
    seen.worktreeId !== worktreeId
  )
    return false;
  if (worktreeId !== BOT_PRIMARY_SCOPE_ID || chat === undefined) return true;
  const shown =
    botScopeLandingChatId(projectId, chat.scope) ??
    seenPrimaryScopeChatId(chat.scope?.activeTabId);
  if (shown !== null) return shown === chat.chatId;
  return __chatStoreSurface !== 'app-advisor';
}
