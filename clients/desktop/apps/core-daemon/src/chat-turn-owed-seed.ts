import { renderOwedHistory } from '@canopy/core-runtime/node/chat/owed-history';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type {
  WorkerAgentHarness,
  WorkerAgentTurnEvent,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { ClaudeSessionSaver } from './chat-turn-claude-session';
import type { ChatTab } from './chat-turn-dispatch-match';
import { storedAgent } from './chat-turn-provider';
import { daemonModelContextWindow } from './preference-model-facts';

const SESSION_ID_MAX = 512;

export const OWED_HISTORY_UNREAD =
  "Couldn't bring this chat's earlier messages along, so your message wasn't sent. Try again. If it keeps failing, start a new chat.";

export type OwedSeedRepository = Partial<
  Pick<ChatStateV2Repository, 'consumeTranscript'>
>;

export function startsWithOwedHistory(
  tab: Pick<ChatTab, 'providerSwitchSeedPending' | 'staleSessionDetected'>,
  moved: boolean,
  harness: WorkerAgentHarness,
): boolean {
  return (
    (harness === 'claude' || isSeededSessionProvider(harness)) &&
    tab.providerSwitchSeedPending === true &&
    tab.staleSessionDetected === undefined &&
    !moved
  );
}

export async function readOwedSeed(
  repository: OwedSeedRepository,
  key: {
    readonly scope: { readonly projectId: string; readonly worktreeId: string };
    readonly chatId: string;
    readonly messageId: string;
  },
  model: string | null,
  copiedThrough?: string,
): Promise<string | undefined> {
  const consumeTranscript = repository.consumeTranscript?.bind(repository);
  if (!consumeTranscript) return undefined;
  const contextWindowTokens =
    model === null ? undefined : daemonModelContextWindow(model);
  return renderOwedHistory({ consumeTranscript }, key.scope, key.chatId, {
    without: key.messageId,
    ...(copiedThrough !== undefined && { after: copiedThrough }),
    ...(contextWindowTokens !== undefined && { contextWindowTokens }),
  }).catch(() => undefined);
}

export async function leftClaudeSession(
  storedSession:
    | ((scope: WorkerAgentTurnScope) => Promise<string | null>)
    | undefined,
  scope: WorkerAgentTurnScope,
  held: string | undefined,
): Promise<boolean> {
  if (held === undefined || !storedSession) return false;
  const stored = await storedSession(scope).catch(() => held);
  return stored !== held;
}

export interface SeededSessionRun {
  readonly provider: SeededSessionProvider;
  readonly chatId: string;
  readonly attemptRef: string;
  readonly turnRunId: string;
}

const SESSION_FRAMES = {
  cursor: { type: 'result', subtype: undefined, id: 'session_id' },
  codex: { type: 'thread.started', subtype: undefined, id: 'thread_id' },
  copilot: { type: 'system', subtype: 'init', id: 'session_id' },
  opencode: { type: 'system', subtype: 'init', id: 'session_id' },
} as const;

type SeededSessionProvider = keyof typeof SESSION_FRAMES;

export function isSeededSessionProvider(
  provider: string,
): provider is SeededSessionProvider {
  return Object.prototype.hasOwnProperty.call(SESSION_FRAMES, provider);
}

function startedSession(
  provider: SeededSessionProvider,
  payload: unknown,
): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const frame = SESSION_FRAMES[provider];
  if (
    Reflect.get(payload, 'type') !== frame.type ||
    Reflect.get(payload, 'subtype') === 'cancelled'
  )
    return undefined;
  if (
    frame.subtype !== undefined &&
    Reflect.get(payload, 'subtype') !== frame.subtype
  )
    return undefined;
  const sessionId: unknown = Reflect.get(payload, frame.id);
  return typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    sessionId.length <= SESSION_ID_MAX
    ? sessionId
    : undefined;
}

function showsPromptTaken(
  provider: SeededSessionProvider,
  payload: unknown,
): boolean {
  if (provider === 'cursor') return true;
  if (typeof payload !== 'object' || payload === null) return false;
  const type: unknown = Reflect.get(payload, 'type');
  if (provider === 'codex')
    return (
      typeof type === 'string' &&
      (type.startsWith('item.') || type === 'turn.completed')
    );
  return type === 'result'
    ? Reflect.get(payload, 'is_error') !== true &&
        Reflect.get(payload, 'subtype') !== 'cancelled'
    : type === 'canopy_assistant_patch' &&
        Reflect.get(payload, 'role') !== 'system';
}

export function createSeededSessionSaver(
  run: SeededSessionRun,
): ClaudeSessionSaver {
  let named: string | undefined;
  let sessionId: string | undefined;
  let checked = false;
  let settled = false;
  const noteSession = (payload: unknown): boolean => {
    named ??= startedSession(run.provider, payload);
    if (named !== undefined && showsPromptTaken(run.provider, payload))
      sessionId ??= named;
    return (
      !settled && (sessionId !== undefined || (named !== undefined && !checked))
    );
  };
  return {
    unsaved: () => undefined,
    names: (event: WorkerAgentTurnEvent) =>
      event.kind === 'transcript' && noteSession(event.payload),
    namesData: noteSession,
    save: async (write) => {
      const sdkSessionId = sessionId;
      if (named === undefined || settled) return;
      let stillOwed = false;
      await write((state, attempts) => {
        const tab = state.tabsFile.tabs.find(({ id }) => id === run.chatId);
        stillOwed =
          tab !== undefined &&
          tab.kind !== 'file' &&
          tab.providerSwitchSeedPending === true &&
          storedAgent(tab) === run.provider &&
          (tab.executionHarness ?? run.provider) === run.provider &&
          attempts?.find(run.attemptRef)?.claim?.turnRunId === run.turnRunId;
        if (!stillOwed || sdkSessionId === undefined) return [];
        return [
          {
            type: 'tab.metadata_patched',
            tabId: run.chatId,
            patch: { sdkSessionId, providerSwitchSeedPending: null },
          },
        ];
      });
      checked = true;
      settled = !stillOwed || sdkSessionId !== undefined;
    },
  };
}
