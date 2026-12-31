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
  readonly onOpenTerminal: (notice: TerminalCompletionNotice) => boolean;
}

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
    isClaudeCodeTerminal: (): boolean => false,
    onNotice: (notice): void => {
      const live = new Set(toasts.getSnapshot().map((toast) => toast.id));
      for (const id of noticeIds) if (!live.has(id)) noticeIds.delete(id);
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
