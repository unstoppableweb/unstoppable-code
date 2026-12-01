'use client';

import { useCallback, useEffect, useRef } from 'react';
import { REMOTE_CONTROL_COMMAND_DEFAULT_EXPIRATION_MS } from '@canopy/protocol/remote-control/shell';
import type {
  RemoteControlStandaloneChatArchivePayload,
  RemoteControlStandaloneChatArchiveResult,
} from '@canopy/protocol/remote-control/shell';
import type { SidebarSurfaceProps } from '@canopy/ui-app';

/**
 * How long the server may take to accept the command and return its ID.
 * The completion wait has a separate deadline based on the server's command
 * start deadline. Reaching it does not cancel work on the desktop.
 */
export const STANDALONE_CHAT_ARCHIVE_SUBMIT_TIMEOUT_MS = 30_000;

/** How long the refreshed overview may take to drop an archived chat. */
export const STANDALONE_CHAT_ARCHIVE_SYNC_TIMEOUT_MS = 15_000;

export const STANDALONE_CHAT_ARCHIVE_TIMEOUT_MESSAGE =
  'No response from the desktop';
export const STANDALONE_CHAT_ARCHIVE_FAILURE_MESSAGE =
  "Couldn't archive the chat.";
export const STANDALONE_CHAT_ARCHIVE_UNCONFIRMED_MESSAGE =
  "Couldn't confirm the archive. Try again.";
export const STANDALONE_CHAT_ARCHIVE_SYNC_MESSAGE =
  'The chat was archived, but the sidebar could not refresh.';

/** Settles once the archive is confirmed and listed, or has failed. */
export type ArchiveStandaloneChat = (
  chat: Parameters<
    NonNullable<SidebarSurfaceProps['onArchiveStandaloneChat']>
  >[0],
) => Promise<void>;

const STANDALONE_CHAT_ARCHIVE_COMPLETION_GRACE_MS = 5_000;

interface SendCommandResponse {
  readonly commandId: string;
  readonly archiveDeadlineRemainingMs?: number;
  /** Archive is not a waited command; a result here is still honored. */
  readonly result?: Record<string, unknown>;
  /** The server refused the command at acceptance. */
  readonly error?: string;
}

export interface UseStandaloneChatArchiveCommandInput {
  /** Paired session plus account generation; replacement cancels old work. */
  readonly sessionId: string;
  /**
   * The Remote Control connection is live and accepts commands. Turning
   * false (disconnect, reconnecting) ends a pending wait.
   */
  readonly enabled: boolean;
  readonly sendCommand: (request: {
    type: string;
    target?: Record<string, string | undefined>;
    payload: unknown;
  }) => Promise<SendCommandResponse>;
  /** Remote Control commands the desktop finished. */
  readonly completedCommandIds: readonly string[];
  readonly completedCommandResults: Readonly<
    Record<string, Record<string, unknown>>
  >;
  /** Remote Control commands that failed, by id. */
  readonly failedCommandErrors: Readonly<Record<string, string | undefined>>;
  /** The chats the latest overview lists. */
  readonly standaloneChats: readonly {
    readonly localId: string;
    readonly projectLocalId?: string;
    readonly workEntryId?: string;
    readonly archived?: boolean;
  }[];
  readonly refreshOverview: () => Promise<unknown>;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = window.setTimeout(done, ms);
    function done(): void {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

/** The command may still finish on the desktop after the browser stops waiting. */
class ArchiveUnconfirmedError extends Error {
  constructor() {
    super(STANDALONE_CHAT_ARCHIVE_UNCONFIRMED_MESSAGE);
    this.name = 'ArchiveUnconfirmedError';
  }
}

/** A terminal failure stays visible even if the connection has dropped. */
class ArchiveTerminalError extends Error {}

type ArchiveCommandEvents = Pick<
  UseStandaloneChatArchiveCommandInput,
  'completedCommandIds' | 'completedCommandResults' | 'failedCommandErrors'
>;

type ArchiveSettlement =
  | { kind: 'failed'; error: ArchiveTerminalError; result?: never }
  | { kind: 'completed'; result: Record<string, unknown> | undefined };

// The shell records failed IDs in completedCommandIds too. Resolve failure
// before consulting either the result map or that terminal-ID list.
function archiveSettlement(
  commandId: string,
  events: ArchiveCommandEvents,
  /** The result the server returned with the command, if any. */
  responseResult?: Record<string, unknown>,
): ArchiveSettlement | undefined {
  const eventFailure = events.failedCommandErrors[commandId];
  if (eventFailure !== undefined)
    return { kind: 'failed', error: new ArchiveTerminalError(eventFailure) };
  const result = events.completedCommandResults[commandId] ?? responseResult;
  if (result !== undefined || events.completedCommandIds.includes(commandId))
    return { kind: 'completed', result };
  return undefined;
}

/**
 * Detach on teardown, and bound the wait when `timeoutMs` is given. Without
 * it, only `signal` (disconnect, session change, unmount) ends the wait.
 */
function settleWithin<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutMs?: number,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => {
      if (timer !== undefined) window.clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    };
    const abort = (): void => {
      cleanup();
      reject(new Error(STANDALONE_CHAT_ARCHIVE_TIMEOUT_MESSAGE));
    };
    const timer =
      timeoutMs === undefined
        ? undefined
        : window.setTimeout(abort, Math.max(0, timeoutMs));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function archiveResult(
  value: unknown,
  chat: Pick<
    Parameters<ArchiveStandaloneChat>[0],
    'localId' | 'projectLocalId' | 'workEntryId'
  >,
): RemoteControlStandaloneChatArchiveResult {
  if (
    !isRecord(value) ||
    value.ok !== true ||
    value.chatId !== chat.localId ||
    value.projectLocalId !== chat.projectLocalId ||
    typeof value.workEntryId !== 'string' ||
    !/^[a-z0-9][a-z0-9-]*$/.test(value.workEntryId) ||
    (chat.workEntryId !== undefined &&
      value.workEntryId !== chat.workEntryId) ||
    (value.alreadyArchived !== undefined && value.alreadyArchived !== true)
  ) {
    throw new Error(STANDALONE_CHAT_ARCHIVE_FAILURE_MESSAGE);
  }
  return {
    ok: true,
    chatId: chat.localId,
    projectLocalId: chat.projectLocalId,
    workEntryId: value.workEntryId,
    ...(value.alreadyArchived === true ? { alreadyArchived: true } : {}),
  };
}

/** Await durable archive, then an overview that no longer lists the Work Entry. */
export function useStandaloneChatArchiveCommand({
  sessionId,
  enabled,
  sendCommand,
  completedCommandIds,
  completedCommandResults,
  failedCommandErrors,
  standaloneChats,
  refreshOverview,
}: UseStandaloneChatArchiveCommandInput): ArchiveStandaloneChat | undefined {
  const waiters = useRef(new Set<() => void>());
  const observed = useRef({
    completedCommandIds,
    completedCommandResults,
    failedCommandErrors,
    standaloneChats,
  });
  const lifecycle = useRef<{
    sessionId: string;
    enabled: boolean;
    controller: AbortController;
  } | null>(null);
  const requests = useRef({
    sessionId,
    inFlight: new Map<string, Promise<void>>(),
  });
  // Archives interrupted by a disconnect wait here for the same pairing to
  // come back (with its new signal), or for null on session change/unmount.
  const reconnects = useRef(
    new Set<{
      sessionId: string;
      resume: (signal: AbortSignal | null) => void;
    }>(),
  );
  useEffect(
    () => (): void => {
      lifecycle.current = null;
      for (const waiter of [...reconnects.current]) waiter.resume(null);
      reconnects.current.clear();
    },
    [],
  );
  useEffect(() => {
    observed.current = {
      completedCommandIds,
      completedCommandResults,
      failedCommandErrors,
      standaloneChats,
    };
    for (const check of [...waiters.current]) check();
  }, [
    completedCommandIds,
    completedCommandResults,
    failedCommandErrors,
    standaloneChats,
  ]);
  useEffect(() => {
    if (requests.current.sessionId !== sessionId) {
      requests.current = { sessionId, inFlight: new Map() };
    }
    const controller = new AbortController();
    lifecycle.current = { sessionId, enabled, controller };
    for (const waiter of [...reconnects.current]) {
      if (waiter.sessionId !== sessionId) waiter.resume(null);
      else if (enabled) waiter.resume(controller.signal);
      else continue;
    }
    return (): void => {
      controller.abort();
    };
  }, [sessionId, enabled]);

  const waitForReconnect = useCallback(
    (forSession: string, stop?: AbortSignal): Promise<AbortSignal | null> => {
      const current = lifecycle.current;
      // The pairing was replaced (or the hook unmounted) before this wait
      // began: end it, as a session change does.
      if (!current || current.sessionId !== forSession || stop?.aborted)
        return Promise.resolve(null);
      if (current.enabled && !current.controller.signal.aborted)
        return Promise.resolve(current.controller.signal);
      return new Promise((resolve) => {
        const abort = (): void => waiter.resume(null);
        const waiter = {
          sessionId: forSession,
          resume: (signal: AbortSignal | null): void => {
            reconnects.current.delete(waiter);
            stop?.removeEventListener('abort', abort);
            resolve(signal);
          },
        };
        reconnects.current.add(waiter);
        stop?.addEventListener('abort', abort, { once: true });
      });
    },
    [],
  );

  const waitUntil = useCallback(
    (
      check: () => boolean,
      signal: AbortSignal,
      timeoutMs?: number,
    ): Promise<void> => {
      let notify = (): void => {};
      const promise = new Promise<void>((resolve, reject) => {
        notify = (): void => {
          try {
            if (check()) resolve();
          } catch (error) {
            reject(error);
          }
        };
        waiters.current.add(notify);
        notify();
      });
      return settleWithin(promise, signal, timeoutMs).finally(() => {
        waiters.current.delete(notify);
      });
    },
    [],
  );

  const archive = useCallback<ArchiveStandaloneChat>(
    (chat) => {
      const current = lifecycle.current;
      if (
        !enabled ||
        !current ||
        current.sessionId !== sessionId ||
        !current.enabled ||
        current.controller.signal.aborted
      )
        return Promise.reject(
          new Error(STANDALONE_CHAT_ARCHIVE_TIMEOUT_MESSAGE),
        );
      const { signal } = current.controller;
      const { inFlight } = requests.current;
      const key = JSON.stringify([
        chat.projectLocalId,
        chat.workEntryId ?? chat.localId,
      ]);
      const existing = inFlight.get(key);
      if (existing) return existing;
      // The desktop requires the displayed Work Entry identity, as the
      // desktop host does; refuse rather than send a payload it rejects.
      const workEntryId = chat.workEntryId;
      if (!workEntryId)
        return Promise.reject(
          new Error('This chat has no Work Entry to archive.'),
        );
      const run = async (): Promise<void> => {
        let active = signal;
        const payload: RemoteControlStandaloneChatArchivePayload = {
          chatId: chat.localId,
          projectLocalId: chat.projectLocalId,
          workEntryId,
        };
        const response = await settleWithin(
          sendCommand({
            type: 'portal.standalone_chat.archive',
            target: { standaloneChatLocalId: payload.chatId },
            payload,
          }),
          signal,
          STANDALONE_CHAT_ARCHIVE_SUBMIT_TIMEOUT_MS,
        ).catch((): null => {
          if (lifecycle.current?.sessionId !== sessionId) return null;
          throw new ArchiveUnconfirmedError();
        });
        if (!response || lifecycle.current?.sessionId !== sessionId) return;
        if (response.error !== undefined) throw new Error(response.error);
        const followWindow = new AbortController();
        const deadlineWindow = new AbortController();
        const stopped = new Promise<never>(() => undefined);
        const terminalResult = (
          responseResult?: Record<string, unknown>,
        ): Record<string, unknown> | undefined => {
          const outcome = archiveSettlement(
            response.commandId,
            observed.current,
            responseResult,
          );
          if (outcome?.kind === 'failed') throw outcome.error;
          return outcome?.result;
        };
        let result: unknown = terminalResult(response.result);
        // Follow the event stream only while this pairing and the
        // completion wait are live.
        const follow = async (followSignal: AbortSignal): Promise<unknown> => {
          const settled = new AbortController();
          const stop = (): void => settled.abort();
          followSignal.addEventListener('abort', stop, { once: true });
          followWindow.signal.addEventListener('abort', stop, {
            once: true,
          });
          if (followSignal.aborted || followWindow.signal.aborted)
            settled.abort();
          try {
            await waitUntil((): boolean => {
              const outcome = archiveSettlement(
                response.commandId,
                observed.current,
              );
              if (outcome?.kind === 'failed') throw outcome.error;
              return outcome !== undefined;
            }, settled.signal);
            return terminalResult();
          } finally {
            settled.abort();
            followSignal.removeEventListener('abort', stop);
            followWindow.signal.removeEventListener('abort', stop);
          }
        };
        const followThroughReconnect = async (): Promise<unknown> => {
          while (!followWindow.signal.aborted) {
            try {
              return await follow(active);
            } catch (error) {
              if (followWindow.signal.aborted) return stopped;
              if (error instanceof ArchiveTerminalError || !active.aborted)
                throw error;
            }
            const next = await waitForReconnect(sessionId, followWindow.signal);
            if (followWindow.signal.aborted) return stopped;
            if (next === null) return undefined;
            active = next;
            if (active.aborted) continue;
            const result = terminalResult();
            if (result !== undefined) return result;
          }
          return stopped;
        };
        if (result === undefined) {
          const remaining = response.archiveDeadlineRemainingMs;
          const completionWaitMs =
            (typeof remaining === 'number' && Number.isFinite(remaining)
              ? Math.min(
                  REMOTE_CONTROL_COMMAND_DEFAULT_EXPIRATION_MS,
                  Math.max(0, remaining),
                )
              : REMOTE_CONTROL_COMMAND_DEFAULT_EXPIRATION_MS) +
            STANDALONE_CHAT_ARCHIVE_COMPLETION_GRACE_MS;
          const resolveAtDeadline = async (): Promise<unknown> => {
            await delay(completionWaitMs, deadlineWindow.signal);
            if (deadlineWindow.signal.aborted) return stopped;
            followWindow.abort();
            if (lifecycle.current?.sessionId !== sessionId) return undefined;
            const result = terminalResult();
            if (result !== undefined) return result;
            throw new ArchiveUnconfirmedError();
          };
          try {
            result = await Promise.race([
              followThroughReconnect(),
              resolveAtDeadline(),
            ]);
          } finally {
            followWindow.abort();
            deadlineWindow.abort();
          }
        }
        if (lifecycle.current?.sessionId !== sessionId) return;
        const receipt = archiveResult(result, chat);
        if (active.aborted) return;
        try {
          const deadline = Date.now() + STANDALONE_CHAT_ARCHIVE_SYNC_TIMEOUT_MS;
          const refresh = await settleWithin(
            refreshOverview(),
            active,
            deadline - Date.now(),
          );
          active.throwIfAborted();
          if (
            !isRecord(refresh) ||
            typeof refresh.commandId !== 'string' ||
            refresh.error !== undefined
          )
            throw new Error(STANDALONE_CHAT_ARCHIVE_SYNC_MESSAGE);
          const refreshCommandId = refresh.commandId;
          const archivedEntry = receipt;
          await waitUntil(
            (): boolean => {
              if (
                observed.current.failedCommandErrors[refreshCommandId] !==
                undefined
              )
                throw new Error(STANDALONE_CHAT_ARCHIVE_SYNC_MESSAGE);
              return (
                observed.current.completedCommandIds.includes(
                  refreshCommandId,
                ) &&
                !observed.current.standaloneChats.some(
                  (row) =>
                    row.projectLocalId === archivedEntry.projectLocalId &&
                    !row.archived &&
                    // The archived entry's own chats. A chat restored since
                    // keeps its id but gets a new Work Entry, so match by
                    // chat id only for rows that carry no Work Entry id.
                    (row.workEntryId !== undefined
                      ? row.workEntryId === archivedEntry.workEntryId
                      : row.localId === archivedEntry.chatId),
                )
              );
            },
            active,
            deadline - Date.now(),
          );
          active.throwIfAborted();
        } catch {
          if (!active.aborted)
            throw new Error(STANDALONE_CHAT_ARCHIVE_SYNC_MESSAGE);
        }
      };
      const pending = run().finally(() => {
        if (inFlight.get(key) === pending) inFlight.delete(key);
      });
      inFlight.set(key, pending);
      return pending;
    },
    [
      enabled,
      sessionId,
      sendCommand,
      refreshOverview,
      waitUntil,
      waitForReconnect,
    ],
  );
  return enabled ? archive : undefined;
}
