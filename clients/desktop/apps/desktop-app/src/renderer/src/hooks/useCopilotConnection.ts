import { useEffect, useRef, useState } from 'react';
import type { CopilotConnectionStatus } from '@canopy/desktop-shared/types';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  inlineFailure,
  inlineFailureWithMainSentence,
  type InlineFailure,
} from '@/lib/inline-app-error';
import { emitPreferencesUpdated } from '@/lib/preferences-events';

const ACTION_FAILED: Readonly<
  Record<'connect' | 'disconnect' | 'changeAccount', string>
> = {
  connect: "Couldn't connect Copilot.",
  disconnect: "Couldn't disconnect Copilot.",
  changeAccount: "Couldn't change the Copilot account.",
};

export type CopilotConnectionAction = keyof typeof ACTION_FAILED;

export interface CopilotConnection {
  /** `undefined` until the first status read answers. */
  readonly status: CopilotConnectionStatus | undefined;
  /** A setup, sign-in or sign-out is running. */
  readonly busy: boolean;
  readonly error: InlineFailure | null;
  readonly setError: (error: InlineFailure | null) => void;
  readonly act: (kind: CopilotConnectionAction) => Promise<void>;
  /** Stop the setup or sign-in that is running. */
  readonly cancel: () => void;
  /** Reads the status again, after the first read failed. */
  readonly recheck: () => void;
}

/**
 * GitHub Copilot's connection: its status, kept current by main's progress
 * events, and the actions that change it. Settings' row and first run's
 * agents step both draw it.
 */
export function useCopilotConnection(): CopilotConnection {
  const [status, setStatus] = useState<CopilotConnectionStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<InlineFailure | null>(null);
  const mounted = useRef(true);
  const operation = useRef(false);
  const [checkRound, setCheckRound] = useState(0);
  // A cancelled setup rejects with an abort; that is the user's choice, not a
  // failure to report.
  const cancelRequested = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const api = window.api.copilotConnection;
    if (!api) return;
    const off = api.onProgress((value) => {
      if (mounted.current) setStatus(value);
    });
    void api
      .status()
      .then(async (value) => {
        if (mounted.current) setStatus(value);
        if (value.enabled && value.installed) {
          const account = await api.account();
          if (
            mounted.current &&
            !operation.current &&
            (!account ||
              account.host !== value.account?.host ||
              account.login !== value.account?.login)
          ) {
            setStatus({
              ...value,
              enabled: false,
              account: null,
              phase: 'idle',
            });
            setError({
              error:
                'Copilot sign-in changed. Reconnect the account you want to use.',
            });
          }
        }
      })
      .catch((reason: unknown) => {
        const appError = toAppError(resolveClientAppError(reason));
        if (appError && mounted.current && !operation.current)
          setError(
            inlineFailure(
              appError,
              "Couldn't check Copilot setup. Reopen this page to check again.",
            ),
          );
      });
    return (): void => {
      mounted.current = false;
      off();
      if (operation.current)
        void api.cancel().catch((reason: unknown) => {
          reportClientAppError(reason);
        });
    };
  }, [checkRound]);

  const act = async (
    kind: 'connect' | 'disconnect' | 'changeAccount',
  ): Promise<void> => {
    const api = window.api.copilotConnection;
    if (!api || operation.current) return;
    operation.current = true;
    cancelRequested.current = false;
    setBusy(true);
    setError(null);
    try {
      await api[kind]();
      const next = await api.status();
      const preferences = await window.api.loadPreferences();
      emitPreferencesUpdated(preferences);
      if (mounted.current) setStatus(next);
    } catch (reason) {
      // Main writes its own sentences (a declined sign-in, a blocking
      // policy), which lead; raw text leaves ours leading.
      const appError = toAppError(resolveClientAppError(reason));
      if (appError && mounted.current && !cancelRequested.current)
        setError(inlineFailureWithMainSentence(appError, ACTION_FAILED[kind]));
    } finally {
      operation.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const cancel = (): void => {
    cancelRequested.current = true;
    void window.api.copilotConnection?.cancel().catch((reason: unknown) => {
      const appError = toAppError(resolveClientAppError(reason));
      if (appError && mounted.current)
        setError(inlineFailure(appError, "Couldn't stop Copilot setup."));
    });
  };
  const recheck = (): void => {
    setError(null);
    setCheckRound((value) => value + 1);
  };
  return { status, busy, error, setError, act, cancel, recheck };
}
