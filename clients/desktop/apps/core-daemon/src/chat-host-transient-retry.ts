import { randomUUID } from 'node:crypto';
import { worktreeSavedReferences } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { CanopyHandlerContext, RuntimeModule } from '@canopy/core-runtime';
import { CANOPY_SCOPED_PRINCIPAL_PREFIX } from '@canopy/core-runtime/node';
import type { ChatQueueService } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  ChatRetryHeldError,
  createChatTransientRetryScheduler,
} from '@canopy/core-runtime/node/chat/transient-retry/scheduler';
import { keepsNoProviderSession } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import {
  namedWorkflowFiles,
  runWorkflowScopeHostWork,
  workflowScopeKind,
} from './chat-host-workflow-scopes';
import type {
  ChatRetryAccountRouting,
  ChatRetryClockPort,
  ChatRetryState,
  ChatRetryTarget,
  ChatTransientRetryScheduler,
} from '@canopy/core-runtime/node/chat/transient-retry/ports';
import type { TransientRetrySessionEvent } from '@canopy/core-runtime/node/agent/session-events';
import {
  CHAT_TRANSIENT_RETRY_DELAYS_MS,
  CHAT_TRANSIENT_RETRY_MAX_ATTEMPTS,
  computeUsageLimitResumePrompt,
  isLatestUserMessageHidden,
  USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
  type UsageLimitResumePrompt,
} from '@canopy/core-runtime/node/chat/transient-retry/policy';
import {
  CoreChatTurnLaunchIntentSchema,
  type CoreChatCliNewestTryResult,
  type CoreChatTurnLaunchRefusal,
  type PairedSender,
  type VoiceBridgeIdentity,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';
import {
  daemonClaudeAccountNow,
  daemonClaudeKeptSessions,
} from './agent-claude-kept-sessions';
import {
  hostAttachmentsOf,
  isHostAttachmentRefusal,
} from './chat-host-attachments';
import { underOwnWorktreeId } from './chat-host-queue';
import { isServiceSentAttempt } from './chat-queued-row-sender';
import type { DaemonChatInternalSend } from './chat-host-messaging';
import {
  ChatTurnLaunchAttemptsView,
  newestChatTurnRun,
} from './chat-host-ports';
import { fencedChatsOf } from './chat-recovery-fences';
import {
  isDaemonWorkflowChatScope,
  type DaemonChatTransientRetries,
} from './chat-host-sessions';
import { holdsRetrySession } from './chat-turn-dispatch-match';
import {
  latestMessageTurnId,
  latestUserMessageId,
  launchRefusalOf,
  retrySettingsHold,
  type DaemonChatRetryProof,
  type RetrySettings,
  type VouchedPayer,
  type DaemonChatTurnAttempts,
  type DaemonChatTurnLaunchResult,
  type DaemonChatTurnRun,
} from './chat-turn-launch';
import { runsOnOllama, storedAgent } from './chat-turn-provider';
import { chatTurnStarter, retryKeepsNoRecord } from './chat-turn-starter';
import { sentByScopedCaller } from './scoped-caller-families';

type Provider = Parameters<ChatTransientRetryScheduler['noteTurnEvent']>[1];
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
type ChatTab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];

interface RetrySignal {
  readonly canopy_turn_user_message_id: string;
  readonly errorClass: TransientRetrySessionEvent['errorClass'];
  readonly verdict: TransientRetrySessionEvent['verdict'];
}

export interface DaemonChatTransientRetryHostOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly getQueue: () => ChatQueueService | undefined;
  readonly attempts: Pick<
    DaemonChatTurnAttempts,
    | 'retrySettings'
    | 'payerNow'
    | 'launchRetry'
    | 'settleRun'
    | 'awaitHandoff'
    | 'retireRetry'
    | 'stop'
  >;
  readonly sendInternal: DaemonChatInternalSend;
  readonly autoRetry: () => Promise<boolean>;
  readonly devicePaired?: (
    bridge: VoiceBridgeIdentity,
    projectId: string,
  ) => Promise<boolean>;
  readonly hasLiveWork?: (target: ChatRetryTarget) => boolean;
  readonly admit?: <T>(scope: ScopeKey, run: () => Promise<T>) => Promise<T>;
  readonly delegateSent?: (target: ChatRetryTarget, id: string) => boolean;
  readonly clock?: ChatRetryClockPort;
  readonly newUserMessageId?: () => string;
  readonly policy?: {
    readonly delaysMs: readonly number[];
    readonly maxAttempts: number;
  };
  readonly onError?: (error: unknown, context: string) => void;
  readonly warn?: (message: string, details: Record<string, string>) => void;
}

const NOT_RETRIED = {
  files:
    "Canopy couldn't retry this message automatically because one of its files is no longer available. Check its files, then send it again.",
  session:
    "Canopy couldn't retry automatically because the agent had already started and its session wasn't saved. Send a message to continue.",
  account:
    "Canopy didn't retry automatically because the Claude account changed. Send a message to continue.",
  payer:
    "Canopy didn't retry automatically because the account or billing this chat uses changed, or couldn't be confirmed. Send a message to continue.",
  device:
    "Canopy didn't retry automatically because it couldn't confirm that the device this message came from is still paired and has access to this project. Send a message to continue.",
  settings:
    "Canopy didn't retry automatically because this chat's settings changed. Send a message to continue.",
  terminal:
    "Canopy didn't retry automatically because this chat is set to run in a terminal. Send a message to continue.",
  folder:
    "Canopy couldn't retry automatically because it couldn't open this chat's folder. Check that it still exists, then send a message to continue.",
  policy:
    "Canopy didn't retry automatically because your organization doesn't allow this model. Choose another model, then send a message to continue.",
  secrets:
    "Canopy didn't retry automatically because secrets are saved. Send a message to continue.",
  signIn:
    "Canopy couldn't retry automatically because it couldn't confirm this chat's sign-in. Check that the agent is signed in, then send a message to continue.",
  start:
    "Canopy couldn't start the automatic retry. Send a message to continue.",
  unknown:
    "Canopy can't tell whether its automatic retry reached the agent, so it won't send it again. Check the chat before you send a message.",
} as const;
type NotRetried = keyof typeof NOT_RETRIED;

const REFUSED_LAUNCH: Partial<Record<CoreChatTurnLaunchRefusal, NotRetried>> = {
  cwd_unbound: 'folder',
  model_policy_blocked: 'policy',
  native_auth: 'signIn',
  secrets_present: 'secrets',
};

class ChatRetryNotSentError extends Error {
  public constructor(
    public readonly why: NotRetried,
    public readonly refusal?: unknown,
  ) {
    super(`The automatic retry was not sent: ${why}.`);
    this.name = 'ChatRetryNotSentError';
  }
}

class ChatRetryNotStartedError extends Error {
  public constructor(public readonly reason?: CoreChatTurnLaunchRefusal) {
    super('The automatic retry did not start.');
    this.name = 'ChatRetryNotStartedError';
  }
}

async function noteNotRetried(
  repository: ChatStateV2Repository,
  { projectId, worktreeId, chatId }: ChatRetryTarget,
  messageId: string,
  why: NotRetried,
  timestamp: number,
  retryMessageId?: string,
): Promise<void> {
  const id = `${messageId}:not-retried`;
  await repository.transactWith(
    { projectId, worktreeId },
    ({ tabsFile, runtimeByChatId }) => {
      const tab = tabsFile.tabs.find((each) => each.id === chatId);
      if (
        !tab ||
        tab.kind === 'file' ||
        tab.messages.some((message) => message.id === id)
      )
        return [];
      const latest = latestMessageTurnId(tab.messages);
      if (
        !latest ||
        (latest !== messageId && latest !== retryMessageId) ||
        (runtimeByChatId[chatId]?.queuedMessageIds.length ?? 0) > 0
      )
        return [];
      return [
        {
          type: 'message.upserted' as const,
          chatId,
          message: {
            id,
            role: 'system' as const,
            timestamp,
            blocks: [{ type: 'text' as const, text: NOT_RETRIED[why] }],
          },
        },
      ];
    },
    { source: 'automation', chatIds: [chatId] },
  );
}

const writeRetryWarning = (
  message: string,
  details: Record<string, string>,
): void => {
  process.stderr.write(
    `${JSON.stringify({ level: 'warn', message, details })}\n`,
  );
};

export interface DaemonChatTransientRetryHost extends DaemonChatTransientRetries {
  cancel(target: ChatRetryTarget & { readonly reason: string }): boolean;
  ingest(event: TransientRetrySessionEvent): void;
  holdForUserSend(target: ChatRetryTarget): () => void;
  noteUserSend(target: ChatRetryTarget): void;
  stop(target: ChatRetryTarget, messageId: string, turnRunId?: string): void;
  stopForwarded(
    run: DaemonChatTurnRun,
    messageId: string,
    result: Promise<unknown>,
  ): void;
  owns(target: ChatRetryTarget, messageId: string): boolean;
  newestTry(
    target: ChatRetryTarget,
    messageId: string,
  ): CoreChatCliNewestTryResult;
  dispatches(target: ChatRetryTarget, messageId: string): boolean;
  stopDispatched: NonNullable<DaemonChatTransientRetries['stopDispatched']>;
  scopesOf(chatId: string, messageId: string): readonly ScopeKey[];
  stoppedLaunchOf(
    target: ChatRetryTarget,
    messageId: string,
  ): string | undefined;
  cancelMatching(
    matches: (target: ChatRetryTarget) => boolean,
    reason: string,
  ): void;
  awaitsOutcomeOf(target: ChatRetryTarget, userMessageId: string): boolean;
  clearStale(
    repository: ChatStateV2Repository,
    scope: ScopeKey,
  ): Promise<boolean>;
  idle(): Promise<void>;
  dispose(): void;
}

const readFollowUp = ({ messages }: ChatTab): boolean =>
  latestUserMessageId(messages) !== latestMessageTurnId(messages);

const MAX_KNOWN_TRIES = 2_048;

const keyOf = ({ projectId, worktreeId, chatId }: ChatRetryTarget): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

const targetOf = (key: string): ChatRetryTarget => {
  const [projectId, worktreeId, chatId] = JSON.parse(key) as [
    string,
    string,
    string,
  ];
  return { projectId, worktreeId, chatId };
};

const namesOf = (target: ChatRetryTarget): readonly ChatRetryTarget[] =>
  worktreeSavedReferences(
    target.projectId,
    underOwnWorktreeId(target).worktreeId,
  ).map((worktreeId) => ({ ...target, worktreeId }));

const isSignal = (value: unknown): value is RetrySignal =>
  typeof value === 'object' &&
  value !== null &&
  typeof Reflect.get(value, 'canopy_turn_user_message_id') === 'string' &&
  typeof Reflect.get(value, 'errorClass') === 'string';

const lastSignal = (events: readonly unknown[]): RetrySignal | undefined => {
  const signals = events.filter(isSignal);
  return signals[signals.length - 1];
};

const isTransientSignal = (signal: RetrySignal | undefined): boolean =>
  signal?.errorClass === 'provider_temporarily_unavailable' &&
  signal.verdict === 'retryable';

const isUnclassifiedSignal = (signal: RetrySignal | undefined): boolean =>
  signal?.errorClass === 'unknown' ||
  (signal?.errorClass === 'provider_temporarily_unavailable' &&
    signal.verdict !== 'retryable');

function keepsStarter(
  tab: ChatTab,
  messageId: string,
  delegateSent: (id: string) => boolean,
): boolean {
  const failed = tab.messages.find(({ id }) => id === messageId);
  if (!failed) return false;
  const again = {
    id: `again-${messageId}`,
    role: 'user' as const,
    timestamp: failed.timestamp,
    blocks: failed.blocks,
    userMessageSource: 'human' as const,
    ...(failed.botModeOrigins !== undefined && {
      botModeOrigins: failed.botModeOrigins,
    }),
    ...(retryKeepsNoRecord(failed) && {
      botModeOriginsUnrecorded: true as const,
    }),
  };
  return (
    chatTurnStarter(tab, messageId, delegateSent) ===
    chatTurnStarter({ ...tab, messages: [...tab.messages, again] }, again.id)
  );
}

function outcomeOf(
  event: unknown,
): 'success' | 'failure' | 'cancelled' | 'interrupted' | null {
  if (!isSignal(event)) return null;
  switch (event.errorClass) {
    case 'activity':
      return null;
    case 'completed':
      return 'success';
    case 'cancelled':
      return 'cancelled';
    case 'interrupted':
      return 'interrupted';
    default:
      return 'failure';
  }
}

const inItsScope = <T>(target: ChatRetryTarget, run: () => T): T =>
  runWorkflowScopeHostWork([target], run);

export function isDaemonRetryEligible(target: ChatRetryTarget): boolean {
  return (
    !isBotProjectId(target.projectId) &&
    (!isDaemonWorkflowChatScope(target) ||
      workflowScopeKind(target) === 'assistant')
  );
}

export function createDaemonChatTransientRetries(
  options: DaemonChatTransientRetryHostOptions,
): DaemonChatTransientRetryHost {
  const onError = options.onError ?? ((): void => undefined);
  const warn = options.warn ?? writeRetryWarning;
  const hasLiveWork =
    options.hasLiveWork ??
    ((target): boolean => daemonClaudeKeptSessions().hasLiveWork(target));
  const routing = new Map<string, ChatRetryAccountRouting>();
  type Origin = Omit<
    DaemonChatRetryProof,
    'isLive' | 'stoppedByPerson' | 'continuesSession'
  > & {
    readonly sessionId?: string;
    readonly pairedSender?: PairedSender;
  };
  const origins = new Map<string, Origin>();
  const stoppedOrigins = new WeakSet<Origin>();
  const dispatched = new Map<
    string,
    {
      messageId: string;
      launch: Promise<DaemonChatTurnLaunchResult>;
      readonly retries: Origin;
      launching: boolean;
      stopped: boolean;
    }
  >();
  type Generation = {
    settings?: RetrySettings;
    target: ChatRetryTarget;
    messageId: string;
    turnRunId: string;
  };
  const pending = new Map<string, Set<Generation>>();
  const stoppedInputs = new Map<string, string>();
  const ingestion = new Map<string, Promise<void>>();
  const runtimeCommits = new Map<string, Promise<void>>();
  const knownTries = new Map<
    string,
    { readonly next?: string; readonly judged?: true }
  >();
  const pairedSends = new Map<string, Set<Promise<void>>>();
  let disposed = false;

  const tryKeyOf = (target: ChatRetryTarget, messageId: string): string =>
    JSON.stringify([keyOf(target), messageId]);
  const noteTry = (
    target: ChatRetryTarget,
    messageId: string,
    learned: { readonly next: string } | { readonly judged: true },
  ): void => {
    const key = tryKeyOf(target, messageId);
    const known = knownTries.get(key);
    knownTries.delete(key);
    knownTries.set(key, { ...known, ...learned });
    for (const oldest of knownTries.keys()) {
      if (knownTries.size <= MAX_KNOWN_TRIES) break;
      knownTries.delete(oldest);
    }
  };

  const readTab = async (
    target: ChatRetryTarget,
  ): Promise<
    | {
        readonly repository: ChatStateV2Repository;
        readonly tab: ChatTab;
      }
    | undefined
  > => {
    const repository = options.getRepository();
    if (!repository) return undefined;
    const state = await repository.getState(
      { projectId: target.projectId, worktreeId: target.worktreeId },
      { chatIds: [target.chatId] },
    );
    const tab = state.tabsFile.tabs.find((each) => each.id === target.chatId);
    return tab && tab.kind !== 'file' ? { repository, tab } : undefined;
  };

  const answeredLate = async (
    target: ChatRetryTarget,
    {
      tab,
      repository,
    }: { readonly tab: ChatTab; readonly repository: ChatStateV2Repository },
  ): Promise<boolean> => {
    const failed = origins.get(keyOf(target));
    if (!failed || !readFollowUp(tab)) return false;
    const { records } = new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(target),
      0,
    ).toLedger();
    const newest = newestChatTurnRun(records, target.chatId);
    return (
      newest?.wake !== undefined &&
      newest.outcome === 'completed' &&
      newest.attemptRef !== failed.attemptRef
    );
  };

  const commitRuntime = (
    target: ChatRetryTarget,
    state: ChatRetryState,
  ): void => {
    const key = keyOf(target);
    const next = state.active
      ? {
          provider: state.provider,
          active: true,
          attempt: state.attempt,
          maxAttempts: state.maxAttempts,
          nextRetryAt: state.nextRetryAt,
          exhausted: state.exhausted,
        }
      : undefined;
    const commit = (runtimeCommits.get(key) ?? Promise.resolve())
      .then(async () => {
        const repository = options.getRepository();
        if (!repository) return;
        await repository.transactWith(
          { projectId: target.projectId, worktreeId: target.worktreeId },
          (current) => {
            const runtime = current.runtimeByChatId[target.chatId];
            const stored = runtime?.transientRetry;
            if (!runtime && !next) return [];
            if (JSON.stringify(stored) === JSON.stringify(next)) return [];
            if (!current.tabsFile.tabs.some((tab) => tab.id === target.chatId))
              return [];
            const base = runtime ?? {
              status: 'idle' as const,
              queuedMessageIds: [],
            };
            const { transientRetry: _stored, ...rest } = base;
            void _stored;
            return [
              {
                type: 'runtime.patched' as const,
                chatId: target.chatId,
                runtime: next ? { ...rest, transientRetry: next } : rest,
              },
            ];
          },
          { source: 'automation', chatIds: [target.chatId] },
        );
      })
      .catch((error: unknown) => onError(error, 'chat-retry:runtime'));
    runtimeCommits.set(key, commit);
    void commit.then(() => {
      if (runtimeCommits.get(key) === commit) runtimeCommits.delete(key);
    });
  };

  const busy = (caller: ChatRetryTarget): boolean => {
    const target = underOwnWorktreeId(caller);
    const queue = options.getQueue();
    if (!queue) return true;
    return (
      queue.isTurnActive(target) ||
      queue
        .getWorktreeSnapshots(target.projectId, target.worktreeId)
        .some((snapshot) => snapshot.chatId === target.chatId)
    );
  };

  const userSendsEnd = async (target: ChatRetryTarget): Promise<void> => {
    const key = keyOf(target);
    for (let holds = pairedSends.get(key); holds; holds = pairedSends.get(key))
      await Promise.all(holds);
  };

  const send = async (
    target: ChatRetryTarget,
    prompt: UsageLimitResumePrompt,
    userMessageId: string,
    shouldContinue: () => boolean,
  ): Promise<void> => {
    if (!isDaemonRetryEligible(target))
      throw new Error('An automatic retry is never sent to this chat.');
    const key = keyOf(target);
    const origin = origins.get(key);
    if (!origin) throw new Error('The retry has no failed turn.');
    if (hasLiveWork(target)) throw new ChatRetryHeldError();
    const { sessionId, pairedSender, ...failed } = origin;
    const holdsSession = (tab: ChatTab, id: string): boolean =>
      holdsRetrySession(tab, failed.provider ?? 'claude', id);
    const account = origin.settings?.account;
    const sameAccount = (): boolean =>
      account === undefined || account === daemonClaudeAccountNow();
    if (!sameAccount()) throw new ChatRetryNotSentError('account');
    const continues =
      !prompt.resendsUserMessage &&
      !keepsNoProviderSession({
        workspaceId: target.projectId,
        worktreeId: target.worktreeId,
      });
    if (continues) {
      const tab = (await readTab(target))?.tab;
      if (!tab || !sessionId || !holdsSession(tab, sessionId))
        throw new ChatRetryNotSentError('session');
    }
    let unpaired = false;
    const senderAllowed =
      pairedSender &&
      (async (): Promise<boolean> => {
        const { controllerDeviceId, bridgeId, ownerInstance } = pairedSender;
        const paired = await options
          .devicePaired?.(
            { controllerDeviceId, bridgeId, ownerInstance },
            target.projectId,
          )
          .catch(() => false);
        unpaired = paired !== true;
        return !unpaired;
      });
    if (senderAllowed && !(await senderAllowed()))
      throw new ChatRetryNotSentError('device');
    let payerMoved = false;
    const paidBefore = origin.settings?.payer;
    const samePayer =
      failed.provider === 'codex' && !failed.ollama
        ? async (payer: VouchedPayer | undefined): Promise<boolean> => {
            payerMoved =
              paidBefore === undefined ||
              payer?.vouched !== paidBefore ||
              (await payer.now().catch(() => undefined)) !== paidBefore;
            return !payerMoved;
          }
        : undefined;
    if (samePayer) {
      const now = await options.attempts.payerNow?.(
        { scope: target, chatId: target.chatId, messageId: userMessageId },
        failed.intent,
      );
      if (now === 'changed' || (now && !(await samePayer(now.payer))))
        throw new ChatRetryNotSentError('payer');
    }
    const files = prompt.resendsUserMessage
      ? hostAttachmentsOf(prompt)
      : undefined;
    const proof: DaemonChatRetryProof = {
      ...failed,
      ...(continues && sessionId && { continuesSession: sessionId }),
      isLive: () =>
        !disposed &&
        shouldContinue() &&
        sameAccount() &&
        origins.get(key) === origin &&
        !pairedSends.has(key) &&
        !busy(target),
      stoppedByPerson: () => stoppedOrigins.has(origin),
      ...(senderAllowed && { senderAllowed }),
      ...(samePayer && { samePayer }),
    };
    const whyNotSent = async (
      error: unknown,
    ): Promise<NotRetried | undefined> => {
      const read = await readTab(target);
      if (!read) return undefined;
      const { repository, tab } = read;
      const attempt = new ChatTurnLaunchAttemptsView(
        await repository.getTurnLaunchAttempts(target),
        0,
      ).forMessage(target.chatId, userMessageId);
      switch (attempt?.state) {
        case 'accepted':
        case 'ended':
        case 'parked':
          return undefined;
        case 'claimed':
        case 'accept_failed':
          return 'unknown';
        default:
      }
      if (attempt?.reason === 'delivery_unconfirmed') return 'unknown';
      if (attempt && tab.staleSessionDetected) return undefined;
      if (unpaired) return 'device';
      if (payerMoved) return 'payer';
      if (!sameAccount()) return 'account';
      if (!retrySettingsHold(tab, failed)) return 'settings';
      if (continues && sessionId && !holdsSession(tab, sessionId))
        return 'session';
      const refusal =
        error instanceof ChatRetryNotStartedError
          ? error.reason
          : launchRefusalOf(error);
      if (samePayer && refusal === 'billing_choice_changed') return 'payer';
      return (refusal && REFUSED_LAUNCH[refusal]) ?? 'start';
    };
    const commandId = `transient-retry-${userMessageId}`;
    const admit =
      options.admit ??
      (<T>(_scope: ScopeKey, run: () => Promise<T>): Promise<T> => run());
    await userSendsEnd(target);
    await admit(target, async () => {
      if (!shouldContinue()) return;
      const sent = await options.sendInternal({
        scope: target,
        chatId: target.chatId,
        messageId: userMessageId,
        commandId,
        text: prompt.text,
        ...(files && {
          hostAttachments:
            workflowScopeKind(target) === 'assistant'
              ? namedWorkflowFiles(files)
              : files,
        }),
        retry: proof,
      });
      if (sent.outcome !== 'applied' && sent.outcome !== 'already_applied')
        throw new Error(
          `The automatic retry was not accepted: ${sent.reason ?? sent.outcome}`,
        );
      noteTry(target, failed.messageId, { next: userMessageId });
      if (sent.turnDispatch === 'failed' || !sent.launchReceipt)
        throw new Error('The automatic retry was not dispatched.');
      const attempt = {
        scope: target,
        chatId: target.chatId,
        messageId: userMessageId,
      };
      const receipt = sent.launchReceipt;
      if (!shouldContinue()) {
        await options.attempts.retireRetry(attempt, receipt);
        return;
      }
      const release = (): void => {
        if (dispatched.get(key) === binding) dispatched.delete(key);
      };
      const binding = {
        retries: origin,
        launching: true,
        stopped: false,
        messageId: userMessageId,
        launch: options.attempts.launchRetry(attempt, {
          ...proof,
          onRunEnd: release,
          onRunResult: (run, outcome) => {
            void options.attempts
              .settleRun(run, outcome)
              .catch((error: unknown) => onError(error, 'chat-retry:settle'));
          },
        }),
      };
      dispatched.set(key, binding);
      let launched: DaemonChatTurnLaunchResult;
      try {
        launched = await binding.launch;
      } catch (error) {
        release();
        await options.attempts.retireRetry(attempt, receipt);
        throw error;
      } finally {
        binding.launching = false;
      }
      if (launched.disposition !== 'accepted') {
        release();
        throw new ChatRetryNotStartedError(
          'reason' in launched ? launched.reason : undefined,
        );
      }
    }).catch(async (error: unknown) => {
      if (isHostAttachmentRefusal(error) || !shouldContinue()) throw error;
      const why = await whyNotSent(error).catch((cause: unknown) => {
        onError(cause, 'chat-retry:note');
        return undefined;
      });
      throw why ? new ChatRetryNotSentError(why, error) : error;
    });
  };

  const tellNotRetried = async (
    target: ChatRetryTarget,
    why: NotRetried,
    isWanted: () => boolean,
    retryMessageId?: string,
  ): Promise<void> => {
    const key = keyOf(target);
    const failed = origins.get(key);
    if (!failed) return;
    await userSendsEnd(target);
    const repository = options.getRepository();
    if (!repository || !isWanted() || origins.get(key) !== failed) return;
    await noteNotRetried(
      repository,
      target,
      failed.messageId,
      why,
      options.clock?.now() ?? Date.now(),
      retryMessageId,
    ).catch((cause: unknown) => onError(cause, 'chat-retry:note'));
  };

  const scheduler = createChatTransientRetryScheduler<UsageLimitResumePrompt>(
    {
      preferences: { autoRetryTransientErrors: () => options.autoRetry() },
      hostFacts: {
        isRetryEligible: isDaemonRetryEligible,
        accountRouting: (target) => routing.get(keyOf(target)) ?? 'unknown',
        isBusy: busy,
      },
      chatReads: {
        latestInput: async (target) => {
          const read = await inItsScope(target, async () => {
            const found = await readTab(target);
            return found && !(await answeredLate(target, found))
              ? found
              : undefined;
          });
          if (!read) return null;
          const { tab } = read;
          const visible =
            !isLatestUserMessageHidden(tab.messages) &&
            !isSlackAmbientMessageId(latestUserMessageId(tab.messages) ?? '');
          const terminalBacked =
            tab.interfaceMode === 'claude-code' || tab.interfaceMode === 'auto';
          if (
            visible &&
            terminalBacked &&
            (tab.providerType ?? 'claude') === 'claude'
          )
            await inItsScope(target, () =>
              tellNotRetried(target, 'terminal', () =>
                scheduler.hasActive(target),
              ),
            );
          return {
            visible,
            provider: (fallback: Provider): Provider =>
              tab.providerType ?? fallback,
            terminalBacked,
            mustContinue: readFollowUp(tab),
            resumePrompt: (): UsageLimitResumePrompt =>
              computeUsageLimitResumePrompt(tab.messages),
          };
        },
      },
      send: {
        send: (target, prompt, userMessageId, shouldContinue) =>
          inItsScope(target, () =>
            send(target, prompt, userMessageId, shouldContinue).catch(
              async (error: unknown) => {
                if (error instanceof ChatRetryHeldError) throw error;
                const notSent = error instanceof ChatRetryNotSentError;
                onError(
                  (notSent ? error.refusal : undefined) ?? error,
                  'chat-retry:send',
                );
                const why = isHostAttachmentRefusal(error)
                  ? 'files'
                  : notSent
                    ? error.why
                    : undefined;
                if (why)
                  await tellNotRetried(
                    target,
                    why,
                    shouldContinue,
                    userMessageId,
                  );
                throw error;
              },
            ),
          ),
      },
      state: {
        emit: (target, state) =>
          inItsScope(target, () => commitRuntime(target, state)),
      },
      failurePolicy: {
        outcome: outcomeOf,
        turnUserMessageId: (event) =>
          isSignal(event) ? event.canopy_turn_user_message_id : null,
        isAgentActivity: (event) =>
          isSignal(event) && event.errorClass === 'activity',
        isTransient: (_target, _provider, events) =>
          isTransientSignal(lastSignal(events)),
        attention: (_target, _provider, events) =>
          isUnclassifiedSignal(lastSignal(events))
            ? { kind: 'non_retryable_failure' }
            : null,
      },
      clock: options.clock ?? {
        now: (): number => Date.now(),
        setTimer: (run, delayMs) => {
          const timer = setTimeout(run, delayMs);
          timer.unref?.();
          return (): void => clearTimeout(timer);
        },
      },
      newUserMessageId:
        options.newUserMessageId ?? ((): string => randomUUID()),
    },
    {
      delaysMs: options.policy?.delaysMs ?? CHAT_TRANSIENT_RETRY_DELAYS_MS,
      maxAttempts:
        options.policy?.maxAttempts ?? CHAT_TRANSIENT_RETRY_MAX_ATTEMPTS,
      continuePrompt: {
        text: USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
        resendsUserMessage: false,
      },
    },
  );

  scheduler.subscribeActivity((target, active) => {
    if (
      !active &&
      !scheduler.snapshot().some((entry) => keyOf(entry) === keyOf(target))
    )
      origins.delete(keyOf(target));
  });

  function cancel(
    target: ChatRetryTarget,
    reason: string,
    messageId?: string,
    turnRunId?: string,
  ): boolean {
    const key = keyOf(target);
    const matches = (item: Pick<Origin, 'messageId' | 'turnRunId'>): boolean =>
      messageId === undefined ||
      (item.messageId === messageId &&
        (turnRunId === undefined || item.turnRunId === turnRunId));
    const signals = pending.get(key);
    let removed = false;
    if (signals)
      for (const token of signals)
        if (matches(token)) {
          signals.delete(token);
          removed = true;
        }
    const origin = origins.get(key);
    if (
      messageId !== undefined &&
      (!origin || !matches(origin)) &&
      !scheduler.awaitsOutcomeOf(target, messageId)
    )
      return removed;
    const existed =
      removed || scheduler.hasActive(target) || origin !== undefined;
    if (origin && reason === 'stop') stoppedOrigins.add(origin);
    scheduler.cancel(target, reason);
    origins.delete(key);
    routing.delete(key);
    return existed;
  }

  const ingestOne = async (
    target: ChatRetryTarget,
    event: TransientRetrySessionEvent,
    token: Generation,
    waited = false,
  ): Promise<void> => {
    const key = keyOf(target);
    if (disposed || !pending.get(key)?.has(token)) return;
    const read = await readTab(target);
    if (!read || disposed) return;
    const { tab, repository } = read;
    if (latestMessageTurnId(tab.messages) !== event.turnId) return;
    const view = new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(target),
      0,
    );
    const attempt = view.forMessage(target.chatId, event.turnId);
    if (!attempt) {
      warn('[chat-retry] retry signal dropped: no launch record', {
        chatId: target.chatId,
        turnId: event.turnId,
      });
      return;
    }
    if (attempt.claim?.turnRunId !== event.scope.turnRunId || attempt.agentSend)
      return;
    if (attempt.state === 'claimed' && !waited) {
      await options.attempts.awaitHandoff(attempt.attemptRef);
      return ingestOne(target, event, token, true);
    }
    if (attempt.state !== 'accepted' && attempt.state !== 'ended') return;
    if (attempt.scoped || sentByScopedCaller(tab.messages, event.turnId))
      return;
    if (disposed || !pending.get(key)?.has(token)) return;
    routing.set(
      keyOf(target),
      tab.aiCreditsRouting?.active === true ? 'ai_credits' : 'native',
    );
    const assistant = workflowScopeKind(target) === 'assistant';
    const provider =
      (token.settings?.agent ?? storedAgent(tab)) === 'codex'
        ? 'codex'
        : 'claude';
    if (
      provider === 'codex' &&
      !assistant &&
      runsOnOllama(tab.providerType, tab.model ?? null)
    )
      return;
    const signal: RetrySignal = {
      canopy_turn_user_message_id: event.turnId,
      errorClass: event.errorClass,
      verdict: event.verdict,
    };
    if (isTransientSignal(signal)) {
      if (attempt.state === 'ended' && attempt.outcome !== 'failed') return;
      const intent = CoreChatTurnLaunchIntentSchema.safeParse(attempt.intent);
      if (!intent.success) return;
      if (attempt.state === 'accepted') {
        const ended = await options.attempts.settleRun(
          {
            scope: {
              projectId: target.projectId,
              worktreeId: target.worktreeId,
            },
            chatId: target.chatId,
            attemptRef: attempt.attemptRef,
            admissionGeneration: attempt.admissionGeneration,
            turnRunId: token.turnRunId,
          },
          'failed',
        );
        if (ended !== 'ended' || disposed || !pending.get(key)?.has(token))
          return;
      }
      const previous = origins.get(key);
      if (
        previous &&
        previous.turnRunId !== token.turnRunId &&
        !scheduler.awaitsOutcomeOf(target, event.turnId)
      )
        scheduler.cancel(target, 'superseded');
      if (
        attempt.scheduledRun !== undefined ||
        !keepsStarter(
          tab,
          event.turnId,
          (id) => options.delegateSent?.(target, id) === true,
        )
      ) {
        scheduler.cancel(target, 'starter');
        return;
      }
      const retried = scheduler.awaitsOutcomeOf(target, event.turnId)
        ? origins.get(key)
        : undefined;
      const sessionId =
        attempt.providerSession?.provider === provider
          ? attempt.providerSession.id
          : retried?.sessionId;
      const pairedSender = attempt.pairedSender ?? retried?.pairedSender;
      const retriesServiceSent =
        isServiceSentAttempt(attempt) || retried?.retriesServiceSent === true;
      if (!origins.has(key) || retried)
        origins.set(key, {
          messageId: event.turnId,
          turnRunId: token.turnRunId,
          attemptRef: attempt.attemptRef,
          admissionGeneration: attempt.admissionGeneration,
          intent: intent.data,
          ...(provider === 'codex' && { provider }),
          ...(assistant &&
            tab.providerType === 'ollama' && { ollama: true as const }),
          ...(token.settings && { settings: token.settings }),
          ...(sessionId && { sessionId }),
          ...(pairedSender && { pairedSender }),
          ...(retriesServiceSent && { retriesServiceSent: true as const }),
        });
    }
    scheduler.noteTurnEvent(target, provider, signal);
    if (
      !scheduler.hasActive(target) &&
      !scheduler.snapshot().some((entry) => keyOf(entry) === key)
    )
      origins.delete(key);
  };

  const stoppedLaunchOf = (
    target: ChatRetryTarget,
    messageId: string,
  ): string | undefined => {
    const binding = dispatched.get(keyOf(target));
    return binding?.stopped && binding.retries.messageId === messageId
      ? binding.messageId
      : undefined;
  };
  const owns = (target: ChatRetryTarget, messageId: string): boolean => {
    const key = keyOf(target);
    return (
      origins.get(key)?.messageId === messageId ||
      stoppedLaunchOf(target, messageId) !== undefined ||
      Array.from(pending.get(key) ?? []).some(
        (token) => token.messageId === messageId,
      )
    );
  };

  return {
    stopForwarded: (run, messageId, result) => {
      if (disposed) return;
      const { scope, chatId, turnRunId } = run;
      stoppedInputs.set(turnRunId, messageId);
      const release = (): void => {
        stoppedInputs.delete(turnRunId);
      };
      void result.then(release, release);
      cancel({ ...scope, chatId }, 'stop', messageId, turnRunId);
    },
    ingest: (event) => {
      if (disposed || stoppedInputs.get(event.scope.turnRunId) === event.turnId)
        return;
      const target: ChatRetryTarget = {
        projectId: event.scope.workspaceId,
        worktreeId: event.scope.worktreeId,
        chatId: event.scope.chatId,
      };
      if (!isDaemonRetryEligible(target)) return;
      const key = keyOf(target);
      const settings = options.attempts.retrySettings?.(event.scope.turnRunId);
      const token = {
        ...(settings && { settings }),
        target,
        messageId: event.turnId,
        turnRunId: event.scope.turnRunId,
      };
      const signals = pending.get(key) ?? new Set<Generation>();
      signals.add(token);
      pending.set(key, signals);
      const next = (ingestion.get(key) ?? Promise.resolve())
        .then(() => inItsScope(target, () => ingestOne(target, event, token)))
        .catch((error: unknown) => onError(error, 'chat-retry:ingest'));
      ingestion.set(key, next);
      void next.then(() => {
        signals.delete(token);
        if (event.errorClass !== 'activity')
          noteTry(target, event.turnId, { judged: true });
        if (ingestion.get(key) === next) {
          ingestion.delete(key);
          pending.delete(key);
        }
      });
    },
    snapshot: () => scheduler.snapshot(),
    newestTry: (target, messageId) => {
      const key = keyOf(target);
      const laterTries: string[] = [];
      let newest = messageId;
      for (;;) {
        const next = knownTries.get(tryKeyOf(target, newest))?.next;
        if (next === undefined) break;
        laterTries.push(next);
        newest = next;
      }
      const isBeingJudged = Array.from(pending.get(key) ?? []).some(
        (token) => token.messageId === newest,
      );
      const hasRetry =
        origins.get(key)?.messageId === newest && scheduler.hasActive(target);
      const isScheduled = scheduler
        .snapshot()
        .some((entry) => keyOf(entry) === key);
      if (hasRetry && isScheduled) return { laterTries, retry: 'pending' };
      const isJudged =
        knownTries.get(tryKeyOf(target, newest))?.judged === true;
      return {
        laterTries,
        retry: hasRetry || isBeingJudged || !isJudged ? 'undecided' : 'none',
      };
    },
    cancel: ({ reason, ...target }) =>
      namesOf(target)
        .map((name) => cancel(name, reason))
        .includes(true),
    dispatches: (target, messageId) =>
      dispatched.get(keyOf(target))?.messageId === messageId,
    stopDispatched: async (named, expected, context) => {
      const target =
        namesOf(named).find((name) => dispatched.has(keyOf(name))) ?? named;
      const key = keyOf(target);
      const binding = dispatched.get(key);
      if (
        !binding ||
        (expected !== undefined && expected !== binding.messageId)
      )
        return false;
      const { messageId } = binding;
      cancel(target, 'stop', messageId);
      const launched = await binding.launch.catch(() => undefined);
      if (
        launched?.disposition !== 'accepted' ||
        dispatched.get(key) !== binding
      )
        return false;
      const result = await options.attempts.stop(
        {
          scope: {
            workspaceId: target.projectId,
            worktreeId: target.worktreeId,
          },
          messageId,
          eventNamespace: 'initial',
          attemptRef: launched.attemptRef,
          admissionGeneration: launched.admissionGeneration,
          turnRunId: launched.turnRunId,
          stopRequestId: `chat-stop:${launched.attemptRef}`,
        },
        context,
      );
      if (dispatched.get(key) === binding) dispatched.delete(key);
      return result === 'stopped';
    },
    stop: (target, messageId, runId) => {
      for (const name of namesOf(target)) {
        const binding = dispatched.get(keyOf(name));
        if (
          binding?.launching &&
          binding.retries.messageId === messageId &&
          (runId === undefined || binding.retries.turnRunId === runId)
        )
          binding.stopped = true;
        cancel(name, 'stop', messageId, runId);
      }
    },
    owns,
    scopesOf: (chatId, messageId) =>
      [...new Set([...origins, ...dispatched, ...pending].map(([key]) => key))]
        .map(targetOf)
        .filter((target) => target.chatId === chatId && owns(target, messageId))
        .map(({ projectId, worktreeId }) => ({ projectId, worktreeId })),
    stoppedLaunchOf: (target, messageId) =>
      namesOf(target)
        .map((name) => stoppedLaunchOf(name, messageId))
        .find((launched) => launched !== undefined),
    holdForUserSend: (target) => {
      const keys = namesOf(target).map(keyOf);
      let release: () => void = (): void => undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      for (const key of keys) {
        const holds = pairedSends.get(key) ?? new Set<Promise<void>>();
        holds.add(hold);
        pairedSends.set(key, holds);
      }
      return (): void => {
        for (const key of keys) {
          const holds = pairedSends.get(key);
          if (holds?.delete(hold) && holds.size === 0) pairedSends.delete(key);
        }
        release();
      };
    },
    noteUserSend: (target) => {
      for (const name of namesOf(target)) cancel(name, 'manual-send');
    },
    cancelMatching: (matches, reason) => {
      for (const signals of pending.values())
        for (const token of signals)
          if (matches(token.target)) signals.delete(token);
      scheduler.cancelMatching(matches, reason);
    },
    awaitsOutcomeOf: (target, userMessageId) =>
      scheduler.awaitsOutcomeOf(target, userMessageId),
    clearStale: async (repository, scope) => {
      const stored = await repository.getState(scope);
      if (
        !stored.tabsFile.tabs.some(
          (tab) => stored.runtimeByChatId[tab.id]?.transientRetry !== undefined,
        )
      )
        return false;
      let cleared = false;
      await repository.transactWith(
        scope,
        (current) => {
          const fenced = fencedChatsOf(repository, scope);
          const mutations = current.tabsFile.tabs.flatMap((tab) => {
            const runtime = current.runtimeByChatId[tab.id];
            if (runtime?.transientRetry === undefined || fenced.has(tab.id))
              return [];
            const isLive = namesOf({ ...scope, chatId: tab.id }).some(
              (target) =>
                scheduler.hasActive(target) ||
                runtimeCommits.has(keyOf(target)) ||
                scheduler
                  .snapshot()
                  .some((entry) => keyOf(entry) === keyOf(target)),
            );
            if (isLive) return [];
            const { transientRetry: _stale, ...rest } = runtime;
            void _stale;
            return [
              {
                type: 'runtime.patched' as const,
                chatId: tab.id,
                runtime: rest,
              },
            ];
          });
          cleared = mutations.length > 0;
          return mutations;
        },
        { source: 'automation' },
      );
      return cleared;
    },
    idle: async () => {
      while (ingestion.size > 0 || runtimeCommits.size > 0)
        await Promise.all([...ingestion.values(), ...runtimeCommits.values()]);
    },
    dispose: () => {
      disposed = true;
      scheduler.dispose();
      routing.clear();
      pending.clear();
      stoppedInputs.clear();
      origins.clear();
      dispatched.clear();
      knownTries.clear();
    },
  };
}

type WireScope = { readonly workspaceId: string; readonly worktreeId: string };

const readRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;

const wireScope = (value: unknown): WireScope | undefined => {
  const scope = readRecord(value);
  return typeof scope?.workspaceId === 'string' &&
    typeof scope.worktreeId === 'string'
    ? { workspaceId: scope.workspaceId, worktreeId: scope.worktreeId }
    : undefined;
};

function wrapInstruction(
  module: RuntimeModule,
  name: string,
  wrap: (
    handler: (
      params: unknown,
      context: CanopyHandlerContext,
    ) => Promise<unknown>,
  ) => (params: unknown, context: CanopyHandlerContext) => Promise<unknown>,
): RuntimeModule {
  const handler = module.handlers.instructions[name];
  if (!handler) return module;
  return {
    ...module,
    handlers: {
      ...module.handlers,
      instructions: {
        ...module.handlers.instructions,
        [name]: wrap(
          (params: unknown, context: CanopyHandlerContext): Promise<unknown> =>
            Promise.resolve(handler(params, context)),
        ),
      },
    },
  };
}

export function withDaemonRetryUserSends(
  module: RuntimeModule,
  retries: Pick<
    DaemonChatTransientRetryHost,
    'holdForUserSend' | 'noteUserSend'
  >,
): RuntimeModule {
  return wrapInstruction(
    module,
    'core.chat.message.send',
    (send) => async (params, context) => {
      const request = readRecord(params);
      const scope = wireScope(request?.scope);
      const chatId = request?.chatId;
      if (!scope || typeof chatId !== 'string' || request?.agentSend)
        return send(params, context);
      const target = {
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        chatId,
      };
      const scoped = context.caller.principalId.startsWith(
        CANOPY_SCOPED_PRINCIPAL_PREFIX,
      );
      const release = scoped ? undefined : retries.holdForUserSend(target);
      try {
        const result = await send(params, context);
        const outcome = readRecord(result)?.outcome;
        if (outcome === 'applied' || (outcome === 'already_applied' && !scoped))
          retries.noteUserSend(target);
        return result;
      } finally {
        release?.();
      }
    },
  );
}
