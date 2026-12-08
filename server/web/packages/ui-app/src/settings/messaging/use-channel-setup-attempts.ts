'use client';

import { useEffect, useMemo, useRef } from 'react';

// Kept apart from `this-computer-setup.ts`, whose copy and resolver server
// components import (Slack's copy reaches it from the web's /slack page).

/** One dialog's setup attempts, so a closed dialog's step never runs. */
export interface ChannelSetupAttempts {
  /**
   * Starts an attempt. The function it returns says whether the attempt is
   * still wanted: false once the dialog was cancelled, closed or unmounted,
   * or another attempt started.
   */
  readonly begin: () => () => boolean;
  /** The dialog was cancelled or closed: drop the attempt in progress. */
  readonly cancel: () => void;
}

/**
 * The setup can take up to two minutes, so a person may close the dialog
 * while it runs. The channel step (Telegram's link, a webhook token, a
 * move) then must not run for a dialog nobody is looking at.
 */
export function useChannelSetupAttempts(): ChannelSetupAttempts {
  const generation = useRef(0);
  useEffect(
    () => (): void => {
      generation.current += 1;
    },
    [],
  );
  return useMemo(
    (): ChannelSetupAttempts => ({
      begin: (): (() => boolean) => {
        const mine = ++generation.current;
        return (): boolean => generation.current === mine;
      },
      cancel: (): void => {
        generation.current += 1;
      },
    }),
    [],
  );
}
