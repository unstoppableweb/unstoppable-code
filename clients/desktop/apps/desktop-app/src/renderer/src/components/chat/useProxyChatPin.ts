import { useCallback, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import type { AccountProxyHarness } from '@canopy/desktop-shared/lib/account-proxy';
import type {
  AccountProxyChatPinView,
  AccountProxyChatRequest,
} from '@canopy/desktop-shared/types/account-proxy';

export interface ProxyChatPinState {
  readonly view: AccountProxyChatPinView | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly choose: (authIndex: string | null) => void;
  readonly chooseNativeSignIn: () => void;
}

const useClaudeLoginStore = create<{
  readonly byChat: Readonly<Record<string, boolean>>;
}>(() => ({ byChat: {} }));

const chatKeyOf = (chat: AccountProxyChatRequest): string =>
  JSON.stringify([chat.projectId, chat.worktreeId, chat.chatId]);

export function useChatUsesClaudeLogin(
  chat: AccountProxyChatRequest | undefined,
): boolean | null {
  return useClaudeLoginStore((state) =>
    chat ? (state.byChat[chatKeyOf(chat)] ?? null) : null,
  );
}

function recordClaudeLogin(
  chat: AccountProxyChatRequest,
  view: AccountProxyChatPinView,
): void {
  const key = chatKeyOf(chat);
  const uses = view.pending
    ? view.pending.kind === 'direct'
    : view.direct?.chosen === true;
  if (useClaudeLoginStore.getState().byChat[key] === uses) return;
  useClaudeLoginStore.setState(({ byChat }) => ({
    byChat: { ...byChat, [key]: uses },
  }));
}

const WAITING_CHOICE_READ_MS = 3_000;

function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

export function useProxyChatPin({
  chat,
  harness,
  model,
  refreshedAt,
  turnActive = false,
}: {
  readonly chat: AccountProxyChatRequest | undefined;
  readonly harness: AccountProxyHarness;
  readonly model: string | undefined;
  readonly refreshedAt: number | null | undefined;
  readonly turnActive?: boolean;
}): ProxyChatPinState {
  const [view, setView] = useState<AccountProxyChatPinView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changes = useRef(0);
  const pendingChanges = useRef(0);
  const [settled, setSettled] = useState(0);
  const projectId = chat?.projectId;
  const worktreeId = chat?.worktreeId;
  const chatId = chat?.chatId;

  useEffect(() => {
    changes.current += 1;
    setView(null);
    setError(null);
  }, [projectId, worktreeId, chatId, harness]);

  useEffect(() => {
    const accountProxy =
      typeof window !== 'undefined' ? window.api?.accountProxy : undefined;
    if (!accountProxy?.chatPin || !projectId || !worktreeId || !chatId) {
      setView(null);
      return;
    }
    let active = true;
    const changesAtStart = changes.current;
    const current = (): boolean =>
      active &&
      changes.current === changesAtStart &&
      pendingChanges.current === 0;
    accountProxy
      .chatPin({
        projectId,
        worktreeId,
        chatId,
        harness,
        ...(model ? { model } : {}),
      })
      .then(
        (next) => {
          if (!current()) return;
          setView(next);
          if (harness === 'claude')
            recordClaudeLogin({ projectId, worktreeId, chatId }, next);
        },
        () => {
          if (current()) setView(null);
        },
      );
    return (): void => {
      active = false;
    };
  }, [
    projectId,
    worktreeId,
    chatId,
    harness,
    model,
    refreshedAt,
    settled,
    turnActive,
  ]);

  const waiting = Boolean(view?.pending) && !turnActive;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(
      (): void => setSettled((count) => count + 1),
      WAITING_CHOICE_READ_MS,
    );
    return (): void => clearInterval(timer);
  }, [waiting]);

  const change = useCallback(
    (authIndex: string | null, direct: boolean): void => {
      const accountProxy = window.api?.accountProxy;
      if (!accountProxy?.setChatPin || !projectId || !worktreeId || !chatId)
        return;
      setBusy(true);
      setError(null);
      const sequence = (changes.current += 1);
      pendingChanges.current += 1;
      accountProxy
        .setChatPin({
          projectId,
          worktreeId,
          chatId,
          harness,
          ...(model ? { model } : {}),
          authIndex,
          ...(direct ? { direct: true } : {}),
        })
        .then(
          (next) => {
            if (sequence !== changes.current) return;
            setView(next);
            if (harness === 'claude')
              recordClaudeLogin({ projectId, worktreeId, chatId }, next);
          },
          (failure: unknown) => {
            if (sequence === changes.current) setError(message(failure));
          },
        )
        .finally(() => {
          pendingChanges.current -= 1;
          if (pendingChanges.current === 0) {
            setBusy(false);
            setSettled((count) => count + 1);
          }
        });
    },
    [projectId, worktreeId, chatId, harness, model],
  );
  const choose = useCallback(
    (authIndex: string | null): void => change(authIndex, false),
    [change],
  );
  const chooseNativeSignIn = useCallback(
    (): void => change(null, true),
    [change],
  );

  return { view, busy, error, choose, chooseNativeSignIn };
}
