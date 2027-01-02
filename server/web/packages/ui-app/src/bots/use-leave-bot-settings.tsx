'use client';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { ConfirmDialog } from '@canopy/ui-shared/components';
import { BOT_SETTINGS_COPY } from './bots-copy';

export type LeaveBotSettings = (next: () => void) => void;

export function useLeaveBotSettings(
  dirty: boolean,
  onClose: () => void,
): {
  readonly leave: LeaveBotSettings;
  readonly dismiss: () => void;
  readonly closeSaved: () => void;
  readonly confirm: JSX.Element | null;
} {
  const [pending, setPending] = useState<{
    readonly next: () => void;
  } | null>(null);
  const leave = useCallback(
    (next: () => void): void => {
      if (dirty) {
        setPending({ next });
        return;
      }
      onClose();
      next();
    },
    [dirty, onClose],
  );
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return (): void => {
      open.current = false;
    };
  }, []);
  const closeSaved = useCallback((): void => {
    if (open.current) onClose();
  }, [onClose]);
  const dismiss = useCallback((): void => leave(() => undefined), [leave]);
  return {
    leave,
    dismiss,
    closeSaved,
    confirm:
      pending === null ? null : (
        <ConfirmDialog
          title={BOT_SETTINGS_COPY.leaveTitle}
          message={BOT_SETTINGS_COPY.leaveMessage}
          confirmLabel={BOT_SETTINGS_COPY.leaveConfirm}
          destructive
          focusCancel
          onConfirm={(): void => {
            setPending(null);
            onClose();
            pending.next();
          }}
          onCancel={(): void => setPending(null)}
          dataTestId="bot-settings-leave-dialog"
          confirmTestId="bot-settings-leave-confirm"
          cancelTestId="bot-settings-leave-cancel"
        />
      ),
  };
}
