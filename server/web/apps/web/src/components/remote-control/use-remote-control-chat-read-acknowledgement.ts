'use client';

import { useEffect, useRef, useState } from 'react';
import type { RemoteControlChatMarkReadPayload } from '@canopy/protocol/remote-control/shell';
import {
  sidebarActivityStandaloneChatKey,
  sidebarActivityWorktreeChatKey,
} from '@canopy/app-state';
import type { RemoteControlSessionShellState } from './remote-control-types';

/** Read the message boundary actually observed, never a summary-only guess. */
export function observedRemoteControlChatRead(
  state: RemoteControlSessionShellState,
  activeKey: string | null,
): RemoteControlChatMarkReadPayload | null {
  if (activeKey === null) return null;
  let target: RemoteControlChatMarkReadPayload;
  const worktree = state.chatSummaries.find(
    (chat) =>
      chat.scope === 'worktree' &&
      chat.workspaceLocalId &&
      chat.worktreeLocalId &&
      sidebarActivityWorktreeChatKey(
        chat.workspaceLocalId,
        chat.worktreeLocalId,
        chat.chatId,
      ) === activeKey,
  );
  if (worktree?.workspaceLocalId && worktree.worktreeLocalId) {
    if (worktree.hasUnread !== true || worktree.turnActive === true)
      return null;
    target = {
      scope: 'worktree',
      lastMessageId: null,
      projectId: worktree.workspaceLocalId,
      worktreeId: worktree.worktreeLocalId,
      chatId: worktree.chatId,
    };
  } else {
    const chat = state.standaloneChats.find(
      (row) =>
        row.projectLocalId &&
        sidebarActivityStandaloneChatKey(row.projectLocalId, row.localId) ===
          activeKey,
    );
    if (
      !chat?.projectLocalId ||
      chat.hasUnread !== true ||
      chat.hasActiveChat === true
    )
      return null;
    target = {
      scope: 'standalone',
      lastMessageId: null,
      projectLocalId: chat.projectLocalId,
      chatId: chat.localId,
    };
  }
  // Standalone historical messages sometimes lack a parent; use those only
  // when the inventory proves their id is unambiguous within that scope.
  const standaloneUnique =
    target.scope === 'standalone' &&
    state.standaloneChats.filter((chat) => chat.localId === target.chatId)
      .length === 1;
  const messages = state.chatMessages.filter(
    (message) =>
      message.scope === target.scope &&
      message.localChatId === target.chatId &&
      (target.scope === 'worktree'
        ? message.workspaceLocalId === target.projectId &&
          message.worktreeLocalId === target.worktreeId
        : message.workspaceLocalId === target.projectLocalId ||
          (message.workspaceLocalId === undefined && standaloneUnique)) &&
      (message.content.length > 0 ||
        (Array.isArray(message.parts) &&
          message.parts.some(
            (part) =>
              typeof part === 'object' &&
              part !== null &&
              'kind' in part &&
              part.kind !== 'turn_timer',
          ))),
  );
  const last = messages.reduce<(typeof messages)[number] | undefined>(
    (latest, message) => {
      if (!latest) return message;
      if (
        message.presentationOrder !== undefined &&
        latest.presentationOrder !== undefined
      )
        return message.presentationOrder >= latest.presentationOrder
          ? message
          : latest;
      return Date.parse(message.occurredAt) >= Date.parse(latest.occurredAt)
        ? message
        : latest;
    },
    undefined,
  );
  if (!last && state.loadedChatTranscripts?.[activeKey] !== true) return null;
  return { ...target, lastMessageId: last?.localMessageId ?? null };
}

interface ReadAttempt {
  status: 'sending' | 'waiting' | 'failed' | 'retry' | 'success';
  attempts: number;
  commandId?: string;
  timer?: ReturnType<typeof setTimeout>;
}

export interface RemoteControlChatReadAcknowledgementOptions {
  readonly sessionKey: string;
  readonly available: boolean;
  readonly payload: RemoteControlChatMarkReadPayload | null;
  readonly completedCommandIds: readonly string[];
  readonly failedCommandErrors: Readonly<Record<string, string>>;
  readonly send: (request: {
    type: string;
    payload: unknown;
  }) => Promise<{ commandId: string; error?: string }>;
}

/** Canonical acknowledgement is independent of optimistic sidebar receipts. */
export function useRemoteControlChatReadAcknowledgement(
  options: RemoteControlChatReadAcknowledgementOptions,
): void {
  const {
    sessionKey,
    available,
    payload,
    completedCommandIds,
    failedCommandErrors,
    send,
  } = options;
  const attemptsRef = useRef(new Map<string, ReadAttempt>());
  const lifecycleRef = useRef({ sessionKey, available, generation: 0 });
  const mountedRef = useRef(false);
  const sendRef = useRef(send);
  const [retryVersion, setRetryVersion] = useState(0);
  const payloadKey = payload === null ? null : JSON.stringify(payload);
  const payloadRef = useRef(payload);
  useEffect(() => {
    sendRef.current = send;
    payloadRef.current = payload;
  });
  useEffect(() => {
    mountedRef.current = true;
    const attempts = attemptsRef.current;
    return () => {
      mountedRef.current = false;
      for (const record of attempts.values()) clearTimeout(record.timer);
    };
  }, []);
  useEffect(() => {
    const lifecycle = lifecycleRef.current;
    if (
      lifecycle.sessionKey !== sessionKey ||
      lifecycle.available !== available
    ) {
      for (const record of attemptsRef.current.values())
        clearTimeout(record.timer);
      attemptsRef.current.clear();
      lifecycleRef.current = {
        sessionKey,
        available,
        generation: lifecycle.generation + 1,
      };
    }
    if (!available) return;
    const generation = lifecycleRef.current.generation;
    const current = (): boolean =>
      mountedRef.current && lifecycleRef.current.generation === generation;
    const failed = (record: ReadAttempt): void => {
      if (!current()) return;
      clearTimeout(record.timer);
      record.status = 'failed';
      if (record.attempts >= 3) return;
      record.timer = setTimeout(() => {
        if (!current()) return;
        record.status = 'retry';
        setRetryVersion((version) => version + 1);
      }, 1000 * record.attempts);
    };
    for (const record of attemptsRef.current.values()) {
      if (record.status !== 'waiting' || !record.commandId) continue;
      if (failedCommandErrors[record.commandId] !== undefined) failed(record);
      else if (completedCommandIds.includes(record.commandId)) {
        clearTimeout(record.timer);
        record.status = 'success';
      }
    }
    const target = payloadRef.current;
    const key =
      payloadKey === null ? null : JSON.stringify([sessionKey, payloadKey]);
    // A completed read only deduplicates its boundary while it stays the one
    // observed. A chat marked unread and later reopened shows the same
    // boundary again, and must be read again (CAN-4378).
    for (const [recordKey, done] of attemptsRef.current) {
      if (done.status === 'success' && recordKey !== key)
        attemptsRef.current.delete(recordKey);
    }
    if (key === null || target === null) return;
    let record = attemptsRef.current.get(key);
    if (record && record.status !== 'retry') return;
    record ??= { status: 'retry', attempts: 0 };
    record.status = 'sending';
    record.attempts++;
    attemptsRef.current.set(key, record);
    const attempt = record;
    void (async (): Promise<void> => {
      try {
        const submitted = await sendRef.current({
          type: 'portal.chat.mark_read',
          payload: target,
        });
        if (!current()) return;
        if (submitted.error || !submitted.commandId) {
          failed(attempt);
          return;
        }
        attempt.commandId = submitted.commandId;
        attempt.status = 'waiting';
        // Reconcile completion even when it beat the submit response.
        setRetryVersion((version) => version + 1);
        attempt.timer = setTimeout(() => failed(attempt), 60_000);
      } catch {
        failed(attempt);
      }
    })();
  }, [
    available,
    completedCommandIds,
    failedCommandErrors,
    payloadKey,
    retryVersion,
    sessionKey,
  ]);
}
