'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { registerTerminalClientLifecycle } from '@canopy/app-state/terminal';
import {
  useTerminalCompletionNotices,
  type TerminalCompletionNotice,
} from '@canopy/ui-app/terminal-core';
import { ownWorkToastError } from '@canopy/ui-shared/lib';
import type { ToastStore } from '../notifications/toast-store';

export const OPEN_TERMINAL_ACTION_LABEL = 'Open terminal';

export interface WebTerminalNotificationsProps {
  readonly toasts: ToastStore;
  /**
   * Shows the notice's terminal. Read at activation time, so a toast raised
   * several renders ago still navigates against current shell state.
   */
  readonly onOpenTerminal: (notice: TerminalCompletionNotice) => boolean;
}

/**
 * Raises the shared terminal completion notices as web toasts. Notices belong
 * to one terminal binding (the signed-in account's client): replacing or
 * disposing it clears them and their timers, as does unmounting.
 *
 * The toast store is the chat shell's, shared with every other notice, so
 * only the notices raised here are cleared. Resetting the whole store would
 * also erase unrelated toasts, such as the unavailable-chat-link notice, which
 * the terminal runtime's first binding on page load can race.
 */
export function WebTerminalNotifications({
  toasts,
  onOpenTerminal,
}: WebTerminalNotificationsProps): null {
  const openTerminalRef = useRef(onOpenTerminal);
  useLayoutEffect(() => {
    openTerminalRef.current = onOpenTerminal;
  }, [onOpenTerminal]);
  const [noticeIds] = useState(() => new Set<string>());

  useEffect(
    () =>
      registerTerminalClientLifecycle(() => (): void => {
        for (const id of noticeIds) toasts.dismiss(id);
        noticeIds.clear();
      }),
    [noticeIds, toasts],
  );

  useTerminalCompletionNotices({
    // Web has no Claude Code terminals.
    isClaudeCodeTerminal: (): boolean => false,
    onNotice: (notice): void => {
      // Forget notices that already expired or were dismissed.
      const live = new Set(toasts.getSnapshot().map((toast) => toast.id));
      for (const id of noticeIds) if (!live.has(id)) noticeIds.delete(id);
      // `false` when the task is gone: a failure stays up, a success closes.
      const openTerminal = (): boolean => openTerminalRef.current(notice);
      noticeIds.add(
        toasts.add(
          notice.type === 'error'
            ? {
                type: 'error',
                message: notice.message,
                failure: {
                  error: ownWorkToastError(notice.message),
                  origin: {
                    label: OPEN_TERMINAL_ACTION_LABEL,
                    open: openTerminal,
                  },
                },
              }
            : {
                type: notice.type,
                message: notice.message,
                action: {
                  label: OPEN_TERMINAL_ACTION_LABEL,
                  run: openTerminal,
                },
              },
        ),
      );
    },
  });
  return null;
}
