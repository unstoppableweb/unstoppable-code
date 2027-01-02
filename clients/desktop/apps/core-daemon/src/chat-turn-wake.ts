import { createHash } from 'node:crypto';
import {
  CORE_CHAT_TURN_LAUNCH_WAKE_REFUSALS,
  chatTurnWakeNamespace,
  type SpawnedBy,
} from '@canopy/protocol/canopy-core';
import { withInterruptedTurn } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-succession';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  neverHadItsPrompt,
  ranAfter,
  type ChatTurnLaunchAttemptRecord,
  type ChatTurnLaunchAttemptsView,
  type ChatTurnRunOutcome,
} from './chat-host-ports';
import { DAEMON_CHAT_TURN_DIFF_TIMEOUT_MS } from './chat-turn-diffs';
import {
  daemonTurnTimerEndMutations,
  daemonTurnTimerId,
} from './chat-turn-wait-timer';

type State = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type Runtime = NonNullable<State['runtimeByChatId'][string]>;
type Mutation = Parameters<ChatStateV2Repository['transact']>[1][number];

export const DAEMON_CHAT_WAKE_REFUSALS = [
  ...CORE_CHAT_TURN_LAUNCH_WAKE_REFUSALS,
  'wake_stopped',
  'host_unavailable',
] as const;
export type DaemonChatWakeRefusal = (typeof DAEMON_CHAT_WAKE_REFUSALS)[number];

export interface DaemonChatWakeRequest {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly afterTurnRunId: string;
  readonly providerTurnId: string;
  readonly cause?: SpawnedBy;
  readonly host?: 'electron_main';
}

export const DAEMON_CHAT_WAKE_SETTLE_RETRY_MS = 250;
export const DAEMON_CHAT_WAKE_SETTLE_LIMIT_MS =
  DAEMON_CHAT_TURN_DIFF_TIMEOUT_MS + 10_000;

export function daemonChatWakeNamespace(
  afterTurnRunId: string,
  providerTurnId: string,
): string {
  return chatTurnWakeNamespace(afterTurnRunId, providerTurnId, (input) =>
    createHash('sha256').update(input).digest('hex'),
  );
}

function neverRan(
  record: ChatTurnLaunchAttemptRecord,
  host: DaemonChatWakeRequest['host'],
): boolean {
  if (!record.claim?.host) return neverHadItsPrompt(record);
  return (
    host !== undefined &&
    (record.state === 'rejected' ||
      record.state === 'stopped' ||
      record.state === 'parked' ||
      (record.state === 'ended' && record.promptNotHandedOver === true))
  );
}

export type DaemonChatWakeCheck =
  | { readonly kind: 'refused'; readonly reason: DaemonChatWakeRefusal }
  | { readonly kind: 'replay'; readonly record: ChatTurnLaunchAttemptRecord }
  | { readonly kind: 'open'; readonly ended: ChatTurnLaunchAttemptRecord };

export function checkDaemonChatWake(
  state: State,
  view: ChatTurnLaunchAttemptsView,
  request: DaemonChatWakeRequest,
  foregroundHeld: boolean,
): DaemonChatWakeCheck {
  const { chatId } = request;
  const replay = view.forWake(
    chatId,
    daemonChatWakeNamespace(request.afterTurnRunId, request.providerTurnId),
  );
  if (replay) return { kind: 'replay', record: replay };
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab || tab.kind === 'file' || tab.readOnly)
    return { kind: 'refused', reason: 'wake_chat_closed' };
  const ended = view.forRun(chatId, request.afterTurnRunId);
  if (
    !ended ||
    ended.claim?.host !== request.host ||
    ended.scoped ||
    ended.wake?.providerTurnId === request.providerTurnId
  )
    return { kind: 'refused', reason: 'wake_not_after_turn' };
  const { records } = view.toLedger();
  for (const later of records) {
    if (later.chatId !== chatId || !later.claim || !ranAfter(later, ended))
      continue;
    if (
      later.state !== 'claimed' &&
      (later.acceptedRevision === undefined ||
        later.promptNotHandedOver === true) &&
      neverRan(later, request.host)
    )
      continue;
    return {
      kind: 'refused',
      reason:
        later.state === 'claimed' || later.state === 'accepted'
          ? 'wake_busy'
          : 'wake_not_after_turn',
    };
  }
  if (ended.state === 'accepted') {
    return {
      kind: 'refused',
      reason: foregroundHeld ? 'wake_busy' : 'wake_stop_settling',
    };
  }
  if (ended.state !== 'ended')
    return { kind: 'refused', reason: 'wake_not_after_turn' };
  if (foregroundHeld) return { kind: 'refused', reason: 'wake_busy' };
  return { kind: 'open', ended };
}

export function daemonChatWakeRecord(
  view: ChatTurnLaunchAttemptsView,
  request: DaemonChatWakeRequest,
  ended: ChatTurnLaunchAttemptRecord,
  attemptRef: string,
  turnRunId: string,
  main?: {
    readonly launchRequestId: string;
    readonly intent: ChatTurnLaunchAttemptRecord['intent'];
  },
): Omit<ChatTurnLaunchAttemptRecord, 'revision'> {
  return {
    attemptRef,
    admissionGeneration: view.nextGeneration(),
    chatId: request.chatId,
    messageId: ended.messageId,
    eventNamespace: daemonChatWakeNamespace(
      request.afterTurnRunId,
      request.providerTurnId,
    ),
    state: 'accepted',
    ...(main?.intent && { intent: main.intent }),
    ...(ended.automationRun && { automationRun: true as const }),
    ...(ended.automationGrants && { automationGrants: ended.automationGrants }),
    ...(ended.agentSessionRules && {
      agentSessionRules: ended.agentSessionRules,
    }),
    claim: {
      ...(request.host && { host: request.host }),
      launchRequestId:
        main?.launchRequestId ?? `wake:${request.providerTurnId}`,
      intentDigest: ended.claim?.intentDigest ?? 'wake',
      turnRunId,
    },
    wake: {
      afterTurnRunId: request.afterTurnRunId,
      providerTurnId: request.providerTurnId,
      ...(request.cause && { cause: request.cause }),
    },
  };
}

export function daemonChatWakeOpenMutations(
  state: State,
  chatId: string,
  anchorMessageId: string,
  turnRunId: string,
  cause: SpawnedBy | undefined,
  now: number,
): Mutation[] {
  const runtime: Runtime = state.runtimeByChatId[chatId] ?? {
    status: 'idle',
    queuedMessageIds: [],
  };
  return [
    {
      type: 'message.upserted',
      chatId,
      message: {
        id: daemonTurnTimerId(turnRunId),
        role: 'system',
        timestamp: now,
        blocks: [
          {
            type: 'turn_timer',
            turnId: turnRunId,
            ...(cause && { spawnedBy: cause }),
            startedAt: now,
            completedAt: null,
          },
        ],
      },
    },
    {
      type: 'runtime.patched',
      chatId,
      runtime: {
        ...runtime,
        queuedMessageIds: runtime.queuedMessageIds ?? [],
        status: 'streaming',
        activeTurn: { userMessageId: anchorMessageId, startedAt: now },
        lastActivityAt: now,
        error: undefined,
      },
    },
  ];
}

export function daemonChatWakeOutcome(
  record: ChatTurnLaunchAttemptRecord | undefined,
  reported: ChatTurnRunOutcome,
  incomplete: boolean,
): ChatTurnRunOutcome {
  const outcome =
    record?.state === 'ended' ? (record.outcome ?? reported) : reported;
  return outcome === 'completed' && (incomplete || record?.transcriptIncomplete)
    ? 'failed'
    : outcome;
}

type InterruptedTurns = State['tabsFile']['tabs'][number]['interruptedTurns'];

export function withInterruptedWake(
  turns: InterruptedTurns,
  turnRunId: string,
): NonNullable<InterruptedTurns> {
  return {
    ...turns,
    [`${daemonTurnTimerId(turnRunId)}:wake`]: { abandoned: true },
  };
}

export function daemonChatWakeTimerEndMutations(
  state: State,
  chatId: string,
  turnRunId: string,
  endedAt: number,
  outcome: ChatTurnRunOutcome,
): Mutation[] {
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab) return [];
  const timer = daemonTurnTimerEndMutations(
    tab.messages,
    chatId,
    turnRunId,
    endedAt,
    outcome,
  );
  if (outcome !== 'interrupted' || timer.length === 0) return timer;
  return [
    ...timer,
    {
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: {
        interruptedTurns: withInterruptedWake(tab.interruptedTurns, turnRunId),
      },
    },
  ];
}

export function daemonChatWakeResumeOffer(
  state: State,
  timer: readonly Mutation[],
  { chatId, messageId }: ChatTurnLaunchAttemptRecord,
): Mutation[] {
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab || tab.kind === 'file') return [];
  let turns = tab.interruptedTurns;
  for (const mutation of timer)
    if (mutation.type === 'tab.metadata_patched')
      turns = mutation.patch.interruptedTurns ?? turns;
  return [
    {
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: {
        interruptedTurns: withInterruptedTurn(turns, messageId),
      },
    },
  ];
}

export function daemonChatWakeEndMutations(
  state: State,
  chatId: string,
  anchorMessageId: string,
  outcome: ChatTurnRunOutcome,
  now: number,
): Mutation[] {
  const runtime = state.runtimeByChatId[chatId];
  if (
    !runtime ||
    (runtime.activeTurn?.userMessageId ?? anchorMessageId) !== anchorMessageId
  )
    return [];
  return [
    {
      type: 'runtime.patched',
      chatId,
      runtime: {
        ...runtime,
        activeTurn: undefined,
        status: runtime.queuedMessageIds.length > 0 ? 'queued' : outcome,
        lastActivityAt: now,
      },
    },
  ];
}

export interface DaemonChatWakeRun {
  readonly turnRunId: string;
  frame(payload: unknown, terminal: boolean): void;
  end(outcome: ChatTurnRunOutcome, offersResume?: boolean): Promise<void>;
  onStop(listener: () => void): void;
}

export type DaemonChatWakeHold =
  | { readonly held: DaemonChatWakeRun }
  | { readonly refused: DaemonChatWakeRefusal };

export interface DaemonChatWakeHost {
  hold(request: DaemonChatWakeRequest): Promise<DaemonChatWakeHold>;
  notice(
    request: Pick<DaemonChatWakeRequest, 'scope' | 'chatId'>,
    text: string,
  ): Promise<boolean>;
}

export const DAEMON_CHAT_WAKE_NOT_SAVED_BUSY =
  'Background work finished while another turn was running, so its answer could not be saved.';
export const DAEMON_CHAT_WAKE_NOT_SAVED =
  'Background work finished after this turn ended, but its answer could not be saved.';
export const DAEMON_CHAT_LATE_ANSWER_NOT_SAVED =
  'A message was read only after this turn had ended, and the answer to it could not be saved.';
export const DAEMON_CHAT_WAKE_PART_NOT_SAVED =
  'Part of the answer after background work finished was too large to save.';

type WakeHost = DaemonChatWakeHost;

const wakeHosts: WakeHost[] = [];

export function registerDaemonChatWakeHost(host: WakeHost): () => void {
  wakeHosts.unshift(host);
  return () => {
    const at = wakeHosts.indexOf(host);
    if (at >= 0) wakeHosts.splice(at, 1);
  };
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });

export async function holdDaemonChatWake(
  request: DaemonChatWakeRequest,
  limits: { readonly retryMs?: number; readonly limitMs?: number } = {},
): Promise<DaemonChatWakeHold> {
  const retryMs = limits.retryMs ?? DAEMON_CHAT_WAKE_SETTLE_RETRY_MS;
  const limitMs = limits.limitMs ?? DAEMON_CHAT_WAKE_SETTLE_LIMIT_MS;
  const started = Date.now();
  for (;;) {
    let answer: DaemonChatWakeHold = { refused: 'host_unavailable' };
    for (const host of [...wakeHosts]) {
      try {
        answer = await host.hold(request);
      } catch {
        answer = { refused: 'host_unavailable' };
      }
      if (!('refused' in answer) || answer.refused !== 'host_unavailable')
        break;
    }
    if (
      'held' in answer ||
      answer.refused !== 'wake_stop_settling' ||
      Date.now() - started >= limitMs
    )
      return answer;
    await delay(retryMs);
  }
}

export async function noticeDaemonChatWake(
  request: Pick<DaemonChatWakeRequest, 'scope' | 'chatId'>,
  text: string,
): Promise<boolean> {
  for (const host of [...wakeHosts]) {
    try {
      if (await host.notice(request, text)) return true;
    } catch {}
  }
  return false;
}

export function daemonChatWakeHostCount(): number {
  return wakeHosts.length;
}
