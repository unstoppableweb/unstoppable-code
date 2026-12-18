'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  CURATED_MCP_TRY_IT_SOURCE_ID,
  ACCOUNT_MCP_TRY_IT_SOURCE_ID,
  type TryItCapability,
} from '@canopy/protocol/try-it';
import {
  resolveTryItSignInGate,
  resumeTryItContinuationAfterSetup,
  sameTryItCapability,
  tryItCapabilityReadiness,
  type TryItCapabilityReadiness,
  type TryItCapabilitySnapshot,
  type TryItSignInGateState,
} from '@canopy/protocol/try-it/continuation';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import {
  guestDraftStorageKey,
  peekGuestDraft,
  subscribeGuestDraft,
} from '@/lib/guest-draft-store';
import {
  cloudChatLocalId,
  cloudExternalIdOf,
} from '@/lib/cloud-client/cloud-snapshot';
import {
  markTryItLaunchContinued,
  readTryItLaunch,
  type WebTryItLaunch,
} from '@/lib/try-it/try-it-launch-store';
import {
  parseTryItContinuationSnapshot,
  readTryItContinuation,
  readTryItContinuationSnapshot,
  subscribeTryItContinuations,
  updateTryItContinuation,
  markTryItSendFailed,
  ownsStagedTryItDraft,
  writeTryItContinuation,
  type WebTryItContinuation,
} from '@/lib/try-it/try-it-continuation-store';
import { navigateToHref } from '@/lib/browser-navigation';
import type {
  readTryItConversationPage as ReadTryItConversationPage,
  WebTryItRunnerPorts,
} from '@/lib/try-it/try-it-continuation-runner';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { CHAT_SHELL_SESSION_ID } from './chat-session-key';
import { webCoreChatScope } from './web-core-cloud-chat-thread';

/**
 * Signed-in Try it setup continuation on `/chat` (CAN-4451). Mounted once by
 * the chat page; the notice itself is a separate on-demand chunk that only
 * renders what {@link CloudTryItGate} resolved here. Web has no guest chats
 * since CAN-6924, so there is no guest sign-in half (CAN-10280).
 *
 * Host state owns eligibility; the lazily loaded runner resolves fresh
 * account capabilities, stages authorized replacement chats, and reconciles
 * durable receipts. The display chunk is independent of that runner.
 */

export type TryItAccountState = 'loading' | 'signed-in';

/** Transient setup progress for one record; never persisted (CAN-4451). */
export type CloudTryItSetupPhase = 'idle' | 'active' | 'cancelled' | 'failed';

/** The signed-in setup step a chat's record waits on. */
export interface CloudTryItSetupState {
  chatExternalId: string;
  requestId: string;
  accountKey: string;
  phase: CloudTryItSetupPhase;
}

type ChatSummary = RemoteControlSessionShellState['chatSummaries'][number];
type ChatMessage = RemoteControlSessionShellState['chatMessages'][number];

export interface CloudTryItGate {
  state: TryItSignInGateState;
  capability: TryItCapability;
  /** True once the continuation was durably saved for this chat. */
  promptSaved: boolean;
  retry: 'continuation' | 'setup';
  errorMessage?: string;
  /** Set only for a signed-in chat whose own record waits on setup. */
  setup?: CloudTryItSetupState;
}

function summaryFor(
  shell: RemoteControlSessionShellState | null,
  chatExternalId: string,
): ChatSummary | undefined {
  return shell?.chatSummaries.find(
    (summary) => cloudExternalIdOf(summary.chatId) === chatExternalId,
  );
}

function userMessagesFor(
  shell: RemoteControlSessionShellState | null,
  chatExternalId: string,
): ChatMessage[] {
  return (
    shell?.chatMessages.filter(
      (message) =>
        message.role === 'user' &&
        cloudExternalIdOf(message.localChatId) === chatExternalId,
    ) ?? []
  );
}

/**
 * The completed detail-page launch that created this chat, found through the
 * chat's own unresolved selections, so provenance is never inferred from a
 * user message or from whichever capability happens to be unresolved.
 */
export function findTryItLaunchForChat(
  accountKey: string | undefined,
  chatExternalId: string,
  summary: ChatSummary | undefined,
): WebTryItLaunch | null {
  if (!accountKey) return null;
  for (const capability of summary?.pluginSelectionsDetail
    ?.unresolvedCapabilities ?? []) {
    const launch = readTryItLaunch(`account:${accountKey}`, capability);
    if (launch?.chatId === chatExternalId) return launch;
  }
  return null;
}

/**
 * The target capability's facts as the web projection knows them. Selected
 * runtime refs have no catalog identity here, so a capability is only ever
 * `unresolved` or `unknown`; unknown never authorizes a send.
 */
export function cloudTryItSnapshot(
  summary: ChatSummary | undefined,
  transcriptLoading: boolean,
): TryItCapabilitySnapshot {
  const selections = summary?.pluginSelectionsDetail;
  if (!summary || !selections || transcriptLoading)
    return { authoritative: false };
  return {
    authoritative: true,
    unresolved: selections.unresolvedCapabilities ?? [],
  };
}

export interface CloudTryItGateInput {
  chatExternalId: string;
  account: TryItAccountState;
  accountKey?: string;
  shell: RemoteControlSessionShellState | null;
  transcriptLoading: boolean;
  continuation: WebTryItContinuation | null;
  setup?: CloudTryItSetupPhase;
}

function isAccountSetupCapability(capability: TryItCapability): boolean {
  return (
    capability.kind === 'mcp' &&
    (capability.sourceId === CURATED_MCP_TRY_IT_SOURCE_ID ||
      capability.sourceId === ACCOUNT_MCP_TRY_IT_SOURCE_ID)
  );
}

/**
 * Whether another continuation already owns this launch or targets this chat,
 * such as the New Task replacement whose send created it.
 */
function ownedByContinuation(
  records: ReadonlyMap<string, WebTryItContinuation>,
  launch: WebTryItLaunch,
  chatExternalId: string,
): boolean {
  for (const record of records.values())
    if (
      record.requestId === launch.requestId ||
      record.sourceRequestId === launch.requestId ||
      record.destinationChatId === chatExternalId ||
      record.host?.recreateChatId === chatExternalId
    )
      return true;
  return false;
}

function isExistingChatSetup(
  record: WebTryItContinuation | null,
  chatExternalId: string,
): record is WebTryItContinuation {
  return (
    record !== null &&
    record.status === 'setup-required' &&
    record.sourceChatId === chatExternalId &&
    (record.destinationChatId === undefined ||
      record.destinationChatId === chatExternalId) &&
    record.host?.handoff === undefined &&
    isAccountSetupCapability(record.capability)
  );
}

/** Pure: what the composer shows for one chat. `null` hides it. */
export function resolveCloudTryItGate(
  input: CloudTryItGateInput,
): CloudTryItGate | null {
  const { chatExternalId, continuation } = input;
  const capability = continuation?.capability ?? null;
  if (!capability) return null;
  const summary = summaryFor(input.shell, chatExternalId);
  const readiness: TryItCapabilityReadiness = tryItCapabilityReadiness(
    capability,
    cloudTryItSnapshot(summary, input.transcriptLoading),
  );
  // V1 shows the first send's user row only after transcript bootstrap.
  const hasUserTurn = userMessagesFor(input.shell, chatExternalId).length > 0;
  const state = resolveTryItSignInGate({
    account: input.account,
    ...(input.accountKey === undefined ? {} : { accountKey: input.accountKey }),
    chatId: chatExternalId,
    capability,
    transcriptLoading: input.transcriptLoading,
    // A continuation exists only after its launch settled.
    initialAttemptSettled: continuation !== null,
    hasUserTurn,
    staged: continuation?.intent === 'select-capability',
    readiness,
    // Only a guest signs in; a signed-in gate never reads this.
    authentication: 'idle',
    ...(input.setup === undefined ? {} : { setup: input.setup }),
    continuation,
  });
  if (state === 'hidden') return null;
  const setup: CloudTryItSetupState | null =
    input.account === 'signed-in' &&
    input.accountKey !== undefined &&
    isExistingChatSetup(continuation, chatExternalId) &&
    (state === 'setup-required' || state === 'authorizing' || state === 'retry')
      ? {
          chatExternalId,
          requestId: continuation.requestId,
          accountKey: input.accountKey,
          phase: input.setup ?? 'idle',
        }
      : null;
  return {
    state,
    capability,
    promptSaved: continuation !== null,
    retry: setup ? 'setup' : 'continuation',
    ...(setup ? { setup } : {}),
    ...(continuation?.failure === 'handoff-blocked'
      ? {
          errorMessage:
            'Open chat to continue your saved draft, then try again.',
        }
      : {}),
  };
}

/**
 * A fresh continuation for this launch, or the existing one when it still
 * belongs to it, so repeated activation never mints a second request id.
 */
export function continuationForLaunch(input: {
  existing: WebTryItContinuation | null;
  launch: WebTryItLaunch;
  chatExternalId: string;
  sourceSessionId: string;
  accountKey: string;
  nowMs: number;
}): WebTryItContinuation {
  const { existing, launch } = input;
  if (
    existing &&
    existing.sourceRequestId === launch.requestId &&
    existing.sourceAccountKey === input.accountKey &&
    sameTryItCapability(existing.capability, launch.capability) &&
    existing.status !== 'completed'
  )
    return existing;
  return {
    version: 1,
    ...(launch.operation === 'stage-draft'
      ? { intent: 'select-capability' as const }
      : {}),
    sourceChatId: input.chatExternalId,
    sourceSessionId: input.sourceSessionId,
    sourceAccountKey: input.accountKey,
    capability: launch.capability,
    sourceRequestId: launch.requestId,
    requestId: crypto.randomUUID(),
    prompt: launch.prompt,
    createdAtMs: input.nowMs,
    status: 'pending',
    host: { recreateChatId: crypto.randomUUID() },
  };
}

export interface UseTryItSignInContinuationInput {
  account: TryItAccountState;
  accountKey?: string;
  shell: RemoteControlSessionShellState | null;
  /** Chats this account reads only through a share; never bound to. */
  sharedChatIds: ReadonlySet<string>;
  transcriptPendingChatIds: readonly string[];
  sendCommand: WebTryItRunnerPorts['sendCommand'];
  /** The page's web core connection, which reads the conversation (CAN-6924). */
  webCore: WebCoreConnection | null;
}

/** The runner's ports over the hook's latest input. */
function runnerPorts(
  latest: { readonly current: UseTryItSignInContinuationInput },
  mounted: { readonly current: boolean },
  readPage: typeof ReadTryItConversationPage,
): WebTryItRunnerPorts {
  return {
    current: () => ({
      ...latest.current,
      signedIn: mounted.current && latest.current.account === 'signed-in',
    }),
    sendCommand: (request) => latest.current.sendCommand(request),
    navigate: navigateToHref,
    readConversationPage: (chatId, cursor) => {
      const { webCore, shell } = latest.current;
      return readPage(
        webCore,
        shell === null
          ? null
          : (webCoreChatScope(shell, cloudChatLocalId(chatId)) ?? 'absent'),
        chatId,
        cursor,
      );
    },
  };
}

export interface TryItSignInContinuation {
  gateFor(chatId: string): CloudTryItGate | null;
  retryContinuation(chatId: string): void;
  handoffGate: CloudTryItGate | null;
  retryHandoff(): void;
  /** Records this tab's transient setup progress for one record. */
  setSetupPhase(requestId: string, phase: CloudTryItSetupPhase): void;
  /**
   * Requeues the chat's `setup-required` record once and runs it through the
   * runner's coordination. False when another call (or tab) already did, the
   * record was replaced, or the account changed.
   */
  resumeAfterSetup(chatId: string, requestId: string): boolean;
}

function setupPhaseKey(accountKey: string, requestId: string): string {
  return `${accountKey}\u0000${requestId}`;
}

function serverSnapshot(): string {
  return '[]';
}

/**
 * The New Task draft slot a staged replacement hands off to. Subscribe to
 * draft writes directly: edits need not also change a continuation record.
 */
function subscribeHandoffDraft(listener: () => void): () => void {
  return subscribeGuestDraft(CHAT_SHELL_SESSION_ID, listener);
}

function readHandoffDraft(): string | null {
  try {
    return window.localStorage.getItem(
      guestDraftStorageKey(CHAT_SHELL_SESSION_ID),
    );
  } catch {
    return null;
  }
}

function serverDraftSnapshot(): null {
  return null;
}

function serverOffline(): null {
  return null;
}

function noop(): void {}

export function useTryItSignInContinuation(
  input: UseTryItSignInContinuationInput,
): TryItSignInContinuation {
  const {
    account,
    accountKey,
    shell,
    sharedChatIds,
    transcriptPendingChatIds,
    webCore,
  } = input;
  // Keyed by account and request, so an account change never carries a
  // phase (or a cancellation) to another account's record.
  const [setupPhases, setSetupPhases] = useState<
    Readonly<Record<string, CloudTryItSetupPhase>>
  >({});
  // Re-derive after any write here or in another tab.
  const snapshot = useSyncExternalStore(
    subscribeTryItContinuations,
    readTryItContinuationSnapshot,
    serverSnapshot,
  );
  const records = useMemo(
    () => parseTryItContinuationSnapshot(snapshot),
    [snapshot],
  );
  const handoffDraftSnapshot = useSyncExternalStore(
    subscribeHandoffDraft,
    readHandoffDraft,
    serverDraftSnapshot,
  );
  const handoffDraft = useMemo(
    () =>
      handoffDraftSnapshot === null
        ? null
        : peekGuestDraft(CHAT_SHELL_SESSION_ID),
    [handoffDraftSnapshot],
  );
  const latest = useRef(input);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    latest.current = input;
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const pendingTranscripts = useMemo(
    () => new Set(transcriptPendingChatIds.map(cloudExternalIdOf)),
    [transcriptPendingChatIds],
  );

  const gateFor = useCallback(
    (chatId: string): CloudTryItGate | null => {
      const chatExternalId = cloudExternalIdOf(chatId);
      if (sharedChatIds.has(chatExternalId)) return null;
      const own = records.get(chatExternalId);
      const setup =
        accountKey !== undefined && own
          ? setupPhases[setupPhaseKey(accountKey, own.requestId)]
          : undefined;
      return resolveCloudTryItGate({
        chatExternalId,
        account,
        ...(accountKey === undefined ? {} : { accountKey }),
        shell,
        transcriptLoading: pendingTranscripts.has(chatExternalId),
        continuation:
          records.get(chatExternalId) ??
          [...records.values()].find(
            (record) => record.destinationChatId === chatExternalId,
          ) ??
          null,
        ...(setup === undefined ? {} : { setup }),
      });
    },
    [
      account,
      accountKey,
      shell,
      sharedChatIds,
      pendingTranscripts,
      records,
      setupPhases,
    ],
  );

  // A signed-in launch that needs account setup keeps its continuation,
  // only for its own unresolved chat.
  useEffect(() => {
    if (account !== 'signed-in' || !accountKey || !shell) return;
    for (const summary of shell.chatSummaries) {
      const chatExternalId = cloudExternalIdOf(summary.chatId);
      if (
        sharedChatIds.has(chatExternalId) ||
        pendingTranscripts.has(chatExternalId) ||
        readTryItContinuation(chatExternalId)
      )
        continue;
      const launch = findTryItLaunchForChat(
        accountKey,
        chatExternalId,
        summary,
      );
      if (
        launch?.status !== 'completed' ||
        (userMessagesFor(shell, chatExternalId).length === 0 &&
          launch.operation !== 'stage-draft') ||
        launch.continued ||
        !isAccountSetupCapability(launch.capability) ||
        ownedByContinuation(records, launch, chatExternalId)
      )
        continue;
      const readiness = tryItCapabilityReadiness(
        launch.capability,
        cloudTryItSnapshot(summary, false),
      );
      if (readiness !== 'unresolved' && readiness !== 'needs-account') continue;
      const saved = writeTryItContinuation({
        ...continuationForLaunch({
          existing: null,
          launch,
          chatExternalId,
          sourceSessionId: summary.chatId,
          accountKey,
          nowMs: Date.now(),
        }),
        destinationAccountKey: accountKey,
        status: 'setup-required',
      });
      if (saved) markTryItLaunchContinued(launch);
    }
  }, [account, accountKey, shell, sharedChatIds, pendingTranscripts, records]);

  const run = useCallback((chatExternalId: string): void => {
    void import('@/lib/try-it/try-it-continuation-runner')
      .then(({ runWebTryItContinuation, readTryItConversationPage }) =>
        runWebTryItContinuation(
          chatExternalId,
          runnerPorts(latest, mounted, readTryItConversationPage),
        ),
      )
      .catch(() => markTryItSendFailed(chatExternalId));
  }, []);
  const attempted = useRef(new Set<string>());
  // A run that found no online connection runs again on the next connection,
  // keyed by its generation so a drop and reconnect is a new key.
  const webCoreLive = useSyncExternalStore(
    useCallback(
      (listener: () => void) => webCore?.subscribe(listener) ?? noop,
      [webCore],
    ),
    () => {
      const snapshot = webCore?.getSnapshot();
      return snapshot?.state === 'online' ? snapshot.generation : null;
    },
    serverOffline,
  );
  // null while the shell loads, so loading to an empty chat list reruns too.
  const shellReadiness =
    shell === null
      ? null
      : shell.chatSummaries
          .map(
            (summary) =>
              `${summary.chatId}/${summary.workspaceLocalId}/${summary.worktreeLocalId}`,
          )
          .join('|');
  useEffect(() => {
    if (account !== 'signed-in' || !accountKey) return;
    // Settled records never run, so they never need the runner chunk. A
    // setup-required record waits in its chat, and runs only once that chat
    // is gone so it can leave New Task's notice (CAN-10281).
    const loadedShell = latest.current.shell;
    const candidates = [...records.values()].filter(
      (record) =>
        record.status !== 'completed' &&
        (record.status !== 'setup-required' ||
          (loadedShell !== null &&
            !summaryFor(loadedShell, record.sourceChatId))),
    );
    if (candidates.length === 0) return;
    let cancelled = false;
    const process = async (): Promise<void> => {
      const { runWebTryItContinuation, readTryItConversationPage } =
        await import('@/lib/try-it/try-it-continuation-runner');
      for (const record of candidates) {
        if (cancelled) continue;
        const key = JSON.stringify([
          accountKey,
          record.requestId,
          shellReadiness,
          webCoreLive,
        ]);
        if (
          record.destinationAccountKey !== accountKey ||
          attempted.current.has(key)
        )
          continue;
        attempted.current.add(key);
        await runWebTryItContinuation(
          record.sourceChatId,
          runnerPorts(latest, mounted, readTryItConversationPage),
        );
      }
    };
    void process().catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [account, accountKey, records, shellReadiness, webCoreLive, run]);

  const retryContinuation = useCallback(
    (chatId: string): void => {
      const externalId = cloudExternalIdOf(chatId);
      const record =
        records.get(externalId) ??
        [...records.values()].find(
          (entry) => entry.destinationChatId === externalId,
        );
      if (record) run(record.sourceChatId);
    },
    [records, run],
  );

  const setSetupPhase = useCallback(
    (requestId: string, phase: CloudTryItSetupPhase): void => {
      if (accountKey === undefined) return;
      const key = setupPhaseKey(accountKey, requestId);
      setSetupPhases((current) =>
        current[key] === phase ? current : { ...current, [key]: phase },
      );
    },
    [accountKey],
  );

  const resumeAfterSetup = useCallback(
    (chatId: string, requestId: string): boolean => {
      const current = latest.current;
      if (current.account !== 'signed-in' || !current.accountKey) return false;
      const signedInKey = current.accountKey;
      const chatExternalId = cloudExternalIdOf(chatId);
      const waiting = (record: WebTryItContinuation | null): boolean =>
        record?.requestId === requestId &&
        isExistingChatSetup(record, chatExternalId) &&
        record.destinationAccountKey === signedInKey &&
        sameTryItCapability(
          record.capability,
          records.get(chatExternalId)?.capability ?? record.capability,
        );
      // Read and write run in one synchronous step, so only the call that
      // performs the write runs it here; another tab's concurrent write is
      // settled by the runner's lock.
      if (!waiting(readTryItContinuation(chatExternalId))) return false;
      const resumed = updateTryItContinuation(
        chatExternalId,
        requestId,
        (record) =>
          waiting(record) ? resumeTryItContinuationAfterSetup(record) : record,
      );
      if (resumed?.status !== 'pending') return false;
      // The recovery effect may already have attempted this request id, so
      // the run is explicit rather than left to that effect.
      run(chatExternalId);
      return true;
    },
    [run, records],
  );

  const handoffRecord =
    account === 'signed-in'
      ? [...records.values()].find(
          (record) =>
            record.destinationAccountKey === accountKey &&
            record.status !== 'completed' &&
            // New Task owns the next step: its draft is ready to send.
            !(
              record.status === 'pending' &&
              ownsStagedTryItDraft(record, handoffDraft, accountKey)
            ) &&
            (record.host?.handoff !== undefined ||
              !summaryFor(shell, record.sourceChatId)),
        )
      : undefined;
  const handoffGate: CloudTryItGate | null = handoffRecord
    ? {
        state:
          handoffRecord.status === 'setup-required'
            ? 'setup-required'
            : handoffRecord.status === 'sending'
              ? 'continuing'
              : 'retry',
        capability: handoffRecord.capability,
        promptSaved: true,
        retry: 'continuation',
        ...(handoffRecord.failure === 'handoff-blocked'
          ? {
              errorMessage:
                'Open chat to continue your saved draft, then try again.',
            }
          : {}),
      }
    : null;
  return {
    gateFor,
    retryContinuation,
    handoffGate,
    retryHandoff: () => {
      if (handoffRecord) run(handoffRecord.sourceChatId);
    },
    setSetupPhase,
    resumeAfterSetup,
  };
}
