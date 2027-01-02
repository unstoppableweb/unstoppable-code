import { deliveredInstructions } from '@canopy/core-runtime/node/chat/state/lib/continuation-handoff';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { readCodexSpeedRecord } from '@canopy/protocol/codex-speed';
import type { WorkerAgentTurnEvent } from '@canopy/protocol/canopy-core';
import { storedAgent } from './chat-turn-provider';

const SESSION_ID_MAX = 512;
const CONVERSATION_FRAMES = new Set(['assistant', 'user', 'stream_event']);

export interface ClaudeTurnRun {
  readonly chatId: string;
  readonly attemptRef: string;
  readonly turnRunId: string;
  readonly delivers?: Parameters<typeof deliveredInstructions>[1];
  readonly stored: StoredClaudeSession;
  readonly startedWith?: string;
  readonly seeded?: true;
}

export interface StoredClaudeSession {
  readonly sessionId: string | null;
  readonly fork: boolean;
  readonly move?: {
    readonly provider: string;
    readonly executionHarness: string | null;
  };
}

type State = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type Build = Parameters<ChatStateV2Repository['transactWith']>[1];
type Mutations = Awaited<ReturnType<Build>>;
type Attempts = Parameters<Build>[2]['turnLaunchAttempts'];

export function claudeMoveOf(
  route: { readonly provider: string; readonly moved: boolean } | undefined,
  tab: { readonly providerType?: string; readonly executionHarness?: string },
): StoredClaudeSession['move'] {
  return route?.moved === true &&
    route.provider === 'claude' &&
    tab.providerType !== undefined &&
    tab.providerType !== 'claude'
    ? {
        provider: tab.providerType,
        executionHarness: tab.executionHarness ?? null,
      }
    : undefined;
}

function claudeFrameSession(event: WorkerAgentTurnEvent): string | undefined {
  if (event.kind !== 'transcript') return undefined;
  return claudePayloadSession(event.payload);
}

function claudePayloadSession(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const read = (key: string): unknown => Reflect.get(payload, key);
  const [type, sessionId] = [read('type'), read('session_id')];
  return typeof type === 'string' &&
    CONVERSATION_FRAMES.has(type) &&
    read('parent_tool_use_id') == null &&
    typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    sessionId.length <= SESSION_ID_MAX
    ? sessionId
    : undefined;
}

function sessionChange(
  state: State,
  attempts: Attempts,
  {
    chatId,
    attemptRef,
    turnRunId,
    delivers = [],
    startedWith,
    seeded,
  }: ClaudeTurnRun,
  stored: StoredClaudeSession,
  sessionId: string,
): Mutations | undefined {
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab || tab.kind === 'file') return undefined;
  const { move } = stored;
  const settlesSeed = tab.providerSwitchSeedPending === true;
  const switches =
    move !== undefined &&
    !tab.model &&
    tab.providerType !== 'claude' &&
    tab.providerType === move.provider &&
    (tab.executionHarness ?? null) === move.executionHarness;
  if (
    (!switches &&
      (storedAgent(tab) !== 'claude' ||
        (tab.executionHarness ?? 'claude') !== 'claude')) ||
    tab.staleSessionDetected !== undefined ||
    (settlesSeed && !seeded) ||
    attempts?.find(attemptRef)?.claim?.turnRunId !== turnRunId
  )
    return undefined;
  const pendingFork = tab.claudeForkSessionOnNextSend === true;
  const stores = !pendingFork && tab.sdkSessionId === sessionId;
  if (
    !stores &&
    ((tab.sdkSessionId ?? null) !== stored.sessionId ||
      pendingFork !== stored.fork)
  )
    return undefined;
  const taken = deliveredInstructions(tab, delivers);
  const instructions =
    startedWith !== undefined &&
    (switches || tab.globalInstructionsSnapshot !== startedWith)
      ? { globalInstructionsSnapshot: startedWith }
      : undefined;
  if (stores && !taken && !switches && !instructions && !settlesSeed) return [];
  const origin =
    taken?.forkedFrom ?? (pendingFork ? tab.forkedFrom : undefined);
  const forkedFrom = origin && { ...origin };
  if (pendingFork) delete forkedFrom?.resumePointRequired;
  return [
    {
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: {
        sdkSessionId: sessionId,
        ...(pendingFork && { claudeForkSessionOnNextSend: null }),
        ...(taken && {
          pendingSystemInstructions: taken.pendingSystemInstructions,
        }),
        ...(forkedFrom && { forkedFrom }),
        ...(switches && move && switchToClaude(tab, move.provider)),
        ...instructions,
        ...(settlesSeed && { providerSwitchSeedPending: null }),
      },
    },
  ];
}

type Tab = Exclude<State['tabsFile']['tabs'][number], { kind: 'file' }>;
type MetadataPatch = Extract<
  Mutations[number],
  { type: 'tab.metadata_patched' }
>['patch'];

function switchToClaude(tab: Tab, from: string): MetadataPatch {
  const retainedCodexSpeed =
    from === 'codex'
      ? readCodexSpeedRecord(tab.modelConfig, tab.codexFastModeEnabled)
      : undefined;
  return {
    providerType: 'claude',
    executionHarness: null,
    executionHarnessExplicitlyChosen: null,
    modelConfig: null,
    thinkingLevel: null,
    codexFastModeEnabled: null,
    interfaceMode: null,
    retainedCodexSpeed: retainedCodexSpeed ?? tab.retainedCodexSpeed ?? null,
    globalInstructionsSnapshot: null,
    codexReconstructionSeedId: null,
    claudeTerminal: null,
    providerSwitchSeedPending: null,
    guessedSdkSessionId: null,
  };
}

export interface ClaudeSessionSaver {
  names(event: WorkerAgentTurnEvent): boolean;
  namesData(data: unknown): boolean;
  save(
    write: (
      build: (state: State, attempts: Attempts) => Mutations,
    ) => Promise<unknown>,
  ): Promise<void>;
  unsaved(): { readonly over: string | null } | undefined;
}

export function createClaudeSessionSaver(
  run: ClaudeTurnRun,
): ClaudeSessionSaver {
  let named: string | undefined;
  let { stored } = run;
  let delivered = !run.delivers?.length;
  let movedOn = false;
  const unsaved = (): { readonly over: string | null } | undefined =>
    !movedOn &&
    named !== undefined &&
    (stored.fork || named !== stored.sessionId)
      ? { over: stored.sessionId }
      : undefined;
  const due = (): boolean =>
    unsaved() !== undefined || (!movedOn && named !== undefined && !delivered);
  return {
    unsaved,
    names: (event) => {
      const sessionId = claudeFrameSession(event);
      if (sessionId === undefined) return false;
      named = sessionId;
      return due();
    },
    namesData: (data) => {
      const sessionId = claudePayloadSession(data);
      if (sessionId === undefined) return false;
      named = sessionId;
      return due();
    },
    save: async (write) => {
      const sessionId = named;
      if (sessionId === undefined || !due()) return;
      const answer: { chat?: 'saved' | 'moved_on' } = {};
      await write((state, attempts) => {
        const change = sessionChange(state, attempts, run, stored, sessionId);
        answer.chat = change ? 'saved' : 'moved_on';
        return change ?? [];
      });
      if (answer.chat === 'moved_on') movedOn = true;
      if (answer.chat === 'saved') {
        stored = { sessionId, fork: false };
        delivered = true;
      }
    },
  };
}
