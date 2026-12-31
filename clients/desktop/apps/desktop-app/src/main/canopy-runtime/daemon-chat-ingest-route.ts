import { runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { CORE_CHAT_INGEST_GRANT } from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';
import type { ElectronDaemonClient } from './electron-daemon-host';
import {
  type ChatTurnPause,
  type ChatTurnPauseRouteOptions,
  inOrder,
  type AuthenticationPauseChange,
  type ChatTarget,
  type ChatAuthenticationPauseRouteOptions,
  RELEASE_RETRY_DELAYS_MS,
  SIGN_IN_CALL_LIMIT_MS,
  RESEND_FIRST_DELAY_MS,
  RESEND_MAX_DELAY_MS,
  servedScopeOf,
  signInTail,
  type UnsentRelease,
  unsentReleases,
  forgetUnsent,
} from './ingest-route-support';

export type {
  ChatTurnPause,
  ChatTurnPauseRouteOptions,
  ChatAuthenticationPauseRouteOptions,
} from './ingest-route-support';

const OPERATION = 'core.chat.turnPause.commit';

export const DAEMON_CHAT_INGEST_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({ darwin: true, linux: true, win32: true });

type IngestClient = Awaited<
  ReturnType<NonNullable<ChatTurnPauseRouteOptions['session']>>
>;

async function sendIngest<T>(
  operation: string,
  options: ChatTurnPauseRouteOptions,
  send: (client: IngestClient) => Promise<T>,
): Promise<T> {
  try {
    return await runAgentHostWrite({
      operation,
      daemon: async (attempt) => {
        const client = await (
          options.session ??
          ((): Promise<ElectronDaemonClient> =>
            openDaemonChatSession('electron-main:chat-ingest', [
              CORE_CHAT_INGEST_GRANT,
            ]))
        )();
        attempt.markReached();
        attempt.markDispatched();
        try {
          return await send(client);
        } catch (error) {
          if (client.signal?.aborted) throw new CanopyOutcomeUnknownError();
          throw error;
        }
      },
    });
  } catch (error) {
    if (error instanceof CanopyOutcomeUnknownError) throw error;
    throw typedChatDaemonError(error);
  }
}

async function sendPause(
  pause: ChatTurnPause,
  options: ChatTurnPauseRouteOptions,
): Promise<void> {
  const key = `pause:${pause.chatId}:${pause.turnId ?? ''}:${pause.ownerKind}:${pause.type}:${pause.ownerId}`;
  await sendIngest(OPERATION, options, (client) =>
    client.instruction(OPERATION, {
      scope: { projectId: pause.projectId, worktreeId: pause.worktreeId },
      chatId: pause.chatId,
      type: pause.type,
      ownerKind: pause.ownerKind,
      ownerId: pause.ownerId,
      ...(pause.turnId !== undefined && { turnId: pause.turnId }),
      _meta: { idempotencyKey: key },
    }),
  );
}

export function commitChatTurnPause(
  pause: ChatTurnPause,
  inProcess: (pause: ChatTurnPause) => Promise<void>,
  options: ChatTurnPauseRouteOptions = {},
): Promise<void> {
  if (
    resolveDaemonChatRoute(DAEMON_CHAT_INGEST_PLATFORMS, options)() !== 'daemon'
  )
    return inProcess(pause);
  const chat = JSON.stringify([
    pause.projectId,
    pause.worktreeId,
    pause.chatId,
  ]);
  return inOrder(chat, () => sendPause(pause, options));
}

const AUTHENTICATION_PAUSE = 'core.chat.queue.authenticationPause.commit';

async function sendAuthenticationPause(
  target: ChatTarget,
  change: AuthenticationPauseChange,
  options: ChatAuthenticationPauseRouteOptions,
  deadlineAt?: string,
): Promise<string | null> {
  const scope = options.servedScope
    ? options.servedScope(target)
    : await servedScopeOf(target);
  if (!scope) return null;
  const { attemptId } = await sendIngest(
    AUTHENTICATION_PAUSE,
    options,
    (client) =>
      client.instruction(
        AUTHENTICATION_PAUSE,
        {
          scope: { projectId: scope.projectId, worktreeId: scope.worktreeId },
          chatId: target.chatId,
          change,
        },
        deadlineAt === undefined ? {} : { metadata: { deadlineAt } },
      ),
  );
  return attemptId;
}

export async function pauseChatForAuthentication(
  target: ChatTarget,
  attemptId: string,
  options: ChatAuthenticationPauseRouteOptions = {},
): Promise<void> {
  await inOrder(signInTail(target), async () => {
    await sendAuthenticationPause(
      target,
      { kind: 'pause', attemptId },
      options,
      new Date(Date.now() + SIGN_IN_CALL_LIMIT_MS).toISOString(),
    );
    unsentReleases.delete(signInTail(target));
  });
}

let watchingReconnects = false;

async function resend(release: UnsentRelease): Promise<void> {
  const { target, attemptId, options, delayMs } = release;
  const key = signInTail(target);
  const ended = await inOrder(key, async () => {
    if (unsentReleases.get(key)?.get(attemptId) !== release) return undefined;
    const answer = await sendRelease(
      target,
      attemptId,
      { ...options, releaseRetryDelaysMs: [] },
      Math.min(delayMs * 2, RESEND_MAX_DELAY_MS),
    );
    return attemptId ?? answer;
  });
  if (ended === undefined) return;
  const { clearAuthenticationInterruptedChat } =
    await import('../lib/usage-limited-chats-registry');
  await clearAuthenticationInterruptedChat(target, ended);
}

const resendLogged = (release: UnsentRelease): void =>
  void resend(release).catch((error: unknown) =>
    logMainProcessWarn('Could not end the sign-in pause of a chat.', error),
  );

async function keepUnsent(release: UnsentRelease): Promise<void> {
  const { target, attemptId, options, delayMs } = release;
  const key = signInTail(target);
  const kept = unsentReleases.get(key);
  if (kept?.has(undefined)) return;
  const next = new Map<string | undefined, UnsentRelease>(
    attemptId === undefined ? [] : kept,
  );
  unsentReleases.set(key, next.set(attemptId, release));
  setTimeout(() => resendLogged(release), delayMs).unref();
  if (watchingReconnects) return;
  watchingReconnects = true;
  const onReconnect =
    options.onReconnect ??
    (await import('./electron-daemon-access')).onElectronDaemonLeaseActive;
  onReconnect(() => {
    for (const releases of unsentReleases.values())
      for (const unsent of releases.values()) resendLogged(unsent);
  });
}

async function sendRelease(
  target: ChatTarget,
  attemptId: string | undefined,
  options: ChatAuthenticationPauseRouteOptions,
  resendDelayMs = RESEND_FIRST_DELAY_MS,
): Promise<string | undefined> {
  const change: AuthenticationPauseChange =
    attemptId === undefined ? { kind: 'stop' } : { kind: 'release', attemptId };
  const delays = options.releaseRetryDelaysMs ?? RELEASE_RETRY_DELAYS_MS;
  const deadline = Date.now() + SIGN_IN_CALL_LIMIT_MS;
  const deadlineAt = new Date(deadline).toISOString();
  forgetUnsent(target, attemptId);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return (
        (await sendAuthenticationPause(target, change, options, deadlineAt)) ??
        undefined
      );
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        error.payload.retry.kind === 'never'
      )
        throw error;
      const delayMs = delays[attempt];
      if (delayMs === undefined || Date.now() + delayMs >= deadline) {
        await keepUnsent({
          target,
          ...(attemptId !== undefined && { attemptId }),
          options,
          delayMs: resendDelayMs,
        });
        throw error;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs).unref();
      });
    }
  }
}

export function releaseDaemonChatAuthenticationPause(
  target: ChatTarget,
  attemptId?: string,
  options: ChatAuthenticationPauseRouteOptions = {},
): Promise<string | undefined> {
  return inOrder(signInTail(target), () =>
    sendRelease(target, attemptId, options),
  );
}

const MEMORY_HOLD = 'core.chat.queue.memoryHold.set';
const MEMORY_HOLD_WAIT_LIMIT_MS = 3_000;
const MEMORY_HOLD_RETRY_FIRST_DELAY_MS = 1_000;
const MEMORY_HOLD_RETRY_MAX_DELAY_MS = 30_000;

export interface MemoryHoldPublishOptions extends ChatTurnPauseRouteOptions {
  readonly isHeld?: () => boolean;
  readonly subscribe?: (listener: () => void) => () => void;
  readonly onReconnect?: (listener: () => void) => () => void;
  readonly send?: (
    held: boolean,
    deadlineAt: string,
  ) => Promise<{ readonly held: boolean }>;
  readonly waitLimitMs?: number;
  readonly retryFirstDelayMs?: number;
  readonly shareLimitMs?: number;
}

let memoryHoldStarted: Promise<void> = Promise.resolve();
let memoryHoldSent: Promise<void> = Promise.resolve();
let memoryHoldWaitLimitMs = MEMORY_HOLD_WAIT_LIMIT_MS;
let publishMemoryHold: (() => void) | undefined;
let stopMemoryHoldPublisher: (() => void) | undefined;
let memoryHoldActive: () => boolean = () => false;

export async function memoryHoldPublished(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      memoryHoldStarted.then(() => {
        publishMemoryHold?.();
        return memoryHoldSent;
      }),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, memoryHoldWaitLimitMs);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (timedOut && memoryHoldActive())
    logMainProcessWarn(
      '[memory-hold] A send went ahead before the daemon took the hold',
    );
}

export function publishMemoryHoldToDaemon(
  options: MemoryHoldPublishOptions = {},
): Promise<() => void> {
  const started = startMemoryHoldPublisher(options);
  memoryHoldStarted = started.then(
    () => undefined,
    () => undefined,
  );
  return started;
}

async function startMemoryHoldPublisher(
  options: MemoryHoldPublishOptions,
): Promise<() => void> {
  const memory = await import('../lib/memory-hold');
  const isHeld = options.isHeld ?? memory.isMemoryHoldActive;
  const subscribe = options.subscribe ?? memory.subscribeMemoryHold;
  const onReconnect =
    options.onReconnect ??
    (await import('./electron-daemon-access')).onElectronDaemonLeaseActive;
  const route = resolveDaemonChatRoute(DAEMON_CHAT_INGEST_PLATFORMS, options);
  const share =
    options.send ??
    ((held: boolean, deadlineAt: string): Promise<{ readonly held: boolean }> =>
      sendIngest(MEMORY_HOLD, options, (client) =>
        client.instruction(MEMORY_HOLD, { held }, { metadata: { deadlineAt } }),
      ));
  const shareLimitMs = options.shareLimitMs ?? MEMORY_HOLD_RETRY_MAX_DELAY_MS;
  const shareInTime = async (
    held: boolean,
  ): Promise<{ readonly held: boolean }> => {
    const deadline = Date.now() + shareLimitMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        share(held, new Date(deadline).toISOString()),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('The daemon did not answer in time')),
            Math.max(0, deadline - Date.now()),
          );
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const firstRetryDelayMs =
    options.retryFirstDelayMs ?? MEMORY_HOLD_RETRY_FIRST_DELAY_MS;
  stopMemoryHoldPublisher?.();
  memoryHoldWaitLimitMs = options.waitLimitMs ?? MEMORY_HOLD_WAIT_LIMIT_MS;
  let daemonHolds: boolean | undefined = stopMemoryHoldPublisher
    ? undefined
    : false;
  let refused = false;
  let stopped = false;
  let retryDelayMs = firstRetryDelayMs;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const retryLater = (): void => {
    if (retryTimer !== undefined || stopped || refused) return;
    const delayMs = retryDelayMs;
    retryDelayMs = Math.min(retryDelayMs * 2, MEMORY_HOLD_RETRY_MAX_DELAY_MS);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      publish();
    }, delayMs);
    retryTimer.unref();
  };
  const send = async (): Promise<void> => {
    if (stopped || refused || route() !== 'daemon') return;
    const held = isHeld();
    if (held === daemonHolds) return;
    try {
      daemonHolds = (await shareInTime(held)).held;
      retryDelayMs = firstRetryDelayMs;
    } catch (error) {
      const payload =
        error instanceof CanopyOperationError ? error.payload : undefined;
      daemonHolds = undefined;
      if (payload?.retry.kind !== 'never') retryLater();
      else refused = true;
      logMainProcessWarn('[memory-hold] The daemon did not take the hold', {
        held,
        kind: payload?.kind,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  let sendQueued = false;
  const sendLatest = (): Promise<void> => {
    sendQueued = false;
    return send();
  };
  const publish = (): void => {
    if (sendQueued) return;
    sendQueued = true;
    memoryHoldSent = memoryHoldSent.then(sendLatest, sendLatest);
  };
  publishMemoryHold = publish;
  memoryHoldActive = isHeld;
  const stopHold = subscribe(publish);
  const stopReconnect = onReconnect(() => {
    daemonHolds = undefined;
    refused = false;
    retryDelayMs = firstRetryDelayMs;
    publish();
  });
  const halt = (): void => {
    stopped = true;
    clearTimeout(retryTimer);
    stopHold();
    stopReconnect();
  };
  const stop = (): void => {
    halt();
    if (publishMemoryHold !== publish) return;
    stopMemoryHoldPublisher = undefined;
    publishMemoryHold = undefined;
    memoryHoldActive = (): boolean => false;
    memoryHoldStarted = Promise.resolve();
    memoryHoldSent = Promise.resolve();
    memoryHoldWaitLimitMs = MEMORY_HOLD_WAIT_LIMIT_MS;
  };
  stopMemoryHoldPublisher = halt;
  publish();
  return stop;
}
