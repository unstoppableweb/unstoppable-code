import { useEffect, useRef, useState } from 'react';
import type { OpenCodeConnectionStatus } from '@canopy/desktop-shared/types/opencode-connection';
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

export interface OpenCodeConnection {
  /** `undefined` until the first status read answers. */
  readonly status: OpenCodeConnectionStatus | undefined;
  /** A setup or a disconnect is running. */
  readonly busy: boolean;
  readonly error: InlineFailure | null;
  readonly setError: (error: InlineFailure | null) => void;
  readonly act: (kind: 'connect' | 'disconnect') => Promise<void>;
  /** Stop the setup that is running. */
  readonly cancel: () => void;
  /** Reads the status again, after the first read failed. */
  readonly recheck: () => void;
}

/**
 * OpenCode's connection: its status, kept current by main's progress events,
 * and the actions that change it. Settings' row and first run's agents step
 * both draw it.
 */
export function useOpenCodeConnection(): OpenCodeConnection {
  const [status, setStatus] = useState<OpenCodeConnectionStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<InlineFailure | null>(null);
  const mounted = useRef(true);
  const operation = useRef(false);
  const [checkRound, setCheckRound] = useState(0);
  useEffect(() => {
    mounted.current = true;
    const api = window.api.opencodeConnection;
    if (!api) return;
    const off = api.onProgress((value) => {
      if (mounted.current) setStatus(value);
    });
    void api
      .status()
      .then((value) => {
        if (mounted.current && !operation.current) setStatus(value);
      })
      .catch((reason: unknown) => {
        const appError = toAppError(resolveClientAppError(reason));
        if (appError && mounted.current)
          setError(
            inlineFailure(
              appError,
              "Couldn't check OpenCode setup. Reopen this page to check again.",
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
  const act = async (kind: 'connect' | 'disconnect'): Promise<void> => {
    const api = window.api.opencodeConnection;
    if (!api || operation.current) return;
    operation.current = true;
    setBusy(true);
    setError(null);
    try {
      await api[kind]();
      const next = await api.status();
      emitPreferencesUpdated(await window.api.loadPreferences());
      if (mounted.current) setStatus(next);
    } catch (reason) {
      const appError = toAppError(resolveClientAppError(reason));
      if (appError && mounted.current)
        setError(
          inlineFailureWithMainSentence(
            appError,
            kind === 'connect'
              ? "Couldn't connect OpenCode."
              : "Couldn't disconnect OpenCode.",
          ),
        );
    } finally {
      operation.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const cancel = (): void => {
    void window.api.opencodeConnection?.cancel().catch((reason: unknown) => {
      const appError = toAppError(resolveClientAppError(reason));
      if (appError && mounted.current)
        setError(inlineFailure(appError, "Couldn't cancel OpenCode setup."));
    });
  };
  const recheck = (): void => {
    setError(null);
    setCheckRound((value) => value + 1);
  };
  return { status, busy, error, setError, act, cancel, recheck };
}
