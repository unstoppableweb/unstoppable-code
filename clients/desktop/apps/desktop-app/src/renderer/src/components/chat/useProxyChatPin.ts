import { useCallback, useEffect, useRef, useState } from 'react';
import type { AccountProxyHarness } from '@canopy/desktop-shared/lib/account-proxy';
import type {
  AccountProxyChatPinView,
  AccountProxyChatRequest,
} from '@canopy/desktop-shared/types/account-proxy';

export interface ProxyChatPinState {
  /** Null until the first read answers, and on a host without pins. */
  readonly view: AccountProxyChatPinView | null;
  /** While a change is saved. */
  readonly busy: boolean;
  /** Why the last change failed. */
  readonly error: string | null;
  /** Pins an account to the chat, or returns it to Automatic with null. */
  readonly choose: (authIndex: string | null) => void;
  /** Uses the device's own Claude sign-in for the chat (CAN-10320). */
  readonly chooseNativeSignIn: () => void;
}

function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  // Main's errors arrive prefixed with the IPC call that carried them.
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

/**
 * A chat's pinned proxy account and the accounts it can be pinned to
 * (CAN-10365), read as the usage popover opens and again when the proxy's
 * account list changes. A change keeps the popover open and shows its result.
 */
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
  /** The account list's read time; a new read checks the pin again. */
  readonly refreshedAt: number | null | undefined;
  /**
   * Whether the chat's reply runs. Its end applies a choice made during it
   * (CAN-10320), so the choice is read again then.
   */
  readonly turnActive?: boolean;
}): ProxyChatPinState {
  const [view, setView] = useState<AccountProxyChatPinView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Changes are numbered. A read shows only when no change started since it
  // began and none is pending, and a change only if it is the latest, so an
  // older answer never undoes a newer choice.
  const changes = useRef(0);
  const pendingChanges = useRef(0);
  // Bumped when the last pending change settles, to read the pin again: an
  // earlier change's answer may have been dropped for a later one that failed.
  const [settled, setSettled] = useState(0);
  const projectId = chat?.projectId;
  const worktreeId = chat?.worktreeId;
  const chatId = chat?.chatId;

  // Another chat starts blank, and answers to the last one's changes no
  // longer show.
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
          if (current()) setView(next);
        },
        // A host that can't answer offers no pins; the cards stay as they were.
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
            if (sequence === changes.current) setView(next);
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
