import { randomUUID } from 'node:crypto';
import type { CanopyHandlerContext, RuntimeModule } from '@canopy/core-runtime';
import type { ChatQueueService } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { createChatTransientRetryScheduler } from '@canopy/core-runtime/node/chat/transient-retry/scheduler';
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
import { CoreChatTurnLaunchIntentSchema } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';
import type { DaemonChatInternalSend } from './chat-host-messaging';
import { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import {
  isDaemonWorkflowChatScope,
  type DaemonChatTransientRetries,
} from './chat-host-sessions';
import {
  latestUserMessageId,
  type DaemonChatRetryProof,
  type RetrySettings,
  type DaemonChatTurnAttempts,
  type DaemonChatTurnLaunchResult,
  type DaemonChatTurnRun,
} from './chat-turn-launch';

/**
 * CAN-9908: the transient-error retries of daemon-hosted turns, owned by the
 * daemon (CAN-7735 scheduler, CAN-6995 S6c). Electron main's scheduler never
 * sees a daemon turn again: the daemon's session-event hub hands each retry
 * signal of its own turns to `ingest`, in process, and the scheduler runs
 * here with daemon ports:
 *
 * - failure policy: the worker's closed projection of each turn event
 *   (`errorClass`/`verdict`, never provider text). The worker already ran
 *   the shared classifier on the raw frames, terminal first, and the billing
 *   route never changes its decision, so its verdict on the attempt's last
 *   signal decides, as main's rebuilt events did;
 * - chat reads: the chat repository (latest visible input, resume prompt);
 * - host facts: the daemon queue (turn running or rows queued);
 * - send: the messaging module's internal send commits the retry's message
 *   with an attempt storing the previous launched attempt's own intent, and
 *   `launchRetry` starts it, vouched for by the exact failed run;
 * - state: committed to the chat's runtime (`runtime.transientRetry`), so
 *   `core.chat.events` and `core.chat.snapshot.get` carry it to every client.
 *
 * Retries stay in memory (CAN-6995 Q4): a daemon restart drops them and its
 * start clears any stored runtime state they left (`clearStale`).
 */

type Provider = Parameters<ChatTransientRetryScheduler['noteTurnEvent']>[1];
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
type ChatTab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];

/** One turn event as this scheduler reads it: the closed retry signal only. */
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
    | 'launchRetry'
    | 'settleRun'
    | 'awaitHandoff'
    | 'retireRetry'
    | 'stop'
  >;
  readonly sendInternal: DaemonChatInternalSend;
  /** The person's `autoRetryTransientErrorsChats` preference. */
  readonly autoRetry: () => Promise<boolean>;
  /**
   * Runs one retry send inside the scope's deletion fence admission; refuses
   * (throws) a fenced scope, so a deleting scope never gets a new message.
   */
  readonly admit?: <T>(scope: ScopeKey, run: () => Promise<T>) => Promise<T>;
  readonly clock?: ChatRetryClockPort;
  readonly newUserMessageId?: () => string;
  readonly policy?: {
    readonly delaysMs: readonly number[];
    readonly maxAttempts: number;
  };
  readonly onError?: (error: unknown, context: string) => void;
  /**
   * A signal the retries ignore that is worth seeing, such as one with no
   * launch record. Absent, it goes to the daemon's stderr log as one JSON line.
   */
  readonly warn?: (message: string, details: Record<string, string>) => void;
}

/** The daemon's stderr log line for a retry warning. */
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
  /** One admitted retry signal of a daemon-hosted turn (the hub's observer). */
  ingest(event: TransientRetrySessionEvent): void;
  /**
   * Holds the chat's retry send while a person's send is admitted; the
   * retry's last step waits for every hold (main's paired-send hold).
   */
  holdForUserSend(target: ChatRetryTarget): () => void;
  /** A person's accepted send to the chat ends its retry (`manual-send`). */
  noteUserSend(target: ChatRetryTarget): void;
  /** An exact Stop invalidates only this input and, when known, this run. */
  stop(target: ChatRetryTarget, messageId: string, turnRunId?: string): void;
  stopForwarded(
    run: DaemonChatTurnRun,
    messageId: string,
    result: Promise<unknown>,
  ): void;
  owns(target: ChatRetryTarget, messageId: string): boolean;
  /** CAN-10760: the scopes whose chat's retry `owns` this input now. */
  scopesOf(chatId: string, messageId: string): readonly ScopeKey[];
  /**
   * CAN-10760: the retry of this input whose launch a `stop` of the input
   * found under way, by its own message. It may pass its last check before
   * that `stop`, so the caller stops its attempt too. A retry that already
   * ran is a turn of its own and is never named here.
   */
  stoppedLaunchOf(
    target: ChatRetryTarget,
    messageId: string,
  ): string | undefined;
  /** Ends every matching chat's retry (archive, delete, scope teardown). */
  cancelMatching(
    matches: (target: ChatRetryTarget) => boolean,
    reason: string,
  ): void;
  /** Whether the chat's retry sent `userMessageId` and awaits its outcome. */
  awaitsOutcomeOf(target: ChatRetryTarget, userMessageId: string): boolean;
  /**
   * Drops each retry state stored in the scope's chat runtimes that no live
   * retry backs, such as one an earlier daemon run left (CAN-7735).
   */
  clearStale(repository: ChatStateV2Repository, scope: ScopeKey): Promise<void>;
  /** Settles queued ingestion (tests and stop). */
  idle(): Promise<void>;
  dispose(): void;
}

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

const isSignal = (value: unknown): value is RetrySignal =>
  typeof value === 'object' &&
  value !== null &&
  typeof Reflect.get(value, 'canopy_turn_user_message_id') === 'string' &&
  typeof Reflect.get(value, 'errorClass') === 'string';

/** The attempt's terminal signal, the one the worker classified last. */
const lastSignal = (events: readonly unknown[]): RetrySignal | undefined => {
  const signals = events.filter(isSignal);
  return signals[signals.length - 1];
};

/** A provider outage the worker judged retryable. */
const isTransientSignal = (signal: RetrySignal | undefined): boolean =>
  signal?.errorClass === 'provider_temporarily_unavailable' &&
  signal.verdict === 'retryable';

/**
 * A failure no classification covers: an unknown error, or an outage the
 * worker did not judge retryable (a bare error). Authentication and usage
 * limits have their own attention sources.
 */
const isUnclassifiedSignal = (signal: RetrySignal | undefined): boolean =>
  signal?.errorClass === 'unknown' ||
  (signal?.errorClass === 'provider_temporarily_unavailable' &&
    signal.verdict !== 'retryable');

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

/** Whether a retry may run for the chat at all: no Bot, no workflow scope. */
export function isDaemonRetryEligible(target: ChatRetryTarget): boolean {
  return (
    !isBotProjectId(target.projectId) && !isDaemonWorkflowChatScope(target)
  );
}

/** Composes the daemon's chat retry scheduler over its host ports. */
export function createDaemonChatTransientRetries(
  options: DaemonChatTransientRetryHostOptions,
): DaemonChatTransientRetryHost {
  const onError = options.onError ?? ((): void => undefined);
  const warn = options.warn ?? writeRetryWarning;
  const routing = new Map<string, ChatRetryAccountRouting>();
  type Origin = Omit<DaemonChatRetryProof, 'isLive'>;
  const origins = new Map<string, Origin>();
  // A banner can disappear while its provider is still running. Keep the
  // launch (including an outstanding consume) until the worker releases it.
  const dispatched = new Map<
    string,
    {
      messageId: string;
      launch: Promise<DaemonChatTurnLaunchResult>;
      /** The failed input this retries, while its launch is under way. */
      readonly retries: Origin;
      launching: boolean;
      /** A Stop of that input arrived during the launch. */
      stopped: boolean;
    }
  >();
  // Each signal captures the generation for its chat and run synchronously.
  // Removing the token invalidates even a read already in flight. Keeping
  // separate runs lets an exact Stop leave a newer signal untouched.
  type Generation = {
    settings?: RetrySettings;
    target: ChatRetryTarget;
    messageId: string;
    turnRunId: string;
  };
  const pending = new Map<string, Set<Generation>>();
  // A queued session event can still arrive until the worker result.
  const stoppedInputs = new Map<string, string>();
  const ingestion = new Map<string, Promise<void>>();
  const runtimeCommits = new Map<string, Promise<void>>();
  const pairedSends = new Map<string, Set<Promise<void>>>();
  let disposed = false;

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

  /** Records the retry state in the chat runtime, in order per chat. */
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

  const busy = (target: ChatRetryTarget): boolean => {
    const queue = options.getQueue();
    if (!queue) return true;
    // A running turn, or rows queued for the chat (the snapshots list
    // only chats with queued rows).
    return (
      queue.isTurnActive(target) ||
      queue
        .getWorktreeSnapshots(target.projectId, target.worktreeId)
        .some((snapshot) => snapshot.chatId === target.chatId)
    );
  };

  const send = async (
    target: ChatRetryTarget,
    prompt: UsageLimitResumePrompt,
    userMessageId: string,
    shouldContinue: () => boolean,
  ): Promise<void> => {
    if (!isDaemonRetryEligible(target))
      throw new Error('An automatic retry is never sent to this chat.');
    // buildDaemonTurnRunParams starts a fresh session with no reconstruction
    // seed. After progress neither a bare continuation nor a replay is safe.
    if (!prompt.resendsUserMessage)
      throw new Error('This automatic retry requires session continuation.');
    // The daemon's send takes text only; a prompt with files or attachments
    // cannot be resent faithfully, so the retry ends instead.
    if (
      prompt.fileReferences?.length ||
      prompt.attachmentPaths?.length ||
      prompt.attachmentPromptContexts?.length
    )
      throw new Error('This automatic retry cannot resend its attachments.');
    const key = keyOf(target);
    const origin = origins.get(key);
    if (!origin) throw new Error('The retry has no failed turn.');
    const proof: DaemonChatRetryProof = {
      ...origin,
      isLive: () =>
        !disposed &&
        shouldContinue() &&
        origins.get(key) === origin &&
        !pairedSends.has(key) &&
        !busy(target),
    };
    const commandId = `transient-retry-${userMessageId}`;
    const admit =
      options.admit ??
      (<T>(_scope: ScopeKey, run: () => Promise<T>): Promise<T> => run());
    // A person's send admitted meanwhile goes first (main's paired-send
    // hold); it ends this retry if it is accepted.
    for (
      let holds = pairedSends.get(keyOf(target));
      holds;
      holds = pairedSends.get(keyOf(target))
    )
      await Promise.all(holds);
    await admit(target, async () => {
      // A person's send or Stop may land during the reads above.
      if (!shouldContinue()) return;
      const sent = await options.sendInternal({
        scope: target,
        chatId: target.chatId,
        messageId: userMessageId,
        commandId,
        text: prompt.text,
        retry: proof,
      });
      if (sent.outcome !== 'applied' && sent.outcome !== 'already_applied')
        throw new Error(
          `The automatic retry was not accepted: ${sent.reason ?? sent.outcome}`,
        );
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
          // No desktop owner awaits this run. settleRun serializes behind
          // acceptance, even for a result delivered inside consume.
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
        // Preflight (including the transaction's last liveness check) may
        // refuse after the send committed. A spent claim is never retired.
        await options.attempts.retireRetry(attempt, receipt);
        throw error;
      } finally {
        binding.launching = false;
      }
      // An unknown outcome leaves the claim spent. Never wait for a
      // terminal signal that only an accepted run can authenticate.
      if (launched.disposition !== 'accepted') {
        release();
        throw new Error('The automatic retry did not start.');
      }
    });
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
          const read = await readTab(target);
          if (!read) return null;
          const { tab } = read;
          return {
            // An ambient Slack message (CAN-9801) is never replayed.
            visible:
              !isLatestUserMessageHidden(tab.messages) &&
              !isSlackAmbientMessageId(latestUserMessageId(tab.messages) ?? ''),
            provider: (fallback: Provider): Provider =>
              tab.providerType ?? fallback,
            // Terminal-backed chats never retry; the daemon reads the stored
            // mode as is (no feature flag here), which only retries less.
            terminalBacked:
              tab.interfaceMode === 'claude-code' ||
              tab.interfaceMode === 'auto',
            resumePrompt: (): UsageLimitResumePrompt =>
              computeUsageLimitResumePrompt(tab.messages),
          };
        },
      },
      send: {
        // A failed retry send ends the retry; the host logs why (no text).
        send: (target, prompt, userMessageId, shouldContinue) =>
          send(target, prompt, userMessageId, shouldContinue).catch(
            (error: unknown) => {
              onError(error, 'chat-retry:send');
              throw error;
            },
          ),
      },
      state: { emit: commitRuntime },
      failurePolicy: {
        outcome: outcomeOf,
        turnUserMessageId: (event) =>
          isSignal(event) ? event.canopy_turn_user_message_id : null,
        isAgentActivity: (event) =>
          isSignal(event) && event.errorClass === 'activity',
        isTransient: (_target, _provider, events) =>
          isTransientSignal(lastSignal(events)),
        // Attention travels as its own worker event; only the decision here.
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
    if (latestUserMessageId(tab.messages) !== event.turnId) return;
    const view = new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(target),
      0,
    );
    const attempt = view.forMessage(target.chatId, event.turnId);
    // A daemon turn always has a launch record; a signal without one is
    // dropped, so say so rather than end the retry silently.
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
      // The worker can finish inside consume. Join this attempt's serialized
      // handoff, then reread the tab and newest generation even if the
      // transaction finished between the first read and joining its tail.
      await options.attempts.awaitHandoff(attempt.attemptRef);
      return ingestOne(target, event, token, true);
    }
    if (attempt.state !== 'accepted' && attempt.state !== 'ended') return;
    if (disposed || !pending.get(key)?.has(token)) return;
    routing.set(
      keyOf(target),
      tab.aiCreditsRouting?.active === true ? 'ai_credits' : 'native',
    );
    const signal: RetrySignal = {
      canopy_turn_user_message_id: event.turnId,
      errorClass: event.errorClass,
      verdict: event.verdict,
    };
    // The session hub reports a terminal failure. The worker can release
    // the foreground while the launch ledger still says accepted. Record
    // the exact failed end before arming, never promote a bare claim.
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
      if (!origins.has(key) || scheduler.awaitsOutcomeOf(target, event.turnId))
        origins.set(key, {
          messageId: event.turnId,
          turnRunId: token.turnRunId,
          attemptRef: attempt.attemptRef,
          admissionGeneration: attempt.admissionGeneration,
          intent: intent.data,
          ...(token.settings && { settings: token.settings }),
        });
    }
    scheduler.noteTurnEvent(target, 'claude', signal);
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
      // In arrival order per chat: each signal waits for the one before.
      const key = keyOf(target);
      // Capture before the first await. Delivery precedes worker release,
      // but ingestion may finish after the result has released the binding.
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
        .then(() => ingestOne(target, event, token))
        .catch((error: unknown) => onError(error, 'chat-retry:ingest'));
      ingestion.set(key, next);
      void next.then(() => {
        signals.delete(token);
        if (ingestion.get(key) === next) {
          ingestion.delete(key);
          pending.delete(key);
        }
      });
    },
    snapshot: () => scheduler.snapshot(),
    cancel: ({ reason, ...target }) => cancel(target, reason),
    stopDispatched: async (target, expected, context) => {
      const key = keyOf(target);
      const binding = dispatched.get(key);
      if (
        !binding ||
        (expected !== undefined && expected !== binding.messageId)
      )
        return false;
      const { messageId } = binding;
      cancel(target, 'stop', messageId);
      // A refused preflight never started a provider. The send path owns
      // retiring the unclaimed input and reporting the refusal.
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
      const binding = dispatched.get(keyOf(target));
      if (
        binding?.launching &&
        binding.retries.messageId === messageId &&
        (runId === undefined || binding.retries.turnRunId === runId)
      )
        binding.stopped = true;
      cancel(target, 'stop', messageId, runId);
    },
    owns,
    scopesOf: (chatId, messageId) =>
      [...new Set([...origins, ...dispatched, ...pending].map(([key]) => key))]
        .map(targetOf)
        .filter((target) => target.chatId === chatId && owns(target, messageId))
        .map(({ projectId, worktreeId }) => ({ projectId, worktreeId })),
    stoppedLaunchOf,
    holdForUserSend: (target) => {
      const key = keyOf(target);
      const holds = pairedSends.get(key) ?? new Set<Promise<void>>();
      let release: () => void = (): void => undefined;
      // The executor runs at once, so release resolves this hold.
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      holds.add(hold);
      pairedSends.set(key, holds);
      return (): void => {
        if (!holds.delete(hold)) return;
        if (holds.size === 0) pairedSends.delete(key);
        release();
      };
    },
    noteUserSend: (target) => {
      cancel(target, 'manual-send');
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
        return;
      await repository.transactWith(
        scope,
        (current) =>
          current.tabsFile.tabs.flatMap((tab) => {
            const runtime = current.runtimeByChatId[tab.id];
            if (runtime?.transientRetry === undefined) return [];
            const target = { ...scope, chatId: tab.id };
            // A live retry (pending, scheduled, sent or exhausted) or a
            // commit of its own state still in flight keeps it.
            if (
              scheduler.hasActive(target) ||
              runtimeCommits.has(keyOf(target)) ||
              scheduler
                .snapshot()
                .some((entry) => keyOf(entry) === keyOf(target))
            )
              return [];
            const { transientRetry: _stale, ...rest } = runtime;
            void _stale;
            return [
              {
                type: 'runtime.patched' as const,
                chatId: tab.id,
                runtime: rest,
              },
            ];
          }),
        { source: 'automation' },
      );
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

/** Replaces one instruction handler of `module`, keeping its definitions. */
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

/**
 * CAN-9908: a person's `core.chat.message.send` holds the chat's retry
 * while it is admitted (the retry's last step waits for it), and an
 * accepted one ends the retry (`manual-send`), as main's chat send did. An
 * agent's send is not a person's and leaves it.
 */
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
      const release = retries.holdForUserSend(target);
      try {
        const result = await send(params, context);
        const outcome = readRecord(result)?.outcome;
        if (outcome === 'applied' || outcome === 'already_applied')
          retries.noteUserSend(target);
        return result;
      } finally {
        release();
      }
    },
  );
}
